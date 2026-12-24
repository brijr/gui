import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { app } from 'electron'
import { z } from 'zod'
import { THIS_COMPUTER, YOUR_COMPUTER } from '../shared/platform'
import { spawnProcess } from './process'

/**
 * Transcribes a narrated recording's audio on this computer. On macOS 26+ that is Apple's
 * SpeechAnalyzer through the gui-transcribe helper (native/transcribe, scripts/build-native.sh);
 * on Windows it is Cohere Transcribe 2 through native/transcribe-win/gui_transcribe.py, on the
 * GPU when CUDA is available. Nothing leaves the machine; the speech model downloads once and
 * is kept locally.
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
  engine: 'apple' | 'cohere'
  locale: string
  segments: TranscriptSegment[]
}

const TIMEOUT_MS = 3 * 60_000
/** Windows: a first clip may wait for the model to finish loading (or downloading). */
const WINDOWS_TIMEOUT_MS = 10 * 60_000
const MAX_OUTPUT = 4 * 1024 * 1024

const ms = z
  .number()
  .finite()
  .min(0)
  .max(24 * 60 * 60 * 1000)
const word = z.object({ start: ms, end: ms, text: z.string().max(200) })
const output = z.object({
  locale: z.string().max(40),
  segments: z
    .array(
      z.object({
        start: ms,
        end: ms,
        text: z.string().max(10_000),
        words: z.array(word).max(5000).default([]),
      }),
    )
    .max(5000),
})

export class TranscribeError extends Error {}

export function transcriberPath() {
  return app.isPackaged
    ? join(process.resourcesPath, 'bin', 'gui-transcribe')
    : join(app.getAppPath(), 'native', '.build', 'gui-transcribe')
}

/** The Windows helper's folder: packaged in resources/bin/gui-transcribe, or native/transcribe-win in a checkout. */
export function windowsTranscriberDir() {
  return app.isPackaged
    ? join(process.resourcesPath, 'bin', 'gui-transcribe')
    : join(app.getAppPath(), 'native', 'transcribe-win')
}

/** The Python helper Gui runs on Windows. */
export function windowsTranscriberScript() {
  return join(windowsTranscriberDir(), 'gui_transcribe.py')
}

/**
 * The Python that runs gui_transcribe.py: the venv native/transcribe-win/setup.ps1 makes in
 * Gui's app data folder (or the one named by GUI_TRANSCRIBE_PYTHON). Null when it isn't here.
 */
export function windowsTranscriberPython(): string | null {
  const override = process.env.GUI_TRANSCRIBE_PYTHON
  if (override) return existsSync(override) ? override : null
  const candidates: string[] = []
  try {
    candidates.push(join(app.getPath('userData'), 'transcribe', 'venv', 'Scripts', 'python.exe'))
  } catch {
    // Not under Electron (unit tests): fall back to the app data folder below.
  }
  if (process.env.APPDATA) {
    candidates.push(join(process.env.APPDATA, 'Gui', 'transcribe', 'venv', 'Scripts', 'python.exe'))
  }
  return candidates.find((candidate) => existsSync(candidate)) ?? null
}

/** Why this computer can't transcribe narrated recordings at all, or null when it may. */
export function transcriptionUnavailable(): string | null {
  if (process.platform === 'darwin') {
    const major = Number(process.getSystemVersion().split('.')[0])
    if (Number.isFinite(major) && major < 26) return 'Transcripts need macOS 26 or later.'
    return null
  }
  if (process.platform === 'win32') {
    if (!windowsTranscriberPython() || !existsSync(windowsTranscriberScript())) {
      return 'Transcription isn’t set up yet: run native\\transcribe-win\\setup.ps1 in the Gui folder.'
    }
    return null
  }
  return 'Transcripts need macOS or Windows.'
}

/**
 * Why Voice mode (live microphone comments, which stream audio through the helper's --listen
 * mode) can't transcribe here, or null when it can. Windows has only the recording helper.
 */
export function voiceTranscriptionUnavailable(): string | null {
  if (process.platform !== 'darwin') return 'Voice mode needs macOS.'
  const major = Number(process.getSystemVersion().split('.')[0])
  if (Number.isFinite(major) && major < 26) return 'Voice mode needs macOS 26 or later.'
  return null
}

/** The model download can be large; the helper gives up rather than run on. */
const PREPARE_TIMEOUT_MS = 15 * 60_000
let preparing: Promise<boolean> | null = null
let prepared = false

/** How to run the transcriber helper on this computer, and the arguments that follow. */
function transcriberLaunch(
  helper: string,
  args: string[],
): { command: string; args: string[]; timeout: number } {
  if (process.platform !== 'win32') {
    return { command: helper, args, timeout: TIMEOUT_MS }
  }
  const python = windowsTranscriberPython()
  if (!python) throw new TranscribeError(TRANSCRIBER_MISSING)
  return {
    command: python,
    args: [windowsTranscriberScript(), ...args],
    timeout: WINDOWS_TIMEOUT_MS,
  }
}

/** The user's locale, for the Windows helper's language choice (e.g. "en-US" -> English). */
function userLocale(): string {
  try {
    const read = (app as { getLocale?: () => string }).getLocale
    return typeof read === 'function' ? read.call(app) : ''
  } catch {
    return ''
  }
}

/**
 * Gets this computer's speech model ready before the first narrated clip, or the first comment
 * said aloud, needs it: on macOS the system downloads it once, on Windows the helper fetches the
 * Cohere Transcribe 2 weights into the local Hugging Face cache. Runs once a launch (again if it
 * failed), and stops when Gui quits. Resolves with whether the model is here.
 */
export function prepareTranscription(helper = transcriberPath()): Promise<boolean> {
  if (prepared) return Promise.resolve(true)
  if (transcriptionUnavailable()) return Promise.resolve(false)
  if (preparing) return preparing
  const getting = new Promise<boolean>((resolve) => {
    let launch: ReturnType<typeof transcriberLaunch>
    try {
      launch = transcriberLaunch(helper, ['--prepare'])
    } catch {
      resolve(false)
      return
    }
    const child = spawnProcess(launch.command, launch.args, {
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

/** Reads the helper's JSON output into a Transcript: segments trimmed, emptied ones dropped, in start order. */
export function parseTranscriptOutput(stdout: string, engine: Transcript['engine']): Transcript {
  let data: unknown
  try {
    data = JSON.parse(stdout || 'null')
  } catch {
    throw new TranscribeError('Couldn’t read the transcript.')
  }
  const parsed = output.safeParse(data)
  if (!parsed.success) throw new TranscribeError('Couldn’t read the transcript.')
  return {
    engine,
    locale: parsed.data.locale,
    segments: parsed.data.segments
      .map((segment) => ({ ...segment, text: segment.text.trim() }))
      .filter((segment) => segment.text)
      .sort((a, b) => a.start - b.start),
  }
}

export async function transcribe(
  file: string,
  signal: AbortSignal,
  helper = transcriberPath(),
): Promise<Transcript> {
  const unavailable = transcriptionUnavailable()
  if (unavailable) throw new TranscribeError(unavailable)
  const windows = process.platform === 'win32'
  const launch = transcriberLaunch(helper, windows ? [file, '--locale', userLocale()] : [file])
  const { stdout, stderr, code } = await new Promise<{
    stdout: string
    stderr: string
    code: number | null
  }>((resolve, reject) => {
    const child = spawnProcess(launch.command, launch.args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      signal,
      timeout: launch.timeout,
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
  return parseTranscriptOutput(stdout, windows ? 'cohere' : 'apple')
}
