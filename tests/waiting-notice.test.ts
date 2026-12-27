import { expect, test } from 'bun:test'
import type { execFile } from '../src/main/process'
import {
  askedFirst,
  desktopAnswers,
  doneNoticeText,
  type FinishedTurn,
  type NoticeSink,
  type NoticeText,
  noticesOn,
  noticeText,
  shouldNotify,
  shouldNotifyDone,
  type WaitingCard,
  WaitingNotice,
} from '../src/main/waiting-notice'
import type { GuiSound } from '../src/shared/sounds'

const CARD: WaitingCard = {
  waiting: true,
  looking: false,
  kind: 'approval',
  agent: 'Claude',
  project: 'my-app',
}

function setup({
  enabled = true,
  doneEnabled = true,
  soundsEnabled = false,
  supported = true,
} = {}) {
  const shown: { text: NoticeText; closed: boolean; click: () => void; gone: () => void }[] = []
  const sounds: GuiSound[] = []
  const sink: NoticeSink = {
    supported: () => supported,
    show(text, click, gone) {
      const entry = { text, closed: false, click, gone }
      shown.push(entry)
      return { close: () => (entry.closed = true) }
    },
  }
  const state = { enabled, doneEnabled, soundsEnabled, clicks: 0 }
  const closing = new AbortController()
  const notice = new WaitingNotice({
    enabled: () => state.enabled,
    doneEnabled: () => state.doneEnabled,
    soundsEnabled: () => state.soundsEnabled,
    playSound: (sound) => sounds.push(sound),
    signal: closing.signal,
    onClick: () => state.clicks++,
    sink,
  })
  return { notice, shown, sounds, state, closing }
}

test('the rule: a card really waiting, starting a wait, nobody looking, on, supported', () => {
  const yes = { waiting: true, newWait: true, looking: false, enabled: true, supported: true }
  expect(shouldNotify(yes)).toBe(true)
  // Gui answered it itself (Auto, or an ordinary edit in Ask).
  expect(shouldNotify({ ...yes, waiting: false })).toBe(false)
  // Another card in the same wait.
  expect(shouldNotify({ ...yes, newWait: false })).toBe(false)
  expect(shouldNotify({ ...yes, looking: true })).toBe(false)
  expect(shouldNotify({ ...yes, enabled: false })).toBe(false)
  expect(shouldNotify({ ...yes, supported: false })).toBe(false)
})

test('the wording is Gui’s own: the agent’s name and the project’s folder', () => {
  expect(noticeText('Claude', 'my-app', 'approval')).toEqual({
    title: 'Claude is waiting for your OK',
    body: 'my-app',
  })
  expect(noticeText('Codex', 'site', 'question')).toEqual({
    title: 'Codex has a question',
    body: 'site',
  })
})

test('one notification per wait, closed when the wait ends; the next wait notifies again', () => {
  const { notice, shown } = setup()
  notice.cardWaiting(CARD)
  notice.cardWaiting({ ...CARD, kind: 'question' })
  expect(shown.map((s) => s.text.title)).toEqual(['Claude is waiting for your OK'])
  // One card answered, another still waits: the same wait.
  notice.settle(true)
  expect(shown[0]?.closed).toBe(false)
  notice.settle(false)
  expect(shown[0]?.closed).toBe(true)
  notice.cardWaiting({ ...CARD, kind: 'question' })
  expect(shown.map((s) => s.text.title)).toEqual([
    'Claude is waiting for your OK',
    'Claude has a question',
  ])
})

test('a card the user is looking at starts a wait without notifying', () => {
  const { notice, shown } = setup()
  notice.cardWaiting({ ...CARD, looking: true })
  // They looked away before answering: still the same wait.
  notice.cardWaiting(CARD)
  expect(shown).toEqual([])
  notice.settle(false)
  notice.cardWaiting(CARD)
  expect(shown).toHaveLength(1)
})

test('nothing when Gui answered it, the setting is off, or the system has no notifications', () => {
  const answered = setup()
  answered.notice.cardWaiting({ ...CARD, waiting: false })
  expect(answered.shown).toEqual([])
  // A request Gui answered doesn't start a wait: the next real card notifies.
  answered.notice.cardWaiting(CARD)
  expect(answered.shown).toHaveLength(1)

  const off = setup({ enabled: false })
  off.notice.cardWaiting(CARD)
  expect(off.shown).toEqual([])
  off.state.enabled = true
  // Switched on during the wait: that wait already started.
  off.notice.cardWaiting(CARD)
  expect(off.shown).toEqual([])

  const unsupported = setup({ supported: false })
  unsupported.notice.cardWaiting(CARD)
  expect(unsupported.shown).toEqual([])
})

test('a click acts once while the wait is on; after the project closes it does nothing', () => {
  const { notice, shown, state, closing } = setup()
  notice.cardWaiting(CARD)
  shown[0]?.click()
  shown[0]?.click()
  expect(state.clicks).toBe(1)

  notice.settle(false)
  notice.cardWaiting(CARD)
  closing.abort()
  expect(shown[1]?.closed).toBe(true)
  shown[1]?.click()
  expect(state.clicks).toBe(1)
  // Closed or reopened: nothing more shows.
  notice.cardWaiting(CARD)
  expect(shown).toHaveLength(2)
})

test('a notification the user dismissed is let go, and not closed again', () => {
  const { notice, shown } = setup()
  notice.cardWaiting(CARD)
  shown[0]?.gone()
  notice.settle(false)
  expect(shown[0]?.closed).toBe(false)
})

const DONE_TURN: FinishedTurn = {
  status: 'done',
  looking: false,
  agent: 'Claude',
  project: 'my-app',
}

test('finished-thread wording and rules cover done and error, never cancelled or looking', () => {
  expect(doneNoticeText('Claude', 'my-app', 'done')).toEqual({
    title: 'Claude finished',
    body: 'my-app',
  })
  expect(doneNoticeText('Codex', 'site', 'error')).toEqual({
    title: 'Codex stopped with an error',
    body: 'site',
  })
  const yes = { status: 'done' as const, looking: false, enabled: true, supported: true }
  expect(shouldNotifyDone(yes)).toBe(true)
  expect(shouldNotifyDone({ ...yes, status: 'error' })).toBe(true)
  expect(shouldNotifyDone({ ...yes, status: 'cancelled' })).toBe(false)
  expect(shouldNotifyDone({ ...yes, looking: true })).toBe(false)
  expect(shouldNotifyDone({ ...yes, enabled: false })).toBe(false)
  expect(shouldNotifyDone({ ...yes, supported: false })).toBe(false)
})

test('finished threads notify when away, replace stale banners, clear on seen/close, and chime', () => {
  const { notice, shown, sounds, state, closing } = setup({ soundsEnabled: true })

  // Away from chat: notifies and plays done chime.
  notice.turnFinished(DONE_TURN)
  expect(shown.map((s) => s.text)).toEqual([{ title: 'Claude finished', body: 'my-app' }])
  expect(sounds).toEqual(['done'])

  // A second finished turn replaces the previous unclicked banner.
  notice.turnFinished({ ...DONE_TURN, status: 'error' })
  expect(shown[0]?.closed).toBe(true)
  expect(shown[1]?.text).toEqual({ title: 'Claude stopped with an error', body: 'my-app' })
  expect(sounds).toEqual(['done', 'error'])

  // Clicking brings the user to the chat once; returning via seen() closes any open banner.
  shown[1]?.click()
  shown[1]?.click()
  expect(state.clicks).toBe(1)

  // Looking at chat: still plays the cute chime, without showing an OS banner.
  notice.turnFinished({ ...DONE_TURN, looking: true })
  expect(shown).toHaveLength(2)
  expect(sounds).toEqual(['done', 'error', 'done'])

  // Cancelled by the user: neither banner nor sound.
  notice.turnFinished({ ...DONE_TURN, status: 'cancelled' })
  expect(shown).toHaveLength(2)
  expect(sounds).toEqual(['done', 'error', 'done'])

  // seen() dismisses an active banner; abort closes it and blocks future notices/sounds.
  notice.turnFinished(DONE_TURN)
  expect(shown[2]?.closed).toBe(false)
  notice.seen()
  expect(shown[2]?.closed).toBe(true)

  notice.turnFinished(DONE_TURN)
  closing.abort()
  expect(shown[3]?.closed).toBe(true)
  notice.turnFinished(DONE_TURN)
  expect(shown).toHaveLength(4)
  expect(sounds).toEqual(['done', 'error', 'done', 'done', 'done'])
})

/**
 * A sink that runs `during` inside `show`, before it returns. Electron on Linux emits 'failed'
 * there when no notification daemon answers, so the notice is gone before `show` returns.
 */
function setupDuringShow(
  during: (events: { click(): void; gone(): void }, closing: AbortController) => void,
) {
  const closed: string[] = []
  const state = { clicks: 0 }
  const closing = new AbortController()
  const sink: NoticeSink = {
    supported: () => true,
    show(text, click, gone) {
      during({ click, gone }, closing)
      return { close: () => closed.push(text.title) }
    },
  }
  const notice = new WaitingNotice({
    enabled: () => true,
    doneEnabled: () => true,
    signal: closing.signal,
    onClick: () => state.clicks++,
    sink,
  })
  return { notice, closed, state }
}

test('a notice the system drops while showing it is let go, for a wait and a finished thread', () => {
  const { notice, closed } = setupDuringShow(({ gone }) => gone())
  expect(() => notice.cardWaiting(CARD)).not.toThrow()
  notice.settle(false)
  expect(() => notice.turnFinished(DONE_TURN)).not.toThrow()
  // The next finished thread has nothing to replace: the last one is already gone.
  expect(() => notice.turnFinished({ ...DONE_TURN, status: 'error' })).not.toThrow()
  notice.seen()
  expect(closed).toEqual([])
})

test('a click reported while showing acts once, like any click', () => {
  const { notice, closed, state } = setupDuringShow(({ click }) => click())
  expect(() => notice.cardWaiting(CARD)).not.toThrow()
  expect(state.clicks).toBe(1)
  notice.settle(false)
  expect(() => notice.turnFinished(DONE_TURN)).not.toThrow()
  expect(state.clicks).toBe(2)
  notice.seen()
  expect(closed).toEqual([])
})

test('a notice whose project closes while it shows is closed as soon as it has shown', () => {
  const wait = setupDuringShow((_events, closing) => closing.abort())
  wait.notice.cardWaiting(CARD)
  expect(wait.closed).toEqual(['Claude is waiting for your OK'])

  const done = setupDuringShow((_events, closing) => closing.abort())
  done.notice.turnFinished(DONE_TURN)
  expect(done.closed).toEqual(['Claude finished'])
})

test('waiting cards chime once per wait when sounds are on, never on auto-approved or muted', () => {
  const { notice, sounds, state } = setup({ soundsEnabled: true })
  notice.cardWaiting({ ...CARD, waiting: false })
  expect(sounds).toEqual([])
  notice.cardWaiting(CARD)
  notice.cardWaiting({ ...CARD, kind: 'question' })
  expect(sounds).toEqual(['waiting'])
  notice.settle(false)
  state.soundsEnabled = false
  notice.cardWaiting(CARD)
  expect(sounds).toEqual(['waiting'])
})

/** A sink that asks first, with the answer in the test's hands. */
function setupAsked() {
  const log: string[] = []
  const events: { click(): void; gone(): void }[] = []
  const answers: ((there: boolean) => void)[] = []
  const sink = askedFirst(
    {
      supported: () => true,
      show(text, click, gone) {
        log.push(`show ${text.title}`)
        events.push({ click, gone })
        return { close: () => log.push(`close ${text.title}`) }
      },
    },
    () => new Promise((resolve) => answers.push(resolve)),
  )
  const show = () =>
    sink.show(
      { title: 'A', body: '' },
      () => log.push('click'),
      () => log.push('gone'),
    )
  const answer = async (there: boolean) => {
    answers.shift()?.(there)
    await Promise.resolve()
  }
  return { log, events, show, answer }
}

test('a notice waits for the desktop to answer, then shows with its events and closes', async () => {
  const { log, events, show, answer } = setupAsked()
  const notice = show()
  expect(log).toEqual([])
  await answer(true)
  expect(log).toEqual(['show A'])
  events[0]?.click()
  events[0]?.gone()
  notice.close()
  expect(log).toEqual(['show A', 'click', 'gone', 'close A'])
})

test('a desktop that never answers is never asked by Gui itself, and the notice is let go', async () => {
  const { log, show, answer } = setupAsked()
  show()
  await answer(false)
  expect(log).toEqual(['gone'])
})

test('a notice closed before the desktop answered doesn’t show', async () => {
  for (const there of [true, false]) {
    const { log, show, answer } = setupAsked()
    show().close()
    await answer(there)
    expect(log).toEqual([])
  }
})

test('only silence keeps a notice back: refused, or with no program to ask, Electron still tries', async () => {
  const asked: unknown[][] = []
  const ending = (error: object | null) =>
    ((...args: unknown[]) => {
      asked.push(args)
      ;(args[3] as (error: object | null) => void)(error)
    }) as unknown as typeof execFile
  expect(await desktopAnswers(ending(null))).toBe(true)
  expect(await desktopAnswers(ending({ code: 'ENOENT' }))).toBe(true)
  expect(await desktopAnswers(ending({ code: 1, killed: false }))).toBe(true)
  expect(await desktopAnswers(ending({ killed: true, signal: 'SIGKILL' }))).toBe(false)
  // gdbus's own limit, in seconds, is past the one it's killed at.
  const [, args, limit] = asked[0] as [string, string[], { timeout: number; killSignal: string }]
  expect(limit.killSignal).toBe('SIGKILL')
  expect(Number(args[args.indexOf('--timeout') + 1]) * 1000).toBeGreaterThan(limit.timeout)
})

test('only Linux asks first', () => {
  expect(noticesOn('win32')).toBe(noticesOn('darwin'))
  expect(noticesOn('linux')).not.toBe(noticesOn('darwin'))
})
