import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Locator, Page } from '@playwright/test'
import { PANEL_SHADOW_MARGIN } from '../src/shared/layout'
import { untilSeen } from './helpers/answer'
import { electronExecutable, sleep, waitFor } from './helpers/env'
import { type GuiSession, standInsFile } from './helpers/session'
import { expect, test } from './helpers/test'

// The chat moves between states with view transitions (src/renderer/src/chat/transitions.ts):
// a sent message rises from the composer into the transcript or the queue, a queued message
// moves into the transcript when its turn starts, an answered permission card collapses into
// its line. New rows fade up once, while the user watches, and what was there already glides out
// of their way (src/renderer/src/chat/end-glide.ts). A stand-in ACP agent (a small Node script,
// in Muse Code's place) makes the turns; no agent login or usage is needed.

/**
 * Speaks ACP on stdio, with a model setting. A prompt with WORK keeps working until Stop;
 * HOLD works until the test lets it go (`letGo`); BRIEF works for a moment and ends; ASK asks to
 * run a command and, answered, ends once let go; LONG answers in more lines than the chat shows;
 * anything else takes a step and answers.
 */
const AGENT_SCRIPT = String.raw`
const { existsSync } = require('node:fs')
const { join } = require('node:path')
const write = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
const notify = (sessionId, update) => write({ method: 'session/update', params: { sessionId, update } })
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const letGo = async () => {
  while (!existsSync(join(__dirname, 'let-go'))) await sleep(20)
}
const pending = new Map()
let lastId = 1000
let stop = null
const ask = (method, params) =>
  new Promise((resolve) => {
    const id = ++lastId
    pending.set(id, resolve)
    write({ id, method, params })
  })

const prompt = async ({ sessionId, prompt }) => {
  const text = prompt.filter((block) => block.type === 'text').map((block) => block.text).join('\n')
  const tool = (toolCallId, title, kind) =>
    notify(sessionId, { sessionUpdate: 'tool_call', toolCallId, title, kind, status: 'in_progress' })
  const done = (toolCallId) =>
    notify(sessionId, { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed' })
  const say = (words) =>
    notify(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: words } })
  if (text.includes('WORK')) {
    tool('work-' + Date.now(), 'npm run build', 'execute')
    await new Promise((resolve) => { stop = resolve })
    return { stopReason: 'cancelled' }
  }
  if (text.includes('HOLD')) {
    await letGo()
    say('Done.')
    return { stopReason: 'end_turn' }
  }
  if (text.includes('BRIEF')) {
    await sleep(1500)
    say('Done.')
    return { stopReason: 'end_turn' }
  }
  if (text.includes('LONG')) {
    say(Array.from({ length: 40 }, (_, i) => 'Line ' + (i + 1) + '.').join('\n\n'))
    return { stopReason: 'end_turn' }
  }
  if (text.includes('ASK')) {
    const toolCall = { toolCallId: 'build-1', title: 'npm run build', kind: 'execute', status: 'pending' }
    notify(sessionId, { sessionUpdate: 'tool_call', ...toolCall })
    const options = [
      { optionId: 'no', name: 'Reject', kind: 'reject_once' },
      { optionId: 'once', name: 'Allow', kind: 'allow_once' },
    ]
    await ask('session/request_permission', { sessionId, toolCall, options })
    await letGo()
    done('build-1')
    say('Built.')
    return { stopReason: 'end_turn' }
  }
  await sleep(400)
  tool('read-' + Date.now(), 'Read src/App.tsx', 'read')
  await sleep(400)
  say('Looked.')
  return { stopReason: 'end_turn' }
}

const models = (currentValue) => [{ id: 'model', name: 'Model', type: 'select', category: 'model',
  currentValue, options: [{ value: 'swift', name: 'Swift' }, { value: 'sage', name: 'Sage' }] }]

const handle = (message) => {
  const { id, method, params } = message
  if (method === undefined) {
    pending.get(id)?.(message.result)
    pending.delete(id)
    return
  }
  if (method === 'session/cancel') {
    stop?.()
    stop = null
    for (const resolve of pending.values()) resolve({ outcome: { outcome: 'cancelled' } })
    pending.clear()
    return
  }
  if (id === undefined) return
  if (method === 'initialize') {
    return write({ id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })
  }
  if (method === 'session/new') {
    return write({ id, result: { sessionId: 'session-1', configOptions: models('swift') } })
  }
  if (method === 'session/set_config_option') {
    return write({ id, result: { configOptions: models(params.value) } })
  }
  if (method === 'session/prompt') {
    prompt(params).then((result) => write({ id, result }))
    return
  }
  write({ id, error: { code: -32601, message: 'Method not found' } })
}
let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  for (let end = buffer.indexOf('\n'); end !== -1; end = buffer.indexOf('\n')) {
    const line = buffer.slice(0, end).trim()
    buffer = buffer.slice(end + 1)
    if (line) handle(JSON.parse(line))
  }
})
`

/** Stands the script in for Muse Code and makes it the chat's agent, in Ask mode. */
async function useStandIn(session: GuiSession) {
  const script = join(session.fixture.base, 'motion-agent.cjs')
  writeFileSync(script, AGENT_SCRIPT)
  const standIn = {
    command: electronExecutable(),
    args: [script],
    env: { ELECTRON_RUN_AS_NODE: '1' },
  }
  writeFileSync(standInsFile(session.fixture), JSON.stringify({ muse: standIn }))
  await session.chrome.evaluate(() => window.gui.checkAgents())
  const ready = async () =>
    (await session.state()).agents.some((agent) => agent.id === 'muse' && agent.status === 'ready')
  await waitFor(ready, 'the stand-in to be checked')
  await waitFor(async () => (await session.state()).project !== null, 'the project to open')
  await session.chrome.evaluate(() => window.gui.setAgent('muse'))
  const selected = async () => (await session.chatSnapshot()).meta.agentId === 'muse'
  await waitFor(selected, 'the stand-in to be the chat agent')
  await session.chat.evaluate(() => window.gui.setAutoApprove(false))
  await waitFor(async () => !(await session.chatSnapshot()).meta.autoApprove, 'Ask mode')
}

/** Lets the stand-in end the turn it holds. */
const letGo = (session: GuiSession) => writeFileSync(join(session.fixture.base, 'let-go'), '')

/** A view transition the chat started: which elements were named before and after it. */
interface Recorded {
  before: string[]
  after: string[]
  /** Its update has applied (it runs a frame or so after the transition starts) */
  updated: boolean
  ran: boolean | null
  /** Nothing moves any more */
  over: boolean
}

interface RecorderStore {
  guiTransitions?: Recorded[]
}

/** Runs in the chat page: records every view transition and what moved in it. */
function recordTransitions() {
  const store = globalThis as unknown as RecorderStore
  const log: Recorded[] = []
  store.guiTransitions = log
  const describe = (el: HTMLElement) => {
    const role = ['composer', 'userMessage', 'queueItem', 'permission'].find(
      (key) => key in el.dataset,
    )
    return `${el.style.viewTransitionName}:${role ?? el.tagName.toLowerCase()}`
  }
  const named = () =>
    [...document.querySelectorAll<HTMLElement>('*')]
      .filter((el) => el.style.viewTransitionName)
      .map(describe)
  const start = document.startViewTransition.bind(document)
  document.startViewTransition = ((update: () => void) => {
    const entry: Recorded = { before: named(), after: [], updated: false, ran: null, over: false }
    log.push(entry)
    const transition = start(() => {
      update()
      entry.after = named()
      entry.updated = true
    })
    transition.ready.then(
      () => {
        entry.ran = true
      },
      () => {
        entry.ran = false
      },
    )
    const over = () => {
      entry.over = true
    }
    transition.finished.then(over, over)
    return transition
  }) as typeof document.startViewTransition
}

const transitions = (chat: Page) =>
  chat.evaluate(() => (globalThis as unknown as RecorderStore).guiTransitions ?? [])

/**
 * The `index`th transition once it has played its part: its update applied and it has started
 * (or been skipped). A transition is logged as it starts, a frame or two before either, and a
 * slow machine (CI's) shows that gap.
 */
function transitionAt(chat: Page, index: number, label: string) {
  return waitFor(async () => {
    const entry = (await transitions(chat))[index]
    return entry?.updated && entry.ran !== null ? entry : null
  }, label)
}

/**
 * Waits until the page draws steadily: ten frames in a row, none of them late. A machine busy
 * with something else (CI's, on its first launch) can stop drawing for the better part of a
 * second, and the chat then applies what comes without moving it (transitions.ts), as it should.
 */
function drawing(chat: Page) {
  return chat.evaluate(
    () =>
      new Promise<void>((resolve) => {
        let steady = 0
        let last = performance.now()
        const frame = () => {
          const now = performance.now()
          steady = now - last < 100 ? steady + 1 : 0
          last = now
          if (steady < 10) requestAnimationFrame(frame)
          else resolve()
        }
        requestAnimationFrame(frame)
      }),
  )
}

/**
 * Waits until the `count` transitions so far have played out. What changes while one still runs
 * simply applies, so the next thing that should move has to wait for this.
 */
async function transitionsOver(chat: Page, count: number) {
  await waitFor(async () => {
    const all = await transitions(chat)
    return all.length === count && all.every((entry) => entry.over)
  }, `${count} transitions to play out`)
  await drawing(chat)
}

/**
 * Presses `target` with the mouse, once nothing lies over it. When something does, a locator's
 * own click scrolls the conversation and tries again; a person's mouse doesn't.
 */
async function press(chat: Page, target: Locator) {
  const at = await waitFor(
    () =>
      target.evaluate((el) => {
        const box = el.getBoundingClientRect()
        const middle = { x: box.x + box.width / 2, y: box.y + box.height / 2 }
        return el.contains(document.elementFromPoint(middle.x, middle.y)) ? middle : null
      }),
    'nothing to lie over the button',
  )
  await chat.mouse.click(at.x, at.y)
}

/** Types `text` in the composer and presses Return, as the user sends. */
async function type(chat: Page, text: string) {
  const box = chat.getByRole('textbox', { name: /^Message / })
  await box.fill(text)
  await box.press('Enter')
}

test('a sent message rises from the composer, and a queued one moves into its turn', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.declineConsentDialogs()
  await useStandIn(session)
  const { chat } = session
  await session.waitForPreview()
  await chat.evaluate(recordTransitions)

  // Sent: the composer's text becomes the turn's message.
  await drawing(chat)
  await type(chat, 'HOLD Tighten the heading.')
  const sent = await transitionAt(chat, 0, 'the send transition')
  expect(sent.before).toEqual(['chat-message:composer'])
  expect(sent.after).toEqual(['chat-message:userMessage'])
  await expect(chat.getByRole('article').getByText('Tighten the heading.')).toBeVisible()
  await expect(chat.getByRole('textbox', { name: /^Message / })).toHaveText('')

  // Sent while it works: into the queue.
  await transitionsOver(chat, 1)
  await type(chat, 'Then the button.')
  const queued = chat.getByRole('list', { name: 'Queued messages' }).getByRole('listitem')
  await expect(queued).toHaveCount(1)
  const toQueue = await transitionAt(chat, 1, 'the queue transition')
  expect(toQueue.before).toEqual([expect.stringMatching(/^queue-.+:composer$/)])
  expect(toQueue.after).toEqual([expect.stringMatching(/^queue-.+:queueItem$/)])

  // The first turn ends and the queued message starts: it moves out of the queue into it.
  await transitionsOver(chat, 2)
  letGo(session)
  await session.waitForTurn(0, 30_000)
  await waitFor(async () => (await session.chatSnapshot()).turns.length === 2, 'the queued turn')
  const started = await transitionAt(chat, 2, 'the move into the transcript')
  expect(started.before).toEqual(['chat-message:queueItem'])
  expect(started.after).toEqual(['chat-message:userMessage'])
  await expect(queued).toHaveCount(0)
  // Each one ran, rather than being skipped.
  for (const entry of await transitions(chat)) expect(entry.ran).toBe(true)
  await session.waitForTurn(1, 30_000)
})

test('an answered permission card collapses into its line; new rows fade up once', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.declineConsentDialogs()
  await useStandIn(session)
  const { chat } = session
  await session.waitForPreview()

  // A step arriving live fades up; the message that rose doesn't fade as well.
  await type(chat, 'Look at the header.')
  const { turn } = await session.waitForTurn(0, 30_000)
  expect(turn.status).toBe('done')
  const fading = await chat.evaluate(() =>
    [...document.querySelectorAll('.animate-row-in')].map((el) => el.textContent ?? ''),
  )
  // The step (folded by now into its summary) and the answer; not the message, which rose.
  expect(fading.some((text) => /1 step/.test(text))).toBe(true)
  expect(fading.some((text) => text.includes('Looked.'))).toBe(true)
  expect(fading.some((text) => text.includes('Look at the header.'))).toBe(false)

  // Back from the bubble, the same rows are already there: nothing fades in again.
  await session.chrome.evaluate(() => window.gui.toggleSelect())
  await expect(chat.getByRole('button', { name: 'Show chat' })).toBeVisible()
  await chat.getByRole('button', { name: 'Show chat' }).click()
  await expect(chat.getByText('Look at the header.')).toBeVisible()
  expect(await chat.locator('.animate-row-in').count()).toBe(0)

  // Answered, the card's box moves into the line that records the answer. The panel has grown
  // out of the bubble first, and the message has risen: only then does the card move.
  await chat.waitForFunction(
    () => !document.querySelector<HTMLElement>('[data-chat-form]')?.style.transform,
  )
  await chat.evaluate(recordTransitions)
  await type(chat, 'ASK Build it.')
  const reject = chat.getByRole('button', { name: 'Don’t allow' })
  await expect(reject).toBeVisible()
  await transitionsOver(chat, 1)
  await untilSeen(reject)
  await press(chat, reject)
  await expect(chat.getByText('Not allowed')).toBeVisible()
  // Read once it has played its part (see transitionAt).
  const collapse = await waitFor(async () => {
    const found = (await transitions(chat)).find((t) =>
      t.before.includes('chat-permission-0:permission'),
    )
    return found?.updated && found.ran !== null ? found : null
  }, 'the card collapsing')
  expect(collapse.after).toEqual(['chat-permission-0:permission'])
  expect(collapse.ran).toBe(true)
  letGo(session)
  await session.waitForTurn(1, 30_000)
})

test('with reduced motion nothing moves: rows fade in place', async ({ launch }) => {
  const session = await launch({ fixture: 'vite', reducedMotion: 'reduce' })
  await session.declineConsentDialogs()
  await useStandIn(session)
  const { chat } = session
  await session.waitForPreview()
  await chat.evaluate(recordTransitions)
  await type(chat, 'Look at the footer.')
  await session.waitForTurn(0, 30_000)
  expect(await transitions(chat)).toEqual([])
  const animation = await chat.evaluate(() => {
    const row = document.querySelector('.animate-row-in')
    return row ? getComputedStyle(row).animationName : null
  })
  expect(animation).toBe('row-fade')
})

interface PlaceStore {
  guiPlaces?: number[]
  guiPlacesRecording?: boolean
}

/** Runs in the chat page: records where the answer's last line is drawn, every frame. */
function recordPlaces() {
  const store = globalThis as unknown as PlaceStore
  const line = [...document.querySelectorAll('article p')].find((p) => p.textContent === 'Line 40.')
  if (!line) throw new Error('The answer has no last line')
  const places: number[] = []
  store.guiPlaces = places
  store.guiPlacesRecording = true
  const record = () => {
    places.push(line.getBoundingClientRect().top)
    if (store.guiPlacesRecording) requestAnimationFrame(record)
  }
  record()
}

test('what was there glides up as a message is sent, and jumps with reduced motion', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.declineConsentDialogs()
  await useStandIn(session)
  const { chat } = session
  await session.waitForPreview()
  await type(chat, 'LONG Walk me through it.')
  await session.waitForTurn(0, 30_000)
  await expect(chat.getByText('Line 40.', { exact: true })).toBeInViewport()

  /** Each place the line was drawn at as `text` was sent, in order. */
  const send = async (text: string) => {
    // The end of the turn before has glided to rest too.
    await sleep(600)
    await chat.evaluate(recordPlaces)
    await type(chat, text)
    await sleep(900)
    const places = await chat.evaluate(() => {
      const store = globalThis as unknown as PlaceStore
      store.guiPlacesRecording = false
      return store.guiPlaces ?? []
    })
    return places.filter((top, i) => i === 0 || Math.abs(top - (places[i - 1] ?? 0)) > 0.5)
  }

  const glided = await send('BRIEF Go on.')
  const way = (glided[0] ?? 0) - (glided.at(-1) ?? 0)
  expect(way).toBeGreaterThan(40)
  expect(glided.length).toBeGreaterThan(3)
  for (let i = 1; i < glided.length; i++) {
    const step = (glided[i - 1] ?? 0) - (glided[i] ?? 0)
    // Only ever up, and never the whole way at once: a stalled frame, however long, takes a
    // little over half of it (lib/motion.ts counts it as 0.1 s).
    expect(step).toBeGreaterThan(0)
    expect(step).toBeLessThan(way * 0.7)
  }
  await session.waitForTurn(1, 30_000)

  await chat.emulateMedia({ reducedMotion: 'reduce' })
  expect(await send('BRIEF And on.')).toHaveLength(2)
  await session.waitForTurn(2, 30_000)
})

/** One property easing on the picker: what it eased from and to, as the page set it off. */
interface Eased {
  state: string
  property: string
  from: string
  to: string
  ms: number
  /** It got there, rather than being cut off */
  ended: boolean
}

interface EasedStore {
  guiEased?: Eased[]
}

/**
 * Runs in the chat page: records each transition the picker sets off, from the page's own
 * events. It closes in a tenth of a second, which a look from outside can miss altogether.
 */
function recordPicker() {
  const store = globalThis as unknown as EasedStore
  const log: Eased[] = []
  store.guiEased = log
  const picker = (event: Event) => {
    const el = event.target
    return el instanceof HTMLElement && el.role === 'dialog' ? el : null
  }
  document.addEventListener('transitionrun', (event) => {
    const el = picker(event)
    const running = el
      ?.getAnimations()
      .find(
        (each) => each instanceof CSSTransition && each.transitionProperty === event.propertyName,
      )
    if (!el || !(running?.effect instanceof KeyframeEffect)) return
    const frames = running.effect.getKeyframes()
    const value = (frame?: ComputedKeyframe) => String(frame?.[event.propertyName])
    log.push({
      state: el.dataset.state ?? '',
      property: event.propertyName,
      from: value(frames[0]),
      to: value(frames.at(-1)),
      ms: Number(running.effect.getTiming().duration),
      ended: false,
    })
  })
  document.addEventListener('transitionend', (event) => {
    const state = picker(event)?.dataset.state
    const entry = log.findLast((e) => e.state === state && e.property === event.propertyName)
    if (entry) entry.ended = true
  })
}

const eased = (chat: Page) =>
  chat.evaluate(() => (globalThis as unknown as EasedStore).guiEased ?? [])

test('the model picker opens out of its button and closes back into it; a press shows at once', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.declineConsentDialogs()
  await useStandIn(session)
  const { chat } = session
  await waitFor(async () => (await session.chatSnapshot()).meta.models, "the agent's models")
  const button = chat.getByRole('button', { name: 'Model: Swift' })
  // The message box gets its last line as the preview shows, and main then sizes the view to
  // it: until both have happened, the button moves away from under the pointer.
  await session.waitForPreview()
  await expect(chat.getByRole('button', { name: 'Design mode' })).toBeVisible()
  await chat.waitForFunction((margins) => {
    const panel = document.querySelector<HTMLElement>('[data-chat-panel]')
    return !!panel && Math.abs(innerHeight - panel.offsetHeight - margins) < 1
  }, PANEL_SHADOW_MARGIN * 2)

  // Held down, a button dims at once; let go, it eases back.
  const box = await button.boundingBox()
  if (!box) throw new Error('The model button has no layout box')
  const opacity = () => button.evaluate((el) => Number(getComputedStyle(el).opacity))
  await chat.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await chat.mouse.down()
  expect(await opacity()).toBeCloseTo(0.7, 2)
  await chat.mouse.move(box.x - 40, box.y - 40)
  await chat.mouse.up()
  await expect.poll(opacity).toBe(1)

  // Opens upward out of the button's middle, growing from 97% as it fades in.
  await chat.evaluate(recordPicker)
  await button.click()
  const picker = chat.getByRole('dialog', { name: 'Choose a model' })
  await expect(picker).toBeVisible()
  // Measured once it's at full size: the origin is in its own, unscaled box.
  const opened = await waitFor(async () => {
    const opening = (await eased(chat)).filter((e) => e.state === 'open')
    return opening.length > 0 && opening.every((e) => e.ended) ? opening : null
  }, 'the picker to have opened')
  expect(opened).toHaveLength(2)
  expect(opened).toContainEqual(
    expect.objectContaining({ property: 'opacity', from: '0', to: '1' }),
  )
  const grew = opened.find((e) => e.property === 'scale')
  expect(Number(grew?.from)).toBeCloseTo(0.97, 3)
  for (const { ms } of opened) expect(ms).toBeGreaterThan(100)
  expect(await picker.evaluate((el) => getComputedStyle(el).scale)).toMatch(/^(none|1)$/)
  const placed = await picker.evaluate((el) => {
    const trigger = document.querySelector('[aria-label^="Model:"]')?.getBoundingClientRect()
    const box = el.getBoundingClientRect()
    const middle = trigger ? trigger.left + trigger.width / 2 - box.left : -1
    return { origin: el.style.transformOrigin, middle }
  })
  expect(placed.origin).toMatch(/^\d+px 100%$/)
  expect(Math.abs(Number.parseFloat(placed.origin) - placed.middle)).toBeLessThan(1.5)

  await session.shot('model-picker')

  // Esc: it closes back the way it came, still there for a moment, then gone. The page takes it
  // away by the clock, whether or not it has drawn a frame of that, so the clock stands still
  // until it has closed.
  await chat.clock.install()
  await chat.clock.pauseAt(Date.now() + 1000)
  await chat.keyboard.press('Escape')
  await waitFor(async () => {
    const closing = (await eased(chat)).filter((e) => e.state === 'closed')
    return closing.length > 0 && closing.every((e) => e.ended)
  }, 'the picker to have closed')
  await expect(picker).toHaveAttribute('data-state', 'closed')
  await chat.clock.resume()
  await expect(picker).toHaveCount(0)
  await expect(button).toBeFocused()
  const closing = (await eased(chat)).filter((e) => e.state === 'closed')
  expect(closing).toHaveLength(2)
  expect(closing).toContainEqual(
    expect.objectContaining({ property: 'opacity', from: '1', to: '0' }),
  )
  expect(Number(closing.find((e) => e.property === 'scale')?.to)).toBeCloseTo(0.97, 3)
  // It's all shown in the time the page leaves for it.
  const exit = await chat.evaluate(() => {
    const token = getComputedStyle(document.documentElement).getPropertyValue('--motion-exit')
    return Number.parseFloat(token) * (token.trim().endsWith('ms') ? 1 : 1000)
  })
  for (const { ms } of closing) {
    expect(ms).toBeGreaterThan(50)
    expect(ms).toBeLessThanOrEqual(exit)
  }
})
