import { join } from 'node:path'
import { app } from 'electron'
import { z } from 'zod'
import { THIS_COMPUTER, YOUR_COMPUTER } from '../shared/platform'
import { spawnProcess } from './process'

/**
 * Transcribes a narrated recording's audio on this Mac with Apple's SpeechAnalyzer
 * (macOS 26+), through the gui-transcribe helper (native/transcribe, scripts/build-native.sh).
 * Nothing leaves the machine; the system downloads a language's model the first time.
 */

export interface TranscriptWord {
  start: number
  end: number
  text: string
}

export interface TranscriptSegment {
  start: number
  end: number
  text: string
  words: TranscriptWord[]
}

/** Times are ms from the clip's start, the frames' and the timeline's clock. */
export interface Transcript {
  engine: 'apple' | 'parakeet'
  /** Apple's transcriber listens for one language; Parakeet (speech.ts) tells them apart itself. */
  locale?: string
  segments: TranscriptSegment[]
}

const TIMEOUT_MS = 3 * 60_000
const MAX_OUTPUT = 4 * 1024 * 1024

const ms = z
  .number()
  .finite()
  .min(0)
  .max(24 * 60 * 60 * 1000)
const word = z.object({ start: ms, end: ms, text: z.string().max(200) })
const segments = z
  .array(
    z.object({
      start: ms,
      end: ms,
      text: z.string().max(10_000),
      words: z.array(word).max(5000).default([]),
    }),
  )
  .max(5000)
const output = z.object({ locale: z.string().max(40), segments: z.unknown() })

export class TranscribeError extends Error {}

/** What a transcriber answered with, checked, in the order it was said. */
export function transcriptSegments(answer: unknown): TranscriptSegment[] {
  const parsed = segments.safeParse(answer)
  if (!parsed.success) throw new TranscribeError('Couldn’t read the transcript.')
  return parsed.data
    .map((segment) => ({ ...segment, text: segment.text.trim() }))
    .filter((segment) => segment.text)
    .sort((a, b) => a.start - b.start)
}

export function transcriberPath() {
  return app.isPackaged
    ? join(process.resourcesPath, 'bin', 'gui-transcribe')
    : join(app.getAppPath(), 'native', '.build', 'gui-transcribe')
}

/** Why this Mac can't transcribe at all, or null when it may. */
export function transcriptionUnavailable(): string | null {
  if (process.platform !== 'darwin') return 'Transcripts need macOS.'
  const major = Number(process.getSystemVersion().split('.')[0])
  if (Number.isFinite(major) && major < 26) return 'Transcripts need macOS 26 or later.'
  return null
}

/** The model download can be large; the helper gives up rather than run on. */
const PREPARE_TIMEOUT_MS = 15 * 60_000
let preparing: Promise<boolean> | null = null
let prepared = false

/**
 * Gets this Mac's speech model for the user's language before the first narrated clip, or the
 * first comment said aloud, needs it: the system downloads it once and keeps it. Runs once a
 * launch (again if it failed), and stops when Gui quits. Resolves with whether the model is here.
 */
export function prepareTranscription(helper = transcriberPath()): Promise<boolean> {
  if (prepared) return Promise.resolve(true)
  if (transcriptionUnavailable()) return Promise.resolve(false)
  if (preparing) return preparing
  const getting = new Promise<boolean>((resolve) => {
    const child = spawnProcess(helper, ['--prepare'], {
      stdio: 'ignore',
      timeout: PREPARE_TIMEOUT_MS,
      killSignal: 'SIGKILL',
    })
    const stop = () => child.kill('SIGKILL')
    app.once('will-quit', stop)
    let over = false
    const done = (ok: boolean) => {
      if (over) return
      over = true
      if (preparing === getting) preparing = null
      prepared = ok
      app.off('will-quit', stop)
      resolve(ok)
    }
    child.once('error', (error) => {
      console.error('[gui] could not get the speech model ready', error)
      done(false)
    })
    child.once('close', (code) => done(code === 0))
  })
  preparing = getting
  return getting
}

/** Why the transcriber can't be used, when its file is missing from this copy of Gui */
export const TRANSCRIBER_MISSING = 'The transcriber is missing from this copy of Gui.'

const EXIT_MESSAGES: Record<number, string> = {
  3: `Speech transcription is unavailable on ${THIS_COMPUTER}.`,
  4: `Speech transcription doesn’t support ${YOUR_COMPUTER}’s language yet.`,
}

/** What the transcriber's exit `code` means for the user, when it says it can't hear at all */
export function transcriberExitMessage(code: number): string | null {
  return EXIT_MESSAGES[code] ?? null
}

export async function transcribe(
  file: string,
  signal: AbortSignal,
  helper = transcriberPath(),
): Promise<Transcript> {
  const unavailable = transcriptionUnavailable()
  if (unavailable) throw new TranscribeError(unavailable)
  const { stdout, stderr, code } = await new Promise<{
    stdout: string
    stderr: string
    code: number | null
  }>((resolve, reject) => {
    const child = spawnProcess(helper, [file], {
      stdio: ['ignore', 'pipe', 'pipe'],
      signal,
      timeout: TIMEOUT_MS,
      killSignal: 'SIGKILL',
    })
    const out: Buffer[] = []
    const err: Buffer[] = []
    let size = 0
    child.stdout?.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_OUTPUT) child.kill('SIGKILL')
      else out.push(chunk)
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      if (err.reduce((total, part) => total + part.length, 0) < 4096) err.push(chunk)
    })
    child.on('error', (error: NodeJS.ErrnoException) => {
      if (error.name === 'AbortError') reject(new TranscribeError('Transcription stopped.'))
      else if (error.code === 'ENOENT') reject(new TranscribeError(TRANSCRIBER_MISSING))
      else reject(error)
    })
    child.on('close', (exitCode) =>
      resolve({
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8').trim(),
        code: exitCode,
      }),
    )
  })
  if (signal.aborted) throw new TranscribeError('Transcription stopped.')
  if (code !== 0) {
    throw new TranscribeError(
      (code !== null && EXIT_MESSAGES[code]) ||
        (stderr
          ? `Couldn’t transcribe: ${stderr.split('\n')[0].slice(0, 200)}`
          : 'Couldn’t transcribe the recording.'),
    )
  }
  const parsed = output.safeParse(JSON.parse(stdout || 'null'))
  if (!parsed.success) throw new TranscribeError('Couldn’t read the transcript.')
  return {
    engine: 'apple',
    locale: parsed.data.locale,
    segments: transcriptSegments(parsed.data.segments),
  }
}
