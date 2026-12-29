import { MAX_VOICE_LINE_BYTES, MAX_VOICE_OUTPUT_BYTES, MAX_VOICE_TEXT_CHARS } from './bounded'

/**
 * Voice mode: a comment said aloud at the page instead of typed, heard on this computer by
 * the transcriber (native/transcribe, `--listen`). Main hears and times each comment
 * (src/main/voice.ts); the window's own page captures the microphone for it
 * (renderer app/voice-capture.ts and its worklet); the comment field at the page shows it.
 * The timings are Gui Native's.
 */

/** A comment ends after this long without new words: the microphone closes. */
export const VOICE_QUIET_MS = 2000
/** Then its words wait this long, untouched, before they go into the chat. */
export const VOICE_WAIT_MS = 1500
/**
 * Before its first words, a comment waits this long for them, from when the transcriber is
 * ready; then the field closes quietly and the pick stays. The first word takes about 1.4 s.
 */
export const VOICE_FIRST_MS = 4000
/**
 * Someone talking has it wait as long again, up to this in all: on a slow or busy computer their
 * first words come later. Talk is sound that rises by VOICE_RISE within a tenth of a second (8 dB,
 * as syllables do several times a second), not a fan's or a street's, however loud.
 */
export const VOICE_FIRST_LONGEST_MS = 12_000
export const VOICE_RISE = 0.2

/** What main hears: 16 kHz mono 16-bit PCM, in about a tenth of a second at a time. */
export const VOICE_SAMPLE_RATE = 16_000
export const VOICE_CHUNK_SAMPLES = 1600

/**
 * What the comment field shows while a comment is said into it, or null when nothing is (the
 * field is for typing then).
 * - `listening`: the microphone is on; `settled` is heard for sure, `guess` may still change,
 *   `level` is how loud it is, 0 to 1.
 * - `sending`: the microphone is off, and the words go into the chat when the wait
 *   (VOICE_WAIT_MS) runs out.
 * - `held`: a click in the field stopped the microphone; the words are there to fix, and
 *   Return sends them as it would typed words (as a comment, still said aloud).
 * - `note`: why nothing is heard, such as the microphone being off for Gui, or the speech
 *   model on its way. The field still takes typing.
 * - `closed`: the field closes, and the pick stays: nothing was said, or the words are its note.
 */
export type VoiceField =
  | { state: 'listening'; settled: string; guess: string; level: number }
  | { state: 'sending'; text: string }
  | { state: 'held'; text: string }
  | { state: 'note'; message: string }
  | { state: 'closed' }

/** Main → the pick overlay: what the field of pick `id` shows of the comment said into it. */
export interface PickVoice {
  id: string
  field: VoiceField
}

/**
 * The pick overlay → main, while a comment is said: `send` it now (Return, or a click on the
 * next thing), or `hold` it in the field to fix (a click in the field).
 */
export type VoiceAction = 'send' | 'hold'

export const isVoiceAction = (value: unknown): value is VoiceAction =>
  value === 'send' || value === 'hold'

/** At most this many hints for a comment, of at most VOICE_HINT_CHARS each */
const VOICE_HINTS = 8
const VOICE_HINT_CHARS = 60

/**
 * The words to expect in a comment, from the picked element's text as the page shows it
 * (inspector.ts `visibleWords`, which is untrusted): short runs of words, each once.
 */
export function hintWords(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const hints: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const words = item.replace(/\s+/g, ' ').trim()
    if (!words || words.length > VOICE_HINT_CHARS || hints.includes(words)) continue
    hints.push(words)
    if (hints.length === VOICE_HINTS) break
  }
  return hints
}

/**
 * Main → the window's page: capture the microphone for comment `hold` (`listen`), or stop
 * capturing for it. Each comment has its own number, in every tab.
 */
export interface VoiceCapture {
  hold: number
  listen: boolean
}

/**
 * The window's page → main: why it couldn't capture the microphone for comment `hold`.
 * `denied`: the microphone is off for Gui; `missing`: there's none; `failed`: anything else.
 */
export interface VoiceCaptureFailure {
  hold: number
  reason: 'denied' | 'missing' | 'failed'
}

export function isVoiceCaptureFailure(value: unknown): value is VoiceCaptureFailure {
  if (!value || typeof value !== 'object') return false
  const { hold, reason } = value as Record<string, unknown>
  return (
    Number.isSafeInteger(hold) &&
    (reason === 'denied' || reason === 'missing' || reason === 'failed')
  )
}

/** One line of what the transcriber prints: it's listening, or what it's heard so far. */
export type HeardLine = { ready: true } | { text: string; final: boolean }

/**
 * Reads the transcriber's output as it comes, in pieces of any size: one JSON object per
 * line. A line that isn't one of HeardLine's is skipped, as is one longer than `line` bytes.
 * `push` says false once more than `total` bytes have come: the caller stops listening.
 */
export class HeardLines {
  private readonly decoder = new TextDecoder()
  private pending = ''
  private size = 0
  /** Bytes of the line being read; past `line` it's skipped up to its end. */
  private lineSize = 0
  private skipping = false

  constructor(
    private readonly onLine: (line: HeardLine) => void,
    private readonly limits = { line: MAX_VOICE_LINE_BYTES, total: MAX_VOICE_OUTPUT_BYTES },
  ) {}

  push(chunk: Uint8Array): boolean {
    this.size += chunk.byteLength
    if (this.size > this.limits.total) return false
    let start = 0
    for (let index = 0; index <= chunk.byteLength; index++) {
      const end = index === chunk.byteLength
      if (!end && chunk[index] !== 0x0a) continue
      const piece = chunk.subarray(start, index)
      this.lineSize += piece.byteLength
      if (this.lineSize > this.limits.line) {
        this.skipping = true
        this.pending = ''
        this.decoder.decode()
      } else if (!this.skipping) {
        // A character split between two pieces waits for its other bytes.
        this.pending += this.decoder.decode(piece, { stream: end })
      }
      if (end) break
      this.finishLine()
      start = index + 1
    }
    return true
  }

  /** The output ended: a last line without its newline counts too. */
  end() {
    if (!this.skipping) this.pending += this.decoder.decode()
    this.finishLine()
  }

  private finishLine() {
    const text = this.skipping ? '' : this.pending
    this.pending = ''
    this.lineSize = 0
    this.skipping = false
    const line = readHeardLine(text)
    if (line) this.onLine(line)
  }
}

/** One line of the transcriber's output, or null for one that says nothing Gui reads. */
export function readHeardLine(text: string): HeardLine | null {
  if (!text.trim()) return null
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return null
  }
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  if (record.ready === true) return { ready: true }
  if (typeof record.text !== 'string' || typeof record.final !== 'boolean') return null
  return { text: record.text.slice(0, MAX_VOICE_TEXT_CHARS), final: record.final }
}

/** Two runs of words as one, a space between them when both have some. */
export function joinWords(a: string, b: string) {
  const first = a.trim()
  const second = b.trim()
  if (!first) return second
  if (!second) return first
  return `${first} ${second}`
}

/**
 * What's been heard of one comment: what has settled and the newest guess at what follows.
 * The transcriber says everything heard so far each time; one that repeats what settled
 * before only adds what's new.
 */
export class Heard {
  settled = ''
  guess = ''

  hear(text: string, final: boolean) {
    let words = text.trim()
    if (this.settled && words.startsWith(this.settled)) words = words.slice(this.settled.length)
    words = words.trim()
    if (final) {
      this.settled = joinWords(this.settled, words).slice(0, MAX_VOICE_TEXT_CHARS)
      this.guess = ''
    } else {
      this.guess = words.slice(0, MAX_VOICE_TEXT_CHARS)
    }
  }

  get text() {
    return joinWords(this.settled, this.guess).slice(0, MAX_VOICE_TEXT_CHARS)
  }
}

/** A sample from -1 to 1 as 16-bit PCM. */
export function pcm16(sample: number) {
  const clamped = Math.max(-1, Math.min(1, Number.isFinite(sample) ? sample : 0))
  return Math.round(clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff)
}

/**
 * Turns the microphone's samples, mono at its own rate, into VOICE_SAMPLE_RATE: each sample
 * out is the mean of the samples in its span, which keeps what's above the new rate's range
 * from folding back into speech. Spans carry over from one `push` to the next.
 */
export class Resampler {
  private readonly step: number
  /** The samples of a span not yet whole, kept for the next push */
  private carry = new Float32Array(0)
  /** Where the next span starts, in samples from the start of `carry` */
  private at = 0

  constructor(from: number, to = VOICE_SAMPLE_RATE) {
    if (!(from > 0) || !(to > 0)) throw new RangeError('Sample rates must be above 0.')
    this.step = from / to
  }

  /** Each 16-bit sample at the new rate goes to `out`, in order. */
  push(input: Float32Array, out: (sample: number) => void) {
    const carried = this.carry.length
    const total = carried + input.length
    const sample = (index: number) =>
      index < carried ? (this.carry[index] ?? 0) : (input[index - carried] ?? 0)
    let at = this.at
    while (at + this.step <= total) {
      const start = Math.floor(at)
      const end = Math.max(start + 1, Math.floor(at + this.step))
      let sum = 0
      for (let index = start; index < end; index++) sum += sample(index)
      out(pcm16(sum / (end - start)))
      at += this.step
    }
    const keep = Math.min(Math.floor(at), total)
    const rest = new Float32Array(total - keep)
    for (let index = keep; index < total; index++) rest[index - keep] = sample(index)
    this.carry = rest
    this.at = at - keep
  }
}

/**
 * How loud 16-bit samples are, 0 to 1, for the field's level: quiet speech sits near -40 dB
 * and loud speech near -10 dB (Gui Native's scale).
 */
export function voiceLevel(samples: Int16Array) {
  if (!samples.length) return 0
  let sum = 0
  for (const sample of samples) {
    const value = sample / 32768
    sum += value * value
  }
  const decibels = 20 * Math.log10(Math.max(Math.sqrt(sum / samples.length), 1e-6))
  return Math.min(Math.max((decibels + 50) / 40, 0), 1)
}
