import { existsSync } from 'node:fs'
import { app, systemPreferences, type WebContents } from 'electron'
import { MAX_VOICE_COMMENT_MS, MAX_VOICE_PENDING_BYTES } from '../shared/bounded'
import { Events } from '../shared/ipc'
import { THIS_COMPUTER } from '../shared/platform'
import type { NoteFieldMode } from '../shared/types'
import {
  Heard,
  HeardLines,
  VOICE_FIRST_LONGEST_MS,
  VOICE_FIRST_MS,
  VOICE_QUIET_MS,
  VOICE_RISE,
  VOICE_WAIT_MS,
  type VoiceCapture,
  type VoiceCaptureFailure,
  type VoiceField,
  voiceLevel,
} from '../shared/voice'
import { type ChildProcess, endInput, spawnProcess, writeInput } from './process'
import {
  prepareTranscription,
  TRANSCRIBER_MISSING,
  transcriberExitMessage,
  transcriberPath,
  transcriptionUnavailable,
} from './transcribe'

/**
 * Voice mode: Design mode with the microphone (shared/voice.ts). A pick opens the comment
 * field and, in the window's page, the microphone; what it hears comes here and goes to the
 * transcriber's live mode (`gui-transcribe --listen`), whose words show in the field as they
 * come. A quiet spell ends the comment, and its words go where Return would send them typed
 * there: into the tab's chat as said aloud, or as the pick's note to an outside agent waiting.
 *
 * Audio only passes through: it's written to the transcriber as it comes, and never kept,
 * saved or played.
 */

/** Record with Voice's words, for the same trouble */
export const MICROPHONE_OFF =
  'Gui can’t use the microphone. Turn it on in System Settings → Privacy & Security → Microphone.'
const NO_MICROPHONE = 'Gui can’t find a microphone.'
const MICROPHONE_FAILED = 'The microphone didn’t start. Try again.'
const NOT_HEARD = 'Gui couldn’t hear that. Try again.'
const GETTING_MODEL = `Getting the speech model ready. It downloads once from Apple and stays on ${THIS_COMPUTER}.`
const MODEL_READY = 'The speech model is ready. Click an element or drag an area to talk.'
/** Reopening Gui gets the model again: it's got once a launch (`prepareTranscription`). */
const MODEL_STUCK =
  'macOS still says the speech model isn’t ready. Quit and reopen Gui, then try again.'
const NO_MODEL = 'Gui couldn’t get the speech model. Check the connection, then try again.'
/** Under the e2e tests without both test doors (below): they never hear the microphone. */
const OFF_IN_TESTS = 'Voice mode is off in tests without a recorded voice.'

// Under the e2e tests only (an unpackaged build with GUI_E2E_BACKGROUND=1), a stub that
// prints scripted words stands in for the transcriber (GUI_E2E_VOICE_HELPER), and a recorded
// WAV for the microphone (GUI_E2E_VOICE_AUDIO). Without both, Voice mode is off there.
function underTest() {
  return !app.isPackaged && process.env.GUI_E2E_BACKGROUND === '1'
}

function testAudio() {
  return (underTest() && process.env.GUI_E2E_VOICE_AUDIO) || null
}

function testHelper() {
  return (underTest() && process.env.GUI_E2E_VOICE_HELPER) || null
}

/**
 * Before the app is ready. Under the e2e tests, Chromium's fake capture gives getUserMedia the
 * recorded WAV where the microphone would be; nothing plays it.
 */
export function applyVoiceTestSwitches() {
  const audio = testAudio()
  if (!audio) return
  app.commandLine.appendSwitch('use-fake-device-for-media-stream')
  app.commandLine.appendSwitch('use-file-for-fake-audio-capture', audio)
}

/** The transcriber Voice mode runs (the e2e tests' stub, under them) */
export function voiceHelper() {
  return testHelper() ?? transcriberPath()
}

/** Why the transcriber said it can't hear here, for the rest of the launch */
let refused: string | null = null
let helperFound: boolean | null = null
const availability = new Set<() => void>()

/** Why Voice mode can't be used, in words for its button, or null when it can. */
export function voiceUnavailable(): string | null {
  if (underTest()) return testHelper() && testAudio() ? refused : OFF_IN_TESTS
  const system = transcriptionUnavailable()
  if (system) return system
  if (refused) return refused
  helperFound ??= existsSync(transcriberPath())
  return helperFound ? null : TRANSCRIBER_MISSING
}

/** Calls `listener` when `voiceUnavailable` may say something else; returns how to stop. */
export function onVoiceAvailability(listener: () => void) {
  availability.add(listener)
  return () => {
    availability.delete(listener)
  }
}

function refuse(reason: string) {
  if (refused === reason) return
  refused = reason
  for (const listener of availability) listener()
}

/** Transcribers listening now: none outlives Gui. */
const live = new Set<ChildProcess>()
let stopsAtQuit = false

function track(child: ChildProcess) {
  live.add(child)
  if (stopsAtQuit) return
  stopsAtQuit = true
  app.on('will-quit', () => {
    for (const each of live) each.kill('SIGKILL')
    live.clear()
  })
}

/** How a comment's listening ended */
export type ListenEnd =
  /** The last words are in. */
  | { kind: 'done' }
  /** This computer doesn't have the speech model for the language yet. */
  | { kind: 'model' }
  /** It can't hear here at all, and the button says why from now on. */
  | { kind: 'unavailable'; reason: string }
  | { kind: 'failed' }

export interface ListenEvents {
  /** It hears now: audio written before waited for it. */
  ready(): void
  /** Everything heard so far; `final` once that much has settled. */
  heard(text: string, final: boolean): void
  /** Once, unless it was cancelled. */
  ended(end: ListenEnd): void
}

/** One comment's transcriber */
export interface Listener {
  /** 16 kHz mono 16-bit PCM, as it comes */
  write(pcm: Uint8Array): void
  /** No more audio: the last words settle, then it ends. */
  finish(): void
  /** Stops it now: nothing more comes from it. */
  cancel(): void
}

/** Once the audio ends, how long the last words may take before what's heard is all of it */
const SETTLE_MS = 5000
const MAX_ERROR_BYTES = 4096

/** Starts a transcriber for one comment; `hints` are words to expect, such as the pick's. */
export function listen(
  events: ListenEvents,
  hints: readonly string[] = [],
  helper = voiceHelper(),
): Listener {
  const args = ['--listen']
  // A page's words that read like one of the helper's flags would be taken for it.
  for (const hint of hints) if (!hint.trimStart().startsWith('-')) args.push('--hint', hint)
  const child = spawnProcess(helper, args, { stdio: ['pipe', 'pipe', 'pipe'] })
  track(child)
  let over = false
  let finishing = false
  /** It took too long to settle and was stopped: what it said is all there is. */
  let settled = false
  /** It said more than MAX_VOICE_OUTPUT_BYTES. */
  let overran = false
  let settle: ReturnType<typeof setTimeout> | undefined
  let errors = ''
  const stop = () => {
    over = true
    clearTimeout(settle)
    live.delete(child)
  }
  const end = (result: ListenEnd) => {
    if (over) return
    stop()
    events.ended(result)
  }
  const lines = new HeardLines((line) => {
    if (over) return
    if ('ready' in line) events.ready()
    else events.heard(line.text, line.final)
  })
  child.stdout?.on('data', (chunk: Buffer) => {
    if (over || overran || lines.push(chunk)) return
    overran = true
    child.kill('SIGKILL')
  })
  child.stderr?.on('data', (chunk: Buffer) => {
    if (errors.length < MAX_ERROR_BYTES)
      errors += chunk.toString('utf8').slice(0, MAX_ERROR_BYTES - errors.length)
  })
  child.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') {
      refuse(TRANSCRIBER_MISSING)
      end({ kind: 'unavailable', reason: TRANSCRIBER_MISSING })
      return
    }
    console.error('[gui] Voice mode could not listen', error)
    end({ kind: 'failed' })
  })
  child.on('close', (code) => {
    if (over) return
    if (overran) {
      end({ kind: 'failed' })
      return
    }
    lines.end()
    if (settled || code === 0) {
      end({ kind: 'done' })
      return
    }
    if (code === 5) {
      end({ kind: 'model' })
      return
    }
    const reason = code === null ? null : transcriberExitMessage(code)
    if (reason) {
      refuse(reason)
      end({ kind: 'unavailable', reason })
      return
    }
    console.error('[gui] Voice mode stopped hearing', code, errors.trim().split('\n')[0])
    end({ kind: 'failed' })
  })
  return {
    write(pcm) {
      if (over || finishing) return
      // A transcriber that stopped reading doesn't make Gui keep the audio.
      if ((child.stdin?.writableLength ?? 0) > MAX_VOICE_PENDING_BYTES) return
      writeInput(child, pcm)
    },
    finish() {
      if (over || finishing) return
      finishing = true
      endInput(child)
      settle = setTimeout(() => {
        settled = true
        child.kill('SIGKILL')
      }, SETTLE_MS)
    },
    cancel() {
      if (over) return
      stop()
      child.kill('SIGKILL')
    },
  }
}

/**
 * Whether Gui may use the microphone. macOS asks the user the first time; after a no, only
 * System Settings can turn it on.
 */
async function microphoneAllowed() {
  if (testAudio() || process.platform !== 'darwin') return true
  const status = systemPreferences.getMediaAccessStatus('microphone')
  if (status === 'granted') return true
  if (status !== 'not-determined') return false
  return systemPreferences.askForMediaAccess('microphone').catch(() => false)
}

/**
 * Window pages (by webContents id) that may open the microphone, once, for the comment being
 * said (its hold): the session's permission handlers let that request through (index.ts).
 */
const armed = new Map<number, number>()

/** For the permission request: true once for a page Voice mode asked to listen */
export function takeMicrophone(page: number) {
  return armed.delete(page)
}

/** For the permission check: whether the page may ask for the microphone now */
export function microphoneArmed(page: number) {
  return armed.has(page)
}

/** Opens or closes the microphone in a window's page, for one comment */
export function sendCapture(page: WebContents, capture: VoiceCapture) {
  if (page.isDestroyed()) return
  if (capture.listen) armed.set(page.id, capture.hold)
  else if (armed.get(page.id) === capture.hold) armed.delete(page.id)
  page.send(Events.voiceCapture, capture)
}

/** What a tab gives Voice mode */
export interface VoiceHost {
  /**
   * The tab's opening now (its ProjectResources and generation): the check says false once
   * it's closed or replaced, and words for it go nowhere then.
   */
  opening(): () => boolean
  /** What the comment field shows of the comment being said (null: it's for typing again) */
  show(field: VoiceField | null): void
  /** Opens or closes the microphone in the window's page */
  capture(capture: VoiceCapture): void
  /** Sends the words where Return would send typed ones (`sendSpoken`); false: nothing took them */
  send(text: string): boolean
}

/** Where words said aloud can go from a pick's field, as words typed there would */
export interface SpokenRoutes {
  /** What the field is for (`noteFieldMode`) */
  mode: NoteFieldMode
  /** Into the tab's chat with what's picked, said aloud; false when the chat didn't take them */
  comment(text: string): boolean
  /** Onto the field's pick as its note, and the field closes; false when the pick is gone */
  note(text: string): boolean
  /** What's picked, with its notes, to the outside agent waiting */
  submit(): void
}

/**
 * Words said aloud go where Return would send them typed in their field: as a comment, into the
 * chat; for an outside agent waiting, onto the pick as its note and then to the agent with
 * what's picked; as a note, onto the pick. False when nothing took them: they stay in the field.
 */
export function sendSpoken(text: string, routes: SpokenRoutes): boolean {
  if (routes.mode === 'comment') return routes.comment(text)
  if (!routes.note(text)) return false
  if (routes.mode !== 'note') routes.submit()
  return true
}

/** What Voice mode hears and waits with; the tests give their own. */
export interface VoiceDeps {
  listen(events: ListenEvents, hints: readonly string[]): Listener
  microphone(): Promise<boolean>
  /** Gets the speech model; true once it's here */
  prepare(): Promise<boolean>
  unavailable(): string | null
  /** Runs `run` in `ms`; returns how to cancel it */
  later(ms: number, run: () => void): () => void
}

export const voiceDeps: VoiceDeps = {
  listen: (events, hints) => listen(events, hints),
  microphone: microphoneAllowed,
  prepare: () => prepareTranscription(voiceHelper()),
  unavailable: voiceUnavailable,
  later(ms, run) {
    const timer = setTimeout(run, ms)
    return () => clearTimeout(timer)
  },
}

type Stage =
  /** Asking for the microphone, or the transcriber is starting: the audio waits for it */
  | 'starting'
  | 'listening'
  /** The microphone is off, the last words are coming, and the wait has begun. */
  | 'settling'
  /** The words are all in, and go when the wait is over. */
  | 'waiting'
  /** A click in the field: the words are there to fix. */
  | 'held'
  /** Why nothing is heard, or the speech model on its way */
  | 'note'

/** Stages in which the comment is being said, or about to go: Return sends it. */
const SAYING = new Set<Stage>(['starting', 'listening', 'settling', 'waiting'])

interface Comment {
  hold: number
  /** Its tab's opening is still the one it began in */
  opened: () => boolean
  stage: Stage
  heard: Heard
  listener: Listener | null
  /** The window's page captures the microphone for it. */
  capturing: boolean
  level: number
  /** Someone talked since the quiet spell began, and how long its first words were waited for */
  talked: boolean
  waited: number
  /** The wait after the microphone closed is over: the words go once they're in. */
  due: boolean
  /** Cancels its timers: the quiet spell (first, then between words), the longest, the wait */
  quiet?: () => void
  longest?: () => void
  wait?: () => void
}

/** Each comment's number, across tabs, so audio for one never reaches another */
let holds = 0

/**
 * One tab's Voice mode: the comment being said at its page, from the pick that opens the
 * microphone until its words go into the chat, are thrown away or are held in the field.
 */
export class VoiceMode {
  private comment: Comment | null = null
  /** The field said the model is ready, and nothing has listened since. */
  private saidReady = false

  constructor(
    private readonly host: VoiceHost,
    private readonly deps: VoiceDeps = voiceDeps,
  ) {}

  /** There's a comment being said, waiting to go, held in the field, or a note: Esc ends it. */
  get busy() {
    return this.comment !== null
  }

  /** The words a click in the field left there to fix, or null */
  get held() {
    return this.comment?.stage === 'held' ? this.comment.heard.text : null
  }

  /**
   * A pick: the microphone opens for its comment. `hints` are words to expect, such as the
   * picked heading's. What was being said at the last pick went at the click (`sendNow`),
   * before this pick joined what's picked; anything left of it is dropped.
   */
  begin(hints: readonly string[] = []) {
    this.drop()
    const comment: Comment = {
      hold: ++holds,
      opened: this.host.opening(),
      stage: 'starting',
      heard: new Heard(),
      listener: null,
      capturing: false,
      level: 0,
      talked: false,
      waited: 0,
      due: false,
    }
    this.comment = comment
    const unavailable = this.deps.unavailable()
    if (unavailable) {
      this.note(comment, unavailable)
      return
    }
    this.showHeard(comment)
    void this.deps.microphone().then((allowed) => {
      if (!this.current(comment) || comment.stage !== 'starting') return
      if (!allowed) {
        this.note(comment, MICROPHONE_OFF)
        return
      }
      comment.listener = this.deps.listen(
        {
          ready: () => this.ready(comment),
          heard: (text, final) => this.hear(comment, text, final),
          ended: (end) => this.ended(comment, end),
        },
        hints,
      )
      if (!this.current(comment) || comment.stage !== 'starting') return
      comment.capturing = true
      this.host.capture({ hold: comment.hold, listen: true })
      comment.longest = this.deps.later(MAX_VOICE_COMMENT_MS, () => this.stopListening(comment))
    })
  }

  /** The window's page heard `pcm` for comment `hold`; false when nothing listens for it */
  audio(hold: number, pcm: Uint8Array) {
    const comment = this.comment
    if (!comment || comment.hold !== hold || !comment.capturing || !this.current(comment))
      return false
    comment.listener?.write(pcm)
    const level = Math.round(voiceLevel(samples(pcm)) * 20) / 20
    if (level >= comment.level + VOICE_RISE) comment.talked = true
    if (level !== comment.level) {
      comment.level = level
      this.showHeard(comment)
    }
    return true
  }

  /** The window's page couldn't capture the microphone for comment `hold`. */
  captureFailed(hold: number, reason: VoiceCaptureFailure['reason']) {
    const comment = this.comment
    if (!comment || comment.hold !== hold || !comment.capturing || !this.current(comment)) return
    this.note(
      comment,
      reason === 'denied'
        ? MICROPHONE_OFF
        : reason === 'missing'
          ? NO_MICROPHONE
          : MICROPHONE_FAILED,
    )
  }

  /** Return: the comment being said, or waiting, goes now with what's been heard. */
  sendNow() {
    const comment = this.comment
    if (!comment || !SAYING.has(comment.stage)) return false
    return this.deliver(comment)
  }

  /**
   * A click in the field while a comment is said or waits: the microphone stops and the words
   * stay there to fix. Returns them, or null when nothing was heard (the field is for typing).
   */
  hold() {
    const comment = this.comment
    if (!comment || !SAYING.has(comment.stage) || !this.current(comment)) return null
    const text = comment.heard.text
    this.stop(comment)
    if (!text) {
      this.drop()
      return null
    }
    comment.stage = 'held'
    this.host.show({ state: 'held', text })
    return text
  }

  /** Esc, or the field closing: what's being said, waits to go or was held is thrown away. False when there's none. */
  cancel() {
    const comment = this.comment
    if (!comment) return false
    this.closeQuietly(comment)
    return true
  }

  /**
   * Voice mode ends: the microphone closes. With `sendFinished` (only Voice mode ended, and
   * Design mode stays on), words the user had stopped saying still go; anything else, and
   * everything once Design mode ends (the chat takes no comment then), is dropped.
   */
  end({ sendFinished }: { sendFinished: boolean }) {
    const comment = this.comment
    if (!comment) return
    const finished = comment.stage === 'settling' || comment.stage === 'waiting'
    if (sendFinished && finished && comment.heard.text) {
      this.deliver(comment, false)
      return
    }
    this.drop()
  }

  /** The tab closes: everything stops, and nothing goes or shows. */
  dispose() {
    const comment = this.comment
    if (comment) this.stop(comment)
    this.comment = null
  }

  /** Whether `comment` is still the one being said, in the tab's opening it began in. */
  private current(comment: Comment) {
    if (this.comment !== comment) return false
    if (comment.opened()) return true
    // The tab opened something else: the words go nowhere.
    this.stop(comment)
    this.comment = null
    return false
  }

  private ready(comment: Comment) {
    if (!this.current(comment) || comment.stage !== 'starting') return
    comment.stage = 'listening'
    this.saidReady = false
    this.quietAfter(comment, VOICE_FIRST_MS)
  }

  private hear(comment: Comment, text: string, final: boolean) {
    if (!this.current(comment)) return
    if (comment.stage === 'starting') comment.stage = 'listening'
    if (comment.stage !== 'listening' && comment.stage !== 'settling') return
    const before = comment.heard.text
    comment.heard.hear(text, final)
    if (comment.stage === 'listening' && comment.heard.text !== before)
      this.quietAfter(comment, VOICE_QUIET_MS)
    this.showHeard(comment)
  }

  /**
   * The comment ends after `ms` unless new words come first: before any, the field closes
   * quietly (the pick stays), or waits on for someone talking whose words are late; after some,
   * the microphone closes and they go.
   */
  private quietAfter(comment: Comment, ms: number) {
    comment.quiet?.()
    comment.quiet = this.deps.later(ms, () => {
      if (!this.current(comment)) return
      if (comment.heard.text) return this.stopListening(comment)
      comment.waited += ms
      if (!comment.talked || comment.waited >= VOICE_FIRST_LONGEST_MS)
        return this.closeQuietly(comment)
      comment.talked = false
      this.quietAfter(comment, ms)
    })
  }

  /** The microphone closes; the last words come, and the words go VOICE_WAIT_MS from now. */
  private stopListening(comment: Comment) {
    if (!this.current(comment)) return
    if (comment.stage !== 'starting' && comment.stage !== 'listening') return
    const listener = comment.listener
    if (!listener) {
      // Still asking for the microphone: nothing was heard.
      this.closeQuietly(comment)
      return
    }
    this.cancelTimers(comment)
    this.closeMicrophone(comment)
    comment.stage = 'settling'
    listener.finish()
    comment.wait = this.deps.later(VOICE_WAIT_MS, () => this.waitOver(comment))
    this.showHeard(comment)
  }

  private waitOver(comment: Comment) {
    if (!this.current(comment)) return
    comment.due = true
    if (comment.stage === 'waiting') this.deliver(comment)
  }

  private ended(comment: Comment, end: ListenEnd) {
    if (!this.current(comment)) return
    comment.listener = null
    if (end.kind === 'done') this.done(comment)
    else if (end.kind === 'model') this.getModel(comment)
    else if (end.kind === 'unavailable') this.note(comment, end.reason)
    else if (comment.heard.text) {
      // What was heard before it failed stays in the field, to send with Return.
      this.stop(comment)
      comment.stage = 'held'
      this.host.show({ state: 'held', text: comment.heard.text })
    } else this.note(comment, NOT_HEARD)
  }

  /** The transcriber is done: the words wait, or with none the field closes quietly. */
  private done(comment: Comment) {
    if (!SAYING.has(comment.stage)) return
    if (!comment.heard.text) {
      this.closeQuietly(comment)
      return
    }
    if (comment.stage !== 'settling') {
      // It stopped hearing before a quiet spell did: the words wait as if from now.
      this.cancelTimers(comment)
      this.closeMicrophone(comment)
      comment.wait = this.deps.later(VOICE_WAIT_MS, () => this.waitOver(comment))
    }
    comment.stage = 'waiting'
    this.showHeard(comment)
    if (comment.due) this.deliver(comment)
  }

  /**
   * The language's speech model isn't here yet: get it, and say so until it is. Still missing
   * after the field said it's ready, getting it again wouldn't help.
   */
  private getModel(comment: Comment) {
    if (this.saidReady) {
      this.note(comment, MODEL_STUCK)
      return
    }
    this.note(comment, GETTING_MODEL)
    void this.deps.prepare().then((ready) => {
      if (!this.current(comment) || comment.stage !== 'note') return
      this.saidReady = ready
      this.host.show({ state: 'note', message: ready ? MODEL_READY : NO_MODEL })
    })
  }

  /**
   * The words go into the chat. When it doesn't take them they stay in the field to send
   * again (`hold`), unless Voice mode is ending.
   */
  private deliver(comment: Comment, keep = true) {
    const text = comment.heard.text
    if (!this.current(comment)) return false
    this.stop(comment)
    this.comment = null
    const sent = text !== '' && this.host.send(text)
    // Sending may have begun the next comment, whose field is its own.
    if (this.comment) return sent
    if (sent || !text || !keep) {
      this.host.show(null)
      return sent
    }
    comment.stage = 'held'
    this.comment = comment
    this.host.show({ state: 'held', text })
    return false
  }

  private note(comment: Comment, message: string) {
    this.stop(comment)
    comment.stage = 'note'
    this.host.show({ state: 'note', message })
  }

  private showHeard(comment: Comment) {
    const { heard } = comment
    if ((comment.stage === 'settling' || comment.stage === 'waiting') && heard.text)
      this.host.show({ state: 'sending', text: heard.text })
    else
      this.host.show({
        state: 'listening',
        settled: heard.settled,
        guess: heard.guess,
        level: comment.capturing ? comment.level : 0,
      })
  }

  /** The comment goes, and nothing is sent: the field is its own again, for typing. */
  private drop() {
    const comment = this.comment
    if (!comment) return
    this.stop(comment)
    this.comment = null
    this.host.show(null)
  }

  /** Nothing was said, or it was thrown away: the comment goes, and its field closes. */
  private closeQuietly(comment: Comment) {
    this.stop(comment)
    this.comment = null
    this.host.show({ state: 'closed' })
  }

  /** Stops what the comment has running: its transcriber, the microphone, its timers. */
  private stop(comment: Comment) {
    comment.listener?.cancel()
    comment.listener = null
    this.closeMicrophone(comment)
    this.cancelTimers(comment)
    comment.wait?.()
    comment.wait = undefined
  }

  private cancelTimers(comment: Comment) {
    comment.quiet?.()
    comment.longest?.()
    comment.quiet = undefined
    comment.longest = undefined
  }

  private closeMicrophone(comment: Comment) {
    comment.level = 0
    if (!comment.capturing) return
    comment.capturing = false
    this.host.capture({ hold: comment.hold, listen: false })
  }
}

/** 16-bit samples of `pcm`, little-endian like this computer, a trailing odd byte left out */
function samples(pcm: Uint8Array) {
  const length = pcm.byteLength >> 1
  if (pcm.byteOffset % 2 === 0) return new Int16Array(pcm.buffer, pcm.byteOffset, length)
  return new Int16Array(pcm.slice(0, length * 2).buffer)
}
