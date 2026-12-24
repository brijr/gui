import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { forkUtility, killUtility } from './process'
import { SPEECH_ENGINE, speechModel } from './speech-model'
import { SPEECH_RATE } from './speech-words'
import type { SpeechAnswer } from './speech-worker'
import {
  TRANSCRIBER_MISSING,
  TranscribeError,
  type Transcript,
  transcriptSegments,
} from './transcribe'

/**
 * Transcribes a narrated recording's audio where the system can't (Windows): with the speech
 * model Gui downloaded (speech-model.ts), on this computer, in a process of its own
 * (speech-worker.ts). Times and words are as Apple's transcriber gives them (transcribe.ts).
 */

/** To read the model from a slow disk, then for each second of talking on a slow computer */
const TIMEOUT_MS = 2 * 60_000
const TIMEOUT_PER_SECOND_MS = 3000

const STOPPED = 'Transcription stopped.'
const MODEL_MISSING =
  'The speech model is gone. Pick Record with Voice again, and Gui offers to download it.'
const FAILED =
  'Gui couldn’t turn your voice into text. It needs about 2 GB of free memory: close some apps, then record again.'
const TOO_SLOW = 'Turning your voice into text took too long. Close some apps, then record again.'

export interface SpeechOptions {
  ready: () => Promise<boolean>
  model: string
  engine: string
  /** Starts the worker, which answers once, or is gone without; returns what ends it at once. */
  run: (args: string[], answered: (answer: SpeechAnswer) => void, gone: () => void) => () => void
  /** What a clip of `seconds` may take, ms */
  timeout: (seconds: number) => number
}

const defaults = (): SpeechOptions => ({
  ready: () => speechModel.ready(),
  model: speechModel.folder,
  engine: SPEECH_ENGINE,
  run: (args, answered, gone) => {
    const worker = join(import.meta.dirname, 'speech-worker.js')
    const child = forkUtility(worker, args, 'Gui Speech')
    child.once('message', answered)
    child.once('error', gone)
    child.once('exit', gone)
    return () => killUtility(child)
  },
  timeout: (seconds) => TIMEOUT_MS + seconds * TIMEOUT_PER_SECOND_MS,
})

/** The clip before: each takes 2 GB of memory, so they go one at a time. */
let last: Promise<unknown> = Promise.resolve()

/** What's said in the clip `file`; the tests give their own `options`. */
export async function transcribeSpeech(
  file: string,
  signal: AbortSignal,
  options: Partial<SpeechOptions> = {},
): Promise<Transcript> {
  const mine = last.then(() => hear(file, signal, { ...defaults(), ...options }))
  last = mine.catch(() => undefined)
  // Stopped, one still waiting for another project's clip doesn't wait it out.
  const stopped = new Promise<never>((_resolve, reject) =>
    signal.addEventListener('abort', () => reject(new TranscribeError(STOPPED)), { once: true }),
  )
  return Promise.race([mine, stopped])
}

async function hear(
  file: string,
  signal: AbortSignal,
  { ready, model, engine, run, timeout }: SpeechOptions,
): Promise<Transcript> {
  if (signal.aborted) throw new TranscribeError(STOPPED)
  if (!(await ready())) throw new TranscribeError(MODEL_MISSING)
  // 16-bit samples, after a header of next to nothing
  const seconds = (await stat(file)).size / 2 / SPEECH_RATE
  if (signal.aborted) throw new TranscribeError(STOPPED)
  const answer = await new Promise<SpeechAnswer>((resolve, reject) => {
    let kill = () => {}
    // Answered or not, its memory goes at once, rather than as its native code winds down.
    const end = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', stop)
      kill()
    }
    const fail = (error: string) => () => {
      end()
      reject(new TranscribeError(error))
    }
    const stop = fail(STOPPED)
    const timer = setTimeout(fail(TOO_SLOW), timeout(seconds))
    signal.addEventListener('abort', stop, { once: true })
    kill = run(
      [engine, model, file],
      (given) => {
        end()
        resolve(given)
      },
      fail(FAILED),
    )
  })
  if ('error' in answer) {
    console.error('[gui] the speech engine failed', answer.error)
    throw new TranscribeError(answer.missing ? TRANSCRIBER_MISSING : FAILED)
  }
  return { engine: 'parakeet', segments: transcriptSegments(answer.segments) }
}
