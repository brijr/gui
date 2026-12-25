import type { TranscriptSegment, TranscriptWord } from './transcribe'

/**
 * What the speech model hears, as the transcript the rest of Gui reads: its pieces of words made
 * into words, each put where the sound is, and words into sentences. Times are ms.
 */

/** What a narrated clip's audio is (renderer/app/recording-voice.ts) */
export const SPEECH_RATE = 16_000
const FRAME_MS = 10
const FRAME = (SPEECH_RATE * FRAME_MS) / 1000

/**
 * The model gets about this much at once. Given 3 minutes it takes twice the memory and time,
 * and mishears more.
 */
const MAX_PIECE_MS = 20_000
/** A piece has at least this much, when there's a pause to end it at. */
const MIN_PIECE_MS = 7000
/** Someone who doesn't pause: this much on each side of the cut is in both pieces. */
const OVERLAP_MS = 1000
/** How far apart the model may stamp one word it heard in two pieces */
const SAME_WORD_MS = 250
/** Shorter than this, silence is part of talking: the stop before a "t", the gap between words. */
const MIN_QUIET_MS = 300
/** Sound this short in a pause is a click or the room, not a word. */
const MIN_SOUND_MS = 60
/** How far ahead of a word the model may stamp it, after a pause: 0.3 s as a rule */
const EARLY_MS = 450
/** A pause this long ends a sentence whether or not the model heard one end. */
const PAUSE_MS = 800
/** A word is at least this long, so it can be shown. */
const MIN_WORD_MS = 80
/** How far from its background to its loudest speech sound has to be to be speech */
const SPEECH_AT = 0.3
/** Without this much between its loudest and quietest, a clip is all speech or all noise. */
const MIN_RANGE_DB = 12
/** Quieter than this is silence, whatever else is in the clip. */
const SILENCE_DB = -60

export interface Span {
  start: number
  end: number
}

/** The model's answer for one piece of audio, as sherpa-onnx gives it. Times are in seconds. */
export interface Heard {
  /** Pieces of words: one that starts a word starts with a space */
  tokens: string[]
  timestamps: number[]
  durations: number[]
}

/** How loud each `size` samples are, in dB. */
function loudness(samples: Float32Array, size = FRAME): number[] {
  const levels: number[] = []
  for (let at = 0; at < samples.length; at += size) {
    const frame = samples.subarray(at, at + size)
    let sum = 0
    for (const sample of frame) sum += sample * sample
    levels.push(Math.max(SILENCE_DB, 10 * Math.log10(sum / frame.length + 1e-10)))
  }
  return levels
}

/** Where nobody is talking, against the clip's own background noise. */
export function quietSpans(samples: Float32Array): Span[] {
  const levels = loudness(samples)
  const sorted = levels.toSorted((a, b) => a - b)
  const at = (part: number) => sorted[Math.floor((sorted.length - 1) * part)] ?? SILENCE_DB
  const background = at(0.05)
  const loudest = at(0.995)
  const range = loudest - background
  if (range < MIN_RANGE_DB)
    return loudest <= SILENCE_DB + 1 ? [{ start: 0, end: levels.length * FRAME_MS }] : []
  const speech = background + range * SPEECH_AT
  const spans: Span[] = []
  levels.forEach((level, index) => {
    if (level >= speech) return
    const start = index * FRAME_MS
    const last = spans.at(-1)
    if (last && start - last.end < MIN_SOUND_MS) last.end = start + FRAME_MS
    else spans.push({ start, end: start + FRAME_MS })
  })
  return spans.filter((span) => span.end - span.start >= MIN_QUIET_MS)
}

/**
 * The clip in pieces for the model, cut in pauses; those nobody talks in are left out. Without a
 * pause to cut in, two pieces overlap (see `joinWords`): cut there, a word would be lost.
 */
export function speechPieces(samples: Float32Array, quiet: Span[]): Span[] {
  const length = (samples.length / SPEECH_RATE) * 1000
  const pieces: Span[] = []
  for (let start = 0; start < length; ) {
    let end = length
    let next = length
    if (length - start > MAX_PIECE_MS) {
      const from = start + MIN_PIECE_MS
      const to = start + MAX_PIECE_MS
      const [longest] = quiet
        .map((span) => ({ start: Math.max(span.start, from), end: Math.min(span.end, to) }))
        .filter((span) => span.end > span.start)
        .sort((a, b) => b.end - b.start - (a.end - a.start))
      const cut = longest ? (longest.start + longest.end) / 2 : quietest(samples, from, to)
      end = longest ? cut : Math.min(length, cut + OVERLAP_MS)
      next = longest ? cut : cut - OVERLAP_MS
    }
    if (!quiet.some((span) => span.start <= start && span.end >= end)) pieces.push({ start, end })
    start = next
  }
  return pieces
}

/** The middle of the quietest 0.1 s from `from` to `to`: between two words, as a rule. */
function quietest(samples: Float32Array, from: number, to: number): number {
  const levels = loudness(samples.subarray(sampleAt(from), sampleAt(to)), FRAME * 10)
  return from + (levels.indexOf(Math.min(...levels)) + 0.5) * FRAME_MS * 10
}

/**
 * The words of two pieces that overlap around `cut`: the first's up to a word they both heard,
 * the nearest one to the cut, and the second's from there. So none is lost, and none said twice.
 */
export function joinWords(
  words: TranscriptWord[],
  next: TranscriptWord[],
  cut: number,
): TranscriptWord[] {
  const spelled = ({ text }: TranscriptWord) => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
  const [both] = words
    .flatMap((word, last) =>
      next.map((same, first) => ({ word, same, last, first, far: Math.abs(word.start - cut) })),
    )
    .filter(
      ({ word, same }) =>
        Math.abs(word.start - same.start) < SAME_WORD_MS && spelled(word) === spelled(same),
    )
    .sort((a, b) => a.far - b.far)
  if (both) return [...words.slice(0, both.last), ...next.slice(both.first)]
  return [...words.filter((word) => word.start < cut), ...next.filter((word) => word.start >= cut)]
}

export const sampleAt = (ms: number) => Math.round((ms / 1000) * SPEECH_RATE)

/** The words in what was heard of a piece that starts `offset` ms into the clip. */
export function wordsHeard({ tokens, timestamps, durations }: Heard, offset = 0): TranscriptWord[] {
  const words: TranscriptWord[] = []
  tokens.forEach((token, index) => {
    // Not said: what the model marks with, such as <unk>.
    if (/^\s*<.*>$/.test(token)) return
    const start = offset + (timestamps[index] ?? 0) * 1000
    const end = start + (durations[index] ?? 0) * 1000
    const last = words.at(-1)
    if (!last || /^[\s▁]/.test(token)) {
      words.push({ start, end, text: token.replace(/^[\s▁]+/, '') })
      return
    }
    last.text += token
    // Punctuation is stamped somewhere in the pause after its word.
    if (/[\p{L}\p{N}]/u.test(token)) last.end = end
  })
  return words.filter((word) => word.text)
}

/**
 * Puts each word where it's heard. In the middle of a sentence the model's times are right to
 * 0.1 s or so, but the first word after a pause is stamped about 0.3 s before it's said, and the
 * last before one goes on into it. No word is said in silence: one stamped there is moved to
 * where the talking starts, or ends where it stopped.
 */
export function placeWords(words: TranscriptWord[], quiet: Span[]): TranscriptWord[] {
  let before = 0
  return words.map((word) => {
    let { start, end } = word
    const within = quiet.find((span) => start >= span.start && start < span.end)
    if (within) {
      // Said after the pause it's stamped in, or it's the last word before it, stamped late.
      const late = within.end - start > EARLY_MS && start - within.start < within.end - start
      start = late ? within.start - Math.max(MIN_WORD_MS, end - start) : within.end
      if (late) end = within.start
    }
    const next = quiet.find((span) => span.start > start && span.start < end)
    if (next) end = next.start
    start = Math.max(before, start)
    end = Math.max(start + MIN_WORD_MS, end)
    before = start
    return { start: Math.round(start), end: Math.round(end), text: word.text }
  })
}

/** Words as sentences: each ends with its punctuation, or a pause. */
export function sentences(words: TranscriptWord[]): TranscriptSegment[] {
  const found: TranscriptWord[][] = []
  for (const word of words) {
    const last = found.at(-1)?.at(-1)
    if (!last || /[.?!…]["')\]]*$/.test(last.text) || word.start - last.end >= PAUSE_MS)
      found.push([word])
    else found.at(-1)?.push(word)
  }
  return found.map((said) => ({
    start: said[0].start,
    end: Math.max(...said.map((word) => word.end)),
    text: said.map((word) => word.text).join(' '),
    words: said,
  }))
}
