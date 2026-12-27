import { app, Notification } from 'electron'
import type { GuiSound } from '../shared/sounds'
import { execFile, readLimit } from './process'

/**
 * What a waiting card asks: the agent's own question, or anything else that needs the user's
 * OK (a permission, Claude's plan).
 */
export type WaitKind = 'question' | 'approval'

/** How a finished thread came to rest when it may notify. */
export type DoneKind = 'done' | 'error'

/** What the system notification says. Only Gui's own words: nothing the agent or page wrote. */
export interface NoticeText {
  title: string
  body: string
}

/** A notification on screen, as `WaitingNotice` holds it. */
export interface ShownNotice {
  close(): void
}

/** Where notifications go: the system's, or the e2e record (`electronNotices`). */
export interface NoticeSink {
  supported(): boolean
  /**
   * `onClick` and `onGone` (closed by the user or the system) are the notice's own events.
   * Either may come before `show` returns: Electron on Linux reports a notice it could not show
   * (no notification daemon) from inside `show`.
   */
  show(text: NoticeText, onClick: () => void, onGone: () => void): ShownNotice
}

export function noticeText(agent: string, project: string, kind: WaitKind): NoticeText {
  return {
    title: kind === 'question' ? `${agent} has a question` : `${agent} is waiting for your OK`,
    body: project,
  }
}

export function doneNoticeText(agent: string, project: string, status: DoneKind): NoticeText {
  return {
    title: status === 'error' ? `${agent} stopped with an error` : `${agent} finished`,
    body: project,
  }
}

/**
 * Whether a card that just came up notifies: it really waits on the user (Gui didn't answer it
 * itself), it starts a wait (the first card since the user last had none to answer), nobody is
 * looking at its chat, the setting is on, and the system shows notifications at all.
 */
export function shouldNotify(card: {
  waiting: boolean
  newWait: boolean
  looking: boolean
  enabled: boolean
  supported: boolean
}): boolean {
  return card.waiting && card.newWait && !card.looking && card.enabled && card.supported
}

/**
 * Whether a finished thread notifies: it finished or stopped with an error (not cancelled by the
 * user), nobody is looking at its chat, the setting is on, and the system shows notifications.
 */
export function shouldNotifyDone(turn: {
  status: DoneKind | 'cancelled'
  looking: boolean
  enabled: boolean
  supported: boolean
}): turn is {
  status: DoneKind
  looking: false
  enabled: true
  supported: true
} {
  return (
    (turn.status === 'done' || turn.status === 'error') &&
    !turn.looking &&
    turn.enabled &&
    turn.supported
  )
}

export interface WaitingCard {
  /** A card is waiting on the user now (ChatController.awaitingPermission) */
  waiting: boolean
  /** The user is looking at the chat (ChatPanel.looking) */
  looking: boolean
  kind: WaitKind
  agent: string
  project: string
}

export interface FinishedTurn {
  status: DoneKind | 'cancelled'
  looking: boolean
  agent: string
  project: string
}

/**
 * One chat's waits and finished-thread notices (plus cute chimes).
 * It lives as long as one opening of a project: once `signal` aborts (the project closed or
 * reopened), it shows nothing more, closes what it showed, and ignores clicks on it. Active
 * notifications are held while shown so they aren't collected with their click handlers.
 */
export class WaitingNotice {
  private inWait = false
  private shown: HeldNotice | null = null
  private doneShown: HeldNotice | null = null

  constructor(
    private readonly options: {
      enabled: () => boolean
      doneEnabled?: () => boolean
      soundsEnabled?: () => boolean
      playSound?: (sound: GuiSound) => void
      /** Aborts when the opening ends (ProjectResources.signal) */
      signal: AbortSignal
      /** The notification was clicked while still active */
      onClick: () => void
      /** Optional separate click handler for finished-thread notifications (defaults to `onClick`) */
      onDoneClick?: () => void
      sink?: NoticeSink
    },
  ) {
    options.signal.addEventListener('abort', () => this.dispose(), { once: true })
  }

  private get sink() {
    return this.options.sink ?? electronNotices
  }

  /** A card came up (ChatController's `attention`). */
  cardWaiting(card: WaitingCard) {
    if (this.options.signal.aborted) return
    const newWait = !this.inWait
    if (card.waiting) this.inWait = true
    if (card.waiting && newWait && this.options.soundsEnabled?.()) {
      this.options.playSound?.('waiting')
    }
    const notify = shouldNotify({
      waiting: card.waiting,
      newWait,
      looking: card.looking,
      enabled: this.options.enabled(),
      supported: this.sink.supported(),
    })
    if (!notify) return
    const held = new HeldNotice()
    this.shown = held
    held.hold(
      this.sink.show(
        noticeText(card.agent, card.project, card.kind),
        () => {
          if (this.shown !== held || this.options.signal.aborted) return
          this.release()
          this.options.onClick()
        },
        () => {
          if (this.shown === held) this.shown = null
        },
      ),
    )
  }

  /** The thread came to rest with no further queued turn running (`ChatController`'s `threadIdle`). */
  turnFinished(turn: FinishedTurn) {
    if (this.options.signal.aborted) return
    if (turn.status === 'cancelled') return
    if (this.options.soundsEnabled?.()) {
      this.options.playSound?.(turn.status === 'error' ? 'error' : 'done')
    }
    const notify = shouldNotifyDone({
      status: turn.status,
      looking: turn.looking,
      enabled: this.options.doneEnabled?.() ?? false,
      supported: this.sink.supported(),
    })
    if (!notify) return
    // Replace any older unclicked finished banner for this same tab.
    this.clearDone()
    const held = new HeldNotice()
    this.doneShown = held
    held.hold(
      this.sink.show(
        doneNoticeText(turn.agent, turn.project, turn.status),
        () => {
          if (this.doneShown !== held || this.options.signal.aborted) return
          this.releaseDone()
          ;(this.options.onDoneClick ?? this.options.onClick)()
        },
        () => {
          if (this.doneShown === held) this.doneShown = null
        },
      ),
    )
  }

  /** The user is back on this chat or started a new turn: dismiss any stale finished banner. */
  seen() {
    this.clearDone()
  }

  /** The chat changed: once nothing waits, the wait is over and its notification goes. */
  settle(waiting: boolean) {
    if (!waiting) this.endWait()
  }

  private endWait() {
    this.inWait = false
    this.release()?.close()
  }

  private clearDone() {
    this.releaseDone()?.close()
  }

  private dispose() {
    this.endWait()
    this.clearDone()
  }

  private release() {
    const shown = this.shown
    this.shown = null
    return shown
  }

  private releaseDone() {
    const shown = this.doneShown
    this.doneShown = null
    return shown
  }
}

/**
 * A notice as `WaitingNotice` holds it, made before the sink shows it: the notice's own events
 * may come from inside `show` (see `NoticeSink`), before there is anything else to compare
 * them with. Closed before the sink's notice comes, it closes that notice as it comes.
 */
class HeldNotice implements ShownNotice {
  private notice: ShownNotice | null = null
  private closed = false

  hold(notice: ShownNotice) {
    if (this.closed) notice.close()
    else this.notice = notice
  }

  close() {
    this.closed = true
    this.notice?.close()
  }
}

/** A record of what would have shown, for the e2e tests to read from main (`guiE2eNotices`). */
interface RecordedNotice extends NoticeText {
  closed: boolean
  click: () => void
}

/** A record of chimes Gui would have played, for e2e tests (`guiE2eSounds`). */
export interface RecordedSound {
  sound: GuiSound
  at: number
}

/**
 * Under the e2e tests (an unpackaged build with GUI_E2E_BACKGROUND=1) nothing real shows or
 * plays: notifications and sounds are recorded on `globalThis` instead.
 */
const recording = !app.isPackaged && process.env.GUI_E2E_BACKGROUND === '1'

/** Records a sound under e2e tests; returns true if recorded (so real playback should be skipped). */
export function recordTestSound(sound: GuiSound): boolean {
  if (!recording) return false
  const store = globalThis as { guiE2eSounds?: RecordedSound[] }
  store.guiE2eSounds ??= []
  store.guiE2eSounds.push({ sound, at: Date.now() })
  return true
}

const recordedNotices: NoticeSink = {
  supported: () => true,
  show(text, onClick) {
    const store = globalThis as { guiE2eNotices?: RecordedNotice[] }
    const record: RecordedNotice = { ...text, closed: false, click: onClick }
    store.guiE2eNotices ??= []
    store.guiE2eNotices.push(record)
    return {
      close: () => {
        record.closed = true
      },
    }
  },
}

/** The system's notifications, or nothing where it has none. */
const systemNotices: NoticeSink = {
  supported: () => Notification.isSupported(),
  show(text, onClick, onGone) {
    // Silent so OS notification dings never clash with Gui's own chimes (or break mute).
    const notification = new Notification({ title: text.title, body: text.body, silent: true })
    let gone = false
    const forget = () => {
      if (gone) return
      gone = true
      onGone()
    }
    notification.on('click', onClick)
    // On Windows a banner that times out says 'close' but stays in the notification center,
    // where the taskbar icon counts it and a click on it still comes here. It stays held, so
    // the user coming back to its chat (`seen`, the wait ending) takes it out of there too.
    if (process.platform !== 'win32') notification.on('close', forget)
    notification.on('failed', (_event, error) => {
      console.error('[gui] a notification could not show', error)
      forget()
    })
    notification.show()
    return {
      close: () => {
        forget()
        notification.close()
      },
    }
  },
}

/**
 * `sink`, shown to only once `answers` says that somebody is there to show it. Closed before
 * that, the notice never shows.
 */
export function askedFirst(sink: NoticeSink, answers: () => Promise<boolean>): NoticeSink {
  return {
    supported: () => sink.supported(),
    show(text, onClick, onGone) {
      const held = new HeldNotice()
      let closed = false
      void answers().then((there) => {
        if (closed) return
        if (there) held.hold(sink.show(text, onClick, onGone))
        else onGone()
      })
      return {
        close: () => {
          closed = true
          held.close()
        },
      }
    },
  }
}

/**
 * Linux: whether the desktop's notification service answers. Electron asks it on Gui's main
 * thread, and one that hangs froze all of Gui for two minutes, so another program asks first
 * and only its silence counts: refused, or without that program, Electron asks as ever.
 */
export function desktopAnswers(run: typeof execFile = execFile) {
  const name = 'org.freedesktop.Notifications'
  const service = ['--dest', name, '--object-path', '/org/freedesktop/Notifications']
  const method = ['--method', `${name}.GetServerInformation`]
  return new Promise<boolean>((resolve) => {
    // Its own limit is the longer one, so silence always ends the same way: killed.
    run(
      'gdbus',
      ['call', '--session', '--timeout', '60', ...service, ...method],
      readLimit(25_000),
      (error) => resolve(!error?.killed),
    )
  })
}

export const noticesOn = (platform: NodeJS.Platform) =>
  platform === 'linux' ? askedFirst(systemNotices, desktopAnswers) : systemNotices

export const electronNotices: NoticeSink = recording ? recordedNotices : noticesOn(process.platform)
