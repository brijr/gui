// gui-transcribe: transcribes speech on this Mac, with Apple's SpeechAnalyzer (macOS 26+): a
// narrated preview recording, or in Voice mode what's said while it's said. Gui runs it from
// src/main/transcribe.ts and src/main/voice.ts.
//
//   gui-transcribe <audio.wav> [--locale en-US]
//   gui-transcribe --prepare [--locale en-US]
//   gui-transcribe --listen [--locale en-US] [--hint words]...
//
// --prepare downloads the language's model, if the system doesn't have it yet, and prints
// nothing: Gui runs it when narration is turned on, so the first clip doesn't wait for it.
//
// A file prints one JSON object to stdout:
//   { "locale": "en-US", "segments": [{ "start": ms, "end": ms, "text": "…",
//     "words": [{ "start": ms, "end": ms, "text": "…" }] }] }
//
// --listen hears raw 16 kHz mono 16-bit little-endian PCM from stdin, as it comes, and prints
// one JSON object per line as it hears: { "ready": true } once it's listening (audio that came
// before waited for it), then { "text": "…", "final": false } with everything heard so far,
// `final` once that much has settled. The end of stdin settles the last words, then it exits
// 0. It never downloads: without the language's model on this Mac it exits 5 at once, and Gui
// gets the model with --prepare. Each --hint is words to expect, such as the picked heading's.
//
// Exit codes: 0 done, 2 bad arguments, 3 unavailable on this Mac, 4 language unsupported,
// 5 the language's model isn't on this Mac yet (--listen), 1 anything else. Errors go to
// stderr as one line.

import AVFoundation
import CoreMedia
import Foundation
import Speech

struct Word: Encodable {
  let start: Int
  let end: Int
  let text: String
}

struct Segment: Encodable {
  let start: Int
  let end: Int
  let text: String
  let words: [Word]
}

struct Output: Encodable {
  let locale: String
  let segments: [Segment]
}

func fail(_ message: String, _ code: Int32) -> Never {
  FileHandle.standardError.write(Data((message + "\n").utf8))
  exit(code)
}

func ms(_ time: CMTime) -> Int {
  let seconds = CMTimeGetSeconds(time)
  return seconds.isFinite ? Int((seconds * 1000).rounded()) : 0
}

/// The model's locale for `requested`. A region with no model of its own (English in Germany)
/// takes its language's usual one: asked for such a region, macOS answers with any of the
/// language's models, a different one each run, so the one --prepare got wasn't --listen's.
@available(macOS 26, *)
func supported(_ requested: Locale) async -> Locale? {
  let language = requested.language
  let exact = await SpeechTranscriber.supportedLocales.contains {
    $0.language.languageCode == language.languageCode && $0.language.region == language.region
  }
  if !exact {
    let usual = Locale.Language(
      languageCode: language.languageCode, script: language.script, region: nil)
    let locale = Locale(identifier: usual.maximalIdentifier)
    if let found = await SpeechTranscriber.supportedLocale(equivalentTo: locale) { return found }
  }
  return await SpeechTranscriber.supportedLocale(equivalentTo: requested)
}

/// Reserves the locale's model for Gui: until then macOS doesn't call it installed, even when
/// it's here. An app may reserve only a few, and Gui hears one, so another makes room.
@available(macOS 26, *)
func reserve(_ locale: Locale) async throws {
  do {
    try await AssetInventory.reserve(locale: locale)
  } catch {
    let reserved = await AssetInventory.reservedLocales
    guard reserved.count >= AssetInventory.maximumReservedLocales, let other = reserved.first
    else { throw error }
    await AssetInventory.release(reservedLocale: other)
    try await AssetInventory.reserve(locale: locale)
  }
}

@available(macOS 26, *)
func transcriber(_ requested: Locale) async throws -> (SpeechTranscriber, Locale) {
  guard SpeechTranscriber.isAvailable else { fail("Speech transcription is unavailable on this Mac.", 3) }
  guard let locale = await supported(requested) else {
    fail("Speech transcription doesn't support \(requested.identifier(.bcp47)).", 4)
  }
  let transcriber = SpeechTranscriber(
    locale: locale,
    transcriptionOptions: [],
    reportingOptions: [],
    attributeOptions: [.audioTimeRange]
  )
  // The system downloads a language's model the first time it's used, then keeps it.
  try await reserve(locale)
  if let request = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) {
    try await request.downloadAndInstall()
  }
  return (transcriber, locale)
}

@available(macOS 26, *)
func transcribe(_ url: URL, _ requested: Locale) async throws -> Output {
  let (transcriber, locale) = try await transcriber(requested)
  let collect = Task { () throws -> [Segment] in
    var segments: [Segment] = []
    for try await result in transcriber.results where result.isFinal {
      var words: [Word] = []
      for run in result.text.runs {
        let text = String(result.text[run.range].characters)
          .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, let range = run.audioTimeRange else { continue }
        words.append(Word(start: ms(range.start), end: ms(range.end), text: text))
      }
      let text = String(result.text.characters).trimmingCharacters(in: .whitespacesAndNewlines)
      if text.isEmpty { continue }
      segments.append(
        Segment(start: ms(result.range.start), end: ms(result.range.end), text: text, words: words)
      )
    }
    return segments
  }
  let analyzer = SpeechAnalyzer(modules: [transcriber])
  let file = try AVAudioFile(forReading: url)
  if let last = try await analyzer.analyzeSequence(from: file) {
    try await analyzer.finalizeAndFinish(through: last)
  } else {
    await analyzer.cancelAndFinishNow()
  }
  let segments = try await collect.value
  return Output(locale: locale.identifier(.bcp47), segments: segments)
}

// MARK: Listening

/// Words a designer says that the recognizer hears wrong without a hint (Gui Native's).
let designWords = [
  "px", "pixels", "padding", "margin", "kerning", "tracking", "leading", "line height",
  "letter spacing", "border radius", "drop shadow", "z-index", "flexbox", "grid", "gap",
  "sans serif", "serif", "Inter", "hero", "CTA", "nav", "dropdown", "tagline", "opacity",
  "contrast", "heading", "button", "card",
]

/// What --listen tells Gui: one line each, written whole.
struct Ready: Encodable {
  let ready = true
}

struct Heard: Encodable {
  let text: String
  let final: Bool
}

/// stdout, one JSON line at a time: the results and the ready line come from different tasks.
final class Lines: @unchecked Sendable {
  private let lock = NSLock()
  private let encoder = JSONEncoder()

  func say<T: Encodable>(_ value: T) {
    guard var line = try? encoder.encode(value) else { return }
    line.append(0x0A)
    lock.lock()
    defer { lock.unlock() }
    FileHandle.standardOutput.write(line)
  }
}

/// The PCM on stdin, as the analyzer's buffers. Audio waits in memory until the analyzer takes
/// it, so nothing said while it gets ready is lost, and nothing is kept once it's heard.
@available(macOS 26, *)
final class Feed: @unchecked Sendable {
  let stream: AsyncStream<AnalyzerInput>
  private let input: AsyncStream<AnalyzerInput>.Continuation
  private let source: AVAudioFormat
  private let format: AVAudioFormat
  private let converter: AVAudioConverter?

  init(to format: AVAudioFormat) throws {
    guard
      let source = AVAudioFormat(
        commonFormat: .pcmFormatInt16, sampleRate: 16_000, channels: 1, interleaved: true)
    else { throw CocoaError(.featureUnsupported) }
    self.source = source
    self.format = format
    if source == format {
      converter = nil
    } else {
      guard let converter = AVAudioConverter(from: source, to: format) else {
        throw CocoaError(.featureUnsupported)
      }
      // Priming would shift what's heard by the converter's latency.
      converter.primeMethod = .none
      self.converter = converter
    }
    (stream, input) = AsyncStream<AnalyzerInput>.makeStream()
  }

  /// Reads stdin until it ends, then ends the stream. Runs on a thread of its own: `read`
  /// blocks until audio comes.
  func read(ended: @escaping @Sendable () -> Void) {
    let thread = Thread { [self] in
      let size = 16_000  // half a second
      var bytes = [UInt8](repeating: 0, count: size + 1)
      // A sample split between two reads waits here for its other byte.
      var carry: UInt8?
      while true {
        let start = carry == nil ? 0 : 1
        if let byte = carry { bytes[0] = byte }
        let count = bytes.withUnsafeMutableBytes { raw in
          Darwin.read(0, raw.baseAddress! + start, size)
        }
        if count < 0 {
          if errno == EINTR { continue }
          break
        }
        if count == 0 { break }
        let total = start + count
        carry = total % 2 == 1 ? bytes[total - 1] : nil
        let usable = total - total % 2
        if usable > 0 { try? push(bytes, count: usable) }
      }
      input.finish()
      ended()
    }
    thread.start()
  }

  private func push(_ bytes: [UInt8], count: Int) throws {
    let frames = AVAudioFrameCount(count / 2)
    guard let buffer = AVAudioPCMBuffer(pcmFormat: source, frameCapacity: frames),
      let samples = buffer.int16ChannelData?[0]
    else { throw CocoaError(.featureUnsupported) }
    bytes.withUnsafeBytes { raw in
      for index in 0..<Int(frames) {
        samples[index] = Int16(littleEndian: raw.loadUnaligned(fromByteOffset: index * 2, as: Int16.self))
      }
    }
    buffer.frameLength = frames
    guard let converter else {
      input.yield(AnalyzerInput(buffer: buffer))
      return
    }
    let capacity = Double(frames) * format.sampleRate / source.sampleRate
    guard
      let out = AVAudioPCMBuffer(
        pcmFormat: format, frameCapacity: AVAudioFrameCount(capacity.rounded(.up)) + 16)
    else { throw CocoaError(.featureUnsupported) }
    var given = false
    var problem: NSError?
    let status = converter.convert(to: out, error: &problem) { _, state in
      if given {
        state.pointee = .noDataNow
        return nil
      }
      given = true
      state.pointee = .haveData
      return buffer
    }
    if status == .error { throw problem ?? CocoaError(.featureUnsupported) }
    if out.frameLength > 0 { input.yield(AnalyzerInput(buffer: out)) }
  }
}

@available(macOS 26, *)
func listen(_ requested: Locale, hints: [String]) async throws {
  guard SpeechTranscriber.isAvailable else { fail("Speech transcription is unavailable on this Mac.", 3) }
  guard let locale = await supported(requested) else {
    fail("Speech transcription doesn't support \(requested.identifier(.bcp47)).", 4)
  }
  let transcriber = SpeechTranscriber(
    locale: locale,
    transcriptionOptions: [],
    reportingOptions: [.volatileResults, .fastResults],
    attributeOptions: []
  )
  // Never a download here: a model that isn't on this Mac comes with --prepare.
  let name = locale.identifier(.bcp47)
  if await SpeechTranscriber.installedLocales.contains(where: { $0.identifier(.bcp47) == name }) {
    try? await reserve(locale)
  }
  // The status alone says whether it can hear: an installation request can come back for a
  // model that's installed too.
  switch await AssetInventory.status(forModules: [transcriber]) {
  case .installed: break
  case .unsupported: fail("Speech transcription doesn't support \(name).", 4)
  default: fail("This Mac doesn't have the speech model for \(name) yet.", 5)
  }
  guard let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [transcriber])
  else { fail("No audio format for speech transcription.", 1) }

  let lines = Lines()
  let feed = try Feed(to: format)
  let (ended, done) = AsyncStream<Void>.makeStream()
  feed.read { done.finish() }

  let collect = Task {
    var settled: [String] = []
    for try await result in transcriber.results {
      let words = String(result.text.characters).trimmingCharacters(in: .whitespacesAndNewlines)
      var heard = settled
      if result.isFinal {
        if !words.isEmpty { settled.append(words) }
        heard = settled
      } else if !words.isEmpty {
        heard.append(words)
      }
      lines.say(Heard(text: heard.joined(separator: " "), final: result.isFinal))
    }
  }
  let analyzer = SpeechAnalyzer(
    modules: [transcriber], options: .init(priority: .userInitiated, modelRetention: .whileInUse))
  if !hints.isEmpty {
    let context = AnalysisContext()
    context.contextualStrings[.general] = hints
    // A hint helps, and hearing goes on without one.
    try? await analyzer.setContext(context)
  }
  try await analyzer.prepareToAnalyze(in: format)
  try await analyzer.start(inputSequence: feed.stream)
  lines.say(Ready())
  // Until stdin ends: then what's still a guess settles.
  for await _ in ended {}
  try await analyzer.finalizeAndFinishThroughEndOfInput()
  try await collect.value
}

/// The hints to give the recognizer: the design words, then each --hint once, a short run of
/// words each.
func hintList(_ given: [String]) -> [String] {
  var out = designWords
  for item in given {
    let words = item.split(whereSeparator: \.isWhitespace).joined(separator: " ")
    if !words.isEmpty, words.count <= 60, !out.contains(words) { out.append(words) }
  }
  return Array(out.prefix(64))
}

@main
struct Main {
  static func main() async {
    var args = Array(CommandLine.arguments.dropFirst())
    var requested = Locale.current
    if let flag = args.firstIndex(of: "--locale") {
      guard flag + 1 < args.count else { fail("--locale needs a value.", 2) }
      requested = Locale(identifier: args[flag + 1])
      args.removeSubrange(flag...(flag + 1))
    }
    var hints: [String] = []
    while let flag = args.firstIndex(of: "--hint") {
      guard flag + 1 < args.count else { fail("--hint needs words.", 2) }
      hints.append(args[flag + 1])
      args.removeSubrange(flag...(flag + 1))
    }
    let prepare = args.firstIndex(of: "--prepare")
    if let flag = prepare { args.remove(at: flag) }
    let listening = args.firstIndex(of: "--listen")
    if let flag = listening { args.remove(at: flag) }
    let usage =
      "Usage: gui-transcribe <audio file> [--locale xx-YY] | --prepare [--locale xx-YY]"
      + " | --listen [--locale xx-YY] [--hint words]..."
    guard args.count == (prepare == nil && listening == nil ? 1 : 0),
      prepare == nil || listening == nil, hints.isEmpty || listening != nil
    else { fail(usage, 2) }
    guard #available(macOS 26, *) else { fail("Speech transcription needs macOS 26 or later.", 3) }
    if prepare != nil {
      do {
        _ = try await transcriber(requested)
        exit(0)
      } catch {
        fail(error.localizedDescription, 1)
      }
    }
    if listening != nil {
      do {
        try await listen(requested, hints: hintList(hints))
        exit(0)
      } catch {
        fail(error.localizedDescription, 1)
      }
    }
    do {
      let output = try await transcribe(URL(fileURLWithPath: args[0]), requested)
      let encoder = JSONEncoder()
      FileHandle.standardOutput.write(try encoder.encode(output))
    } catch {
      fail(error.localizedDescription, 1)
    }
  }
}
