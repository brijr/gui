import { stat } from 'node:fs/promises'
import { freemem } from 'node:os'
import { join } from 'node:path'
import { MAX_NARRATED_RECORDING_MS } from '../shared/bounded'
import { forkUtility, killUtility } from './process'
import { SPEECH_ENGINE, speechModel } from './speech-model'
import { SPEECH_RATE } from './speech-words'
import type { SpeechAnswer, SpeechMessage } from './speech-worker'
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
 *
 * Loading the model takes seconds, so a process may start with the recording (`prepareSpeech`)
 * and have it loaded by the time the person stops. It's only ever a head start: whatever goes
 * wrong with it, the clip goes to a new one, as if it hadn't been there.
 */

/** To read the model from a slow disk, then for each second of talking on a slow computer */
const TIMEOUT_MS = 2 * 60_000
const TIMEOUT_PER_SECOND_MS = 3000
/** How soon a process that has loaded the model says it has the clip, even on a busy computer */
const REACT_MS = 10_000
/** No recording takes this long: one that's still waiting for its clip was forgotten. */
const FORGOTTEN_MS = MAX_NARRATED_RECORDING_MS + 60_000
/**
 * What has to be free to load the model while the person records. It holds 0.8 GB until they
 * stop, and writing the clip down takes 2 GB: with twice that free, their apps and the recorder
 * keep 3 GB meanwhile. With less, it's loaded after they stop.
 */
const EARLY_FREE_BYTES = 4 * 1024 ** 3

const STOPPED = 'Transcription stopped.'
const MODEL_MISSING =
  'The speech model is gone. Pick Record with Voice again, and Gui offers to download it.'
const FAILED =
  'Gui couldn’t turn your voice into text. It needs about 2 GB of free memory: close some apps, then record again.'
const TOO_SLOW = 'Turning your voice into text took too long. Close some apps, then record again.'

interface SpeechProcess {
  /** Hands it the clip it was started without. */
  send: (clip: string) => void
  /** Ends it at once. */
  end: () => void
}

export interface SpeechOptions {
  ready: () => Promise<boolean>
  model: string
  engine: string
  /** Starts the worker, which answers once, or is gone without. */
  run: (args: string[], said: (message: SpeechMessage) => void, gone: () => void) => SpeechProcess
  /** What a clip of `seconds` may take, ms */
  timeout: (seconds: number) => number
  /** The worker `prepareSpeech` started for this clip, if it did */
  early: EarlySpeech | null
}

/** For `prepareSpeech`; the tests give their own. */
export interface EarlyOptions extends Pick<SpeechOptions, 'model' | 'engine' | 'run'> {
  /** The model is here, as `ready` found it last */
  here: () => boolean
  /** Bytes of memory free */
  free: () => number
  /** What loading the model may take, saying it has the clip, and waiting for one, ms */
  patience: { load: number; react: number; clip: number }
}

/** A worker that loads the model while the person records. */
export interface EarlySpeech {
  /** No clip is coming: ends it, and its memory goes at once. */
  end: () => void
  /** What it hears in `clip`, or null when it couldn't. It's over either way. */
  hear: (clip: string, signal: AbortSignal, timeout: number) => Promise<SpeechAnswer | null>
}

const defaults = (): SpeechOptions => ({
  ready: () => speechModel.ready(),
  model: speechModel.folder,
  engine: SPEECH_ENGINE,
  run: (args, said, gone) => {
    const worker = join(import.meta.dirname, 'speech-worker.js')
    const child = forkUtility(worker, args, 'Gui Speech')
    child.on('message', said)
    child.once('error', gone)
    child.once('exit', gone)
    return { send: (clip) => child.postMessage(clip), end: () => killUtility(child) }
  },
  timeout: (seconds) => TIMEOUT_MS + seconds * TIMEOUT_PER_SECOND_MS,
  early: null,
})

const earlyDefaults = (): EarlyOptions => ({
  ...defaults(),
  here: () => speechModel.here,
  free: freemem,
  patience: { load: TIMEOUT_MS, react: REACT_MS, clip: FORGOTTEN_MS },
})

/** The clip before: each takes 2 GB of memory, so they go one at a time. */
let last: Promise<unknown> = Promise.resolve()
/** Clips being written down, or waiting for that */
let clips = 0
/** The worker waiting for a recording to end: one at most, and none beside a clip's. */
let waiting: EarlySpeech | null = null

/**
 * Loads the model while a narrated clip records, for `transcribeSpeech` to use, which has to get
 * it, or `end` be called. Null when that isn't a good idea now: the clip is then written down
 * all the same, only later.
 */
export function prepareSpeech(options: Partial<EarlyOptions> = {}): EarlySpeech | null {
  const { engine, model, run, here, free, patience } = { ...earlyDefaults(), ...options }
  if (waiting || clips || !here() || free() < EARLY_FREE_BYTES) return null
  const began = performance.now()
  let loaded = false
  let over = false
  let said: (message: SpeechMessage | null) => void = () => {}
  let worker: SpeechProcess
  const end = () => {
    if (over) return
    over = true
    clearTimeout(forgotten)
    if (waiting === early) waiting = null
    worker.end()
  }
  const forgotten = setTimeout(end, patience.clip)
  const early: EarlySpeech = {
    end,
    hear: (clip, signal, timeout) => {
      clearTimeout(forgotten)
      return answered(signal, timeout, (answer) => {
        let late: NodeJS.Timeout | undefined
        const within = (ms: number) => {
          clearTimeout(late)
          late = setTimeout(answer, ms, null)
        }
        said = (message) => {
          if (!message || 'error' in message) answer(null)
          else if ('segments' in message) answer(message)
          else if (message.has === 'model') within(patience.react)
          else clearTimeout(late)
        }
        if (over) answer(null)
        else {
          const loading = patience.load - (performance.now() - began)
          within(loaded ? patience.react : Math.max(patience.react, loading))
          worker.send(clip)
        }
        return () => {
          clearTimeout(late)
          end()
        }
      })
    },
  }
  try {
    worker = run(
      [engine, model],
      (message) => {
        if ('has' in message) loaded = true
        said(message)
      },
      () => {
        end()
        said(null)
      },
    )
  } catch (error) {
    clearTimeout(forgotten)
    console.error('[gui] the speech model isn’t loaded early', error)
    return null
  }
  waiting = early
  return early
}

/** What's said in the clip `file`; the tests give their own `options`. */
export async function transcribeSpeech(
  file: string,
  signal: AbortSignal,
  options: Partial<SpeechOptions> = {},
): Promise<Transcript> {
  clips++
  const mine = last
    .then(() => hear(file, signal, { ...defaults(), ...options }))
    .finally(() => {
      clips--
      options.early?.end()
    })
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
  { ready, model, engine, run, timeout, early }: SpeechOptions,
): Promise<Transcript> {
  if (signal.aborted) throw new TranscribeError(STOPPED)
  if (!(await ready())) throw new TranscribeError(MODEL_MISSING)
  // 16-bit samples, after a header of next to nothing
  const seconds = (await stat(file)).size / 2 / SPEECH_RATE
  if (signal.aborted) throw new TranscribeError(STOPPED)
  let answer = early && (await early.hear(file, signal, timeout(seconds)))
  if (!answer) {
    // Another window's recording may have one waiting: that clip then goes without.
    waiting?.end()
    answer = await answered(signal, timeout(seconds), (answer) => {
      const said = (message: SpeechMessage) => 'has' in message || answer(message)
      return run([engine, model, file], said, () => answer(null)).end
    })
  }
  if (!answer) throw new TranscribeError(FAILED)
  if ('error' in answer) {
    console.error('[gui] the speech engine failed', answer.error)
    throw new TranscribeError(answer.missing ? TRANSCRIBER_MISSING : FAILED)
  }
  return { engine: 'parakeet', segments: transcriptSegments(answer.segments) }
}

/**
 * What a worker answers within `timeout`, null if it's gone without. `ask` returns what ends
 * the worker.
 */
function answered(
  signal: AbortSignal,
  timeout: number,
  ask: (answer: (given: SpeechAnswer | null) => void) => () => void,
): Promise<SpeechAnswer | null> {
  return new Promise((resolve, reject) => {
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
    const timer = setTimeout(fail(TOO_SLOW), timeout)
    signal.addEventListener('abort', stop, { once: true })
    kill = ask((given) => {
      end()
      resolve(given)
    })
  })
}
