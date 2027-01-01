import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import { clickAnswer } from './helpers/answer'
import { electronExecutable, sleep, waitFor } from './helpers/env'
import { type GuiSession, standInsFile } from './helpers/session'
import { expect, test } from './helpers/test'

// Scrolling the chat while an agent works: what was there glides up as steps arrive
// (src/renderer/src/chat/end-glide.ts), and the glide ends the moment the user scrolls. A
// stand-in ACP agent (a small Node script, in Muse Code's place) makes the turns.

/**
 * Speaks ACP on stdio, with a model setting. LONG answers in more lines than the chat shows;
 * STEPS takes one step after another until Stop; ASK asks to run a command, and goes on talking
 * until it's answered, as one does whose subagent asked; anything else takes a step and answers.
 */
const AGENT_SCRIPT = String.raw`
const write = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
let stopped = false
let answered = null

const prompt = async ({ sessionId, prompt }) => {
  stopped = false
  const text = prompt.filter((block) => block.type === 'text').map((block) => block.text).join('\n')
  const notify = (update) => write({ method: 'session/update', params: { sessionId, update } })
  const step = (toolCallId, title) => {
    notify({ sessionUpdate: 'tool_call', toolCallId, title, kind: 'execute', status: 'in_progress' })
    notify({ sessionUpdate: 'tool_call_update', toolCallId, status: 'completed' })
  }
  const say = (words) =>
    notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: words } })
  if (text.includes('LONG')) {
    say(Array.from({ length: 40 }, (_, i) => 'Line ' + (i + 1) + '.').join('\n\n'))
    return { stopReason: 'end_turn' }
  }
  if (text.includes('STEPS')) {
    for (let i = 1; !stopped; i++) {
      step('step-' + i, 'npm run step-' + i)
      say('Step ' + i + ' is done.')
      await sleep(300)
    }
    return { stopReason: 'cancelled' }
  }
  if (text.includes('ASK')) {
    let waits = true
    answered = () => { waits = false }
    write({ id: 'ask', method: 'session/request_permission', params: { sessionId,
      toolCall: { toolCallId: 'build', title: 'npm run build', kind: 'execute', status: 'pending' },
      options: [{ optionId: 'once', name: 'Allow', kind: 'allow_once' }, { optionId: 'no', name: 'Reject', kind: 'reject_once' }] } })
    for (let i = 1; waits; i++) {
      say('More ' + i + '.\n\n')
      await sleep(50)
    }
    say('That was all.')
    return { stopReason: 'end_turn' }
  }
  await sleep(400)
  step('look', 'npm run look')
  await sleep(400)
  say('Looked.')
  return { stopReason: 'end_turn' }
}

const models = [{ id: 'model', name: 'Model', type: 'select', category: 'model',
  currentValue: 'swift', options: [{ value: 'swift', name: 'Swift' }, { value: 'sage', name: 'Sage' }] }]

const handle = ({ id, method, params }) => {
  if (method === 'session/cancel') stopped = true
  if (method === undefined && id === 'ask') answered()
  if (method === undefined || id === undefined) return
  if (method === 'initialize') {
    return write({ id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })
  }
  if (method === 'session/new') {
    return write({ id, result: { sessionId: 'session-1', configOptions: models } })
  }
  if (method === 'session/set_config_option') return write({ id, result: { configOptions: models } })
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

/** Stands the script in for Muse Code and makes it the chat's agent. */
async function useStandIn(session: GuiSession) {
  const script = join(session.fixture.base, 'scroll-agent.cjs')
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
}

/** Types `text` in the composer and presses Return, as the user sends. */
async function type(chat: Page, text: string) {
  const box = chat.getByRole('textbox', { name: /^Message / })
  await box.fill(text)
  await box.press('Enter')
}

test('scrolling up while steps arrive goes as far as the wheel does, and stays there', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.declineConsentDialogs()
  await useStandIn(session)
  const { chat } = session
  await session.waitForPreview()
  await type(chat, 'LONG Walk me through it.')
  await session.waitForTurn(0, 30_000)
  await type(chat, 'STEPS Go on.')
  await expect(chat.getByText('Step 4 is done.')).toBeVisible()

  const transcript = chat.locator('[data-transcript]')
  const top = () => transcript.evaluate((el) => el.scrollTop)
  const box = await transcript.boundingBox()
  if (!box) throw new Error('The transcript has no layout box')
  await chat.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  const from = await top()
  for (let i = 0; i < 40; i++) await chat.mouse.wheel(0, -12)
  // Each step that arrives glides, or did until the user scrolled.
  await sleep(900)
  const to = await top()
  expect(from - to).toBeGreaterThan(400)
  await sleep(900)
  expect(Math.abs((await top()) - to)).toBeLessThan(2)
  await chat.getByRole('button', { name: 'Stop', exact: true }).click()
  await session.waitForTurn(1, 30_000)
})

test('Allow stays in sight while the agent goes on below it, until it’s answered or scrolled past', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.declineConsentDialogs()
  await useStandIn(session)
  const { chat } = session
  await session.waitForPreview()
  await chat.evaluate(() => window.gui.setAutoApprove(false))
  await waitFor(async () => !(await session.chatSnapshot()).meta.autoApprove, 'Ask mode')
  await type(chat, 'LONG Walk me through it.')
  await session.waitForTurn(0, 30_000)

  const transcript = chat.locator('[data-transcript]')
  const toEnd = () => transcript.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)
  const allow = chat.getByRole('button', { name: 'Allow', exact: true })
  const inSight = () =>
    allow.evaluate((button) => {
      const box = button.getBoundingClientRect()
      const view = button.closest('[data-transcript]')?.getBoundingClientRect()
      return !!view && box.top >= view.top && box.bottom <= view.bottom
    })

  await type(chat, 'ASK Build it.')
  await expect(allow).toBeVisible()
  // More than the chat shows at once.
  await expect(chat.getByText('More 40.')).toBeAttached()
  expect(await inSight()).toBe(true)
  expect(await toEnd()).toBeGreaterThan(200)
  // Answered, it follows the end again.
  await clickAnswer(allow)
  await session.waitForTurn(1, 30_000)
  await expect.poll(toEnd).toBeLessThan(2)

  await type(chat, 'ASK Build it again.')
  await expect(allow).toBeVisible()
  await expect(chat.getByRole('article').last().getByText('More 40.')).toBeAttached()
  expect(await inSight()).toBe(true)
  // They've seen it, and want to read on: it follows what is said, as if no card waited.
  const box = await transcript.boundingBox()
  if (!box) throw new Error('The transcript has no layout box')
  await chat.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await chat.mouse.wheel(0, 50_000)
  await expect.poll(toEnd).toBeLessThan(48)
  await sleep(600)
  expect(await toEnd()).toBeLessThan(48)
  expect(await inSight()).toBe(false)
  await chat.getByRole('button', { name: 'Stop', exact: true }).click()
  await session.waitForTurn(2, 30_000)
})

/** One frame of the chat as steps glide in. */
interface GlideFrame {
  top: number
  /** The transcript was measured to render its rows again */
  measured: boolean
  mask: string
  /** How far the strip its last lines fade under reaches, of its whole height */
  veil: number
}

/** Runs in the chat page: what each frame of the next second did. */
async function recordGlide(): Promise<GlideFrame[]> {
  const el = document.querySelector<HTMLElement>('[data-transcript]')
  const veil = el?.nextElementSibling
  if (!el || !veil) throw new Error('There is no transcript')
  const width = el.clientWidth
  let measured = false
  Object.defineProperty(el, 'clientWidth', {
    configurable: true,
    get: () => {
      measured = true
      return width
    },
  })
  const frames: GlideFrame[] = []
  const until = performance.now() + 1000
  while (performance.now() < until) {
    await new Promise((resolve) => requestAnimationFrame(resolve))
    const scale = new DOMMatrixReadOnly(getComputedStyle(veil).transform).d
    frames.push({ top: el.scrollTop, measured, mask: getComputedStyle(el).maskImage, veil: scale })
    measured = false
  }
  Reflect.deleteProperty(el, 'clientWidth')
  return frames
}

test('gliding as steps arrive only scrolls: the chat isn’t rendered again, nor its edge painted, each frame', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.declineConsentDialogs()
  await useStandIn(session)
  const { chat } = session
  await session.waitForPreview()
  const edge = () =>
    chat.locator('[data-transcript]').evaluate((el) => {
      const strip = el.nextElementSibling
      if (!strip) throw new Error('The transcript has no strip')
      const { transform, display } = getComputedStyle(strip)
      const scrolls = el.scrollHeight > el.clientHeight
      return { scrolls, veil: new DOMMatrixReadOnly(transform).d, display }
    })
  await type(chat, 'Look at the header.')
  await session.waitForTurn(0, 30_000)
  // Everything fits: nothing covers its end.
  expect(await edge()).toEqual({ scrolls: false, veil: 0, display: 'block' })
  await type(chat, 'LONG Walk me through it.')
  await session.waitForTurn(1, 30_000)
  await type(chat, 'STEPS Go on.')
  await expect(chat.getByText('Step 2 is done.')).toBeVisible()

  const frames = await chat.evaluate(recordGlide)
  const moved = frames.filter((frame, i) => i > 0 && frame.top !== frames[i - 1]?.top)
  expect(moved.length).toBeGreaterThan(10)
  // As a step arrives, not on the way.
  expect(moved.filter((frame) => frame.measured).length).toBeLessThan(moved.length / 2)
  // Its last lines still fade out below its edge on the way, under a strip that only scales.
  expect(new Set(frames.map((frame) => frame.mask)).size).toBe(1)
  expect(new Set(moved.map((frame) => frame.veil.toFixed(2))).size).toBeGreaterThan(3)
  await chat.getByRole('button', { name: 'Stop', exact: true }).click()
  await session.waitForTurn(2, 30_000)
  // At rest at its end, nothing covers it.
  await sleep(600)
  expect(await edge()).toEqual({ scrolls: true, veil: 0, display: 'block' })
  // Reaching over the composer, what's under it shows through its edge instead.
  await chat.locator('[data-transcript]').evaluate((el) => el.toggleAttribute('data-over', true))
  expect((await edge()).display).toBe('none')
})

interface PlacesStore {
  guiPlaces?: number[]
}

test('with reduced motion Send makes room for Stop, and takes it back, at once', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite', reducedMotion: 'reduce' })
  await session.declineConsentDialogs()
  await useStandIn(session)
  const { chat } = session
  await session.waitForPreview()
  // Every place the model button, beside Send, is drawn at.
  await chat.evaluate(() => {
    const places: number[] = []
    ;(globalThis as unknown as PlacesStore).guiPlaces = places
    const record = () => {
      const model = document.querySelector('[aria-label^="Model:"]')?.getBoundingClientRect()
      if (model && !(Math.abs(model.left - (places.at(-1) ?? -1)) < 1)) places.push(model.left)
      requestAnimationFrame(record)
    }
    record()
  })
  await type(chat, 'Look at the footer.')
  await session.waitForTurn(0, 30_000)
  await sleep(600)
  const places = await chat.evaluate(() => (globalThis as unknown as PlacesStore).guiPlaces ?? [])
  // Beside Send, beside Stop, and back again.
  expect(places.length).toBeGreaterThanOrEqual(2)
  expect(places.length).toBeLessThanOrEqual(3)
})
