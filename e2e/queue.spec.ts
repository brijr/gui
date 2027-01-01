import { chmodSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Locator } from '@playwright/test'
import { type AgentId, CUSTOM_AGENT_PREFIX, type QueuedMessage } from '../src/shared/types'
import { pressWhileComposing } from './helpers/composing'
import { electronExecutable, holdsIdleSleep, sleep, waitFor } from './helpers/env'
import type { GuiSession } from './helpers/session'
import { expect, test } from './helpers/test'

// Messages sent while the agent works wait in a queue and run in order afterwards; Stop
// pauses the queue. A tiny ACP agent stands in for a real one, so no login or usage is
// needed: each prompt takes PROMPT_MS, or as long as the test holds it (`holdReplies`), honors
// session/cancel, and is recorded to a file.

const QUEUE_AGENT: AgentId = `${CUSTOM_AGENT_PREFIX}Queue`
const PROMPT_MS = 1500
/** How long the steering agent takes to stop once asked */
const CANCEL_MS = 1000

/**
 * ndjson JSON-RPC over stdio: just enough ACP for Gui to start a session and prompt it. Run
 * with `steer`, it also takes messages into a running turn (`_session/steering`), records
 * them as `STEER <text>`, and goes on for PROMPT_MS more; it answers Stop only after
 * CANCEL_MS, as an agent winding down does; and a prompt with ASK-FIRST asks permission
 * before it goes on, recording the answer as `ANSWER <id>`.
 * A prompt with HOLD-FOR-CANCEL never finishes on its own, also after its permission answer.
 */
const AGENT_SCRIPT = `
const fs = require('node:fs')
const readline = require('node:readline')
const log = process.argv[2]
const steering = process.argv[3] === 'steer'
const ALLOW = { optionId: 'allow', name: 'Allow', kind: 'allow_once' }
const REJECT = { optionId: 'reject', name: 'Reject', kind: 'reject_once' }
const write = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n')
const textOf = (prompt) => prompt.filter((block) => block.type === 'text').map((block) => block.text).join('\\n')
const running = new Map()
const finishLater = (sessionId, id) => setTimeout(() => {
  const turn = running.get(sessionId)
  if (fs.existsSync(log + '.hold')) return void (turn.timer = finishLater(sessionId, id))
  running.delete(sessionId)
  write({ id, result: { stopReason: 'end_turn' } })
}, ${PROMPT_MS})
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let message
  try { message = JSON.parse(line) } catch { return }
  const { id, method, params } = message
  if (method === undefined && typeof id === 'string' && id.startsWith('ask-')) {
    const sessionId = id.slice(4)
    const turn = running.get(sessionId)
    fs.appendFileSync(log, JSON.stringify('ANSWER ' + (message.result?.outcome?.optionId ?? 'none')) + '\\n')
    if (turn && !turn.hold) turn.timer = finishLater(sessionId, turn.id)
    return
  }
  if (method === 'initialize') {
    const meta = steering ? { _meta: { steering: { supported: true } } } : {}
    write({ id, result: { protocolVersion: params.protocolVersion, agentCapabilities: {}, authMethods: [], ...meta } })
  } else if (method === 'session/new') {
    write({ id, result: { sessionId: 'queue-' + process.pid } })
  } else if (method === 'session/prompt') {
    const text = textOf(params.prompt)
    fs.appendFileSync(log, JSON.stringify(text) + '\\n')
    const hold = text.includes('HOLD-FOR-CANCEL')
    if (steering && text.includes('ASK-FIRST')) {
      const toolCall = { toolCallId: 'ask-1', title: 'rm -rf build', kind: 'execute', status: 'pending' }
      write({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'tool_call', ...toolCall } } })
      write({ id: 'ask-' + params.sessionId, method: 'session/request_permission', params: { sessionId: params.sessionId, toolCall, options: [REJECT, ALLOW] } })
      running.set(params.sessionId, { id, timer: null, hold })
    } else if (hold) running.set(params.sessionId, { id, timer: null, hold })
    else running.set(params.sessionId, { id, timer: finishLater(params.sessionId, id) })
  } else if (method === '_session/steering' && steering) {
    const turn = running.get(params.sessionId)
    if (!turn) {
      write({ id, result: { outcome: 'promptRequired', reason: 'noRunningTurn' } })
      return
    }
    fs.appendFileSync(log, JSON.stringify('STEER ' + textOf(params.prompt)) + '\\n')
    clearTimeout(turn.timer)
    turn.timer = finishLater(params.sessionId, turn.id)
    write({ id, result: { outcome: 'injected' } })
  } else if (method === 'session/cancel') {
    const turn = running.get(params.sessionId)
    if (!turn) return
    clearTimeout(turn.timer)
    const stopped = () => {
      running.delete(params.sessionId)
      write({ id: turn.id, result: { stopReason: 'cancelled' } })
    }
    if (steering) setTimeout(stopped, ${CANCEL_MS})
    else stopped()
  } else if (id !== undefined && method !== undefined) {
    write({ id, error: { code: -32601, message: 'Method not found: ' + method } })
  }
})
`

/**
 * Adds the queue agent to agents.json, selects it, and returns the prompts it has received.
 * `steering`: it takes messages into a running turn.
 */
async function useQueueAgent(session: GuiSession, steering = false): Promise<() => string[]> {
  const { base, userData } = session.fixture
  const log = join(base, 'queue-prompts.ndjson')
  const script = join(base, 'queue-agent.cjs')
  writeFileSync(script, AGENT_SCRIPT)
  // Runs on Electron's own Node, as Gui runs its bundled adapters.
  const agents = {
    Queue: {
      command: electronExecutable(),
      args: steering ? [script, log, 'steer'] : [script, log],
      env: { ELECTRON_RUN_AS_NODE: '1' },
    },
  }
  writeFileSync(join(userData, 'agents.json'), JSON.stringify(agents))
  await session.chrome.evaluate(() => window.gui.checkAgents())
  const listed = async () => (await session.state()).agents.some((a) => a.id === QUEUE_AGENT)
  await waitFor(listed, 'the queue agent to be listed')
  await session.chrome.evaluate((id) => window.gui.setAgent(id), QUEUE_AGENT)
  const selected = async () => (await session.chatSnapshot()).meta.agentId === QUEUE_AGENT
  await waitFor(selected, 'the queue agent to be selected')
  return () => {
    if (!existsSync(log)) return []
    const lines = readFileSync(log, 'utf8').split('\n').filter(Boolean)
    return lines.map((line) => JSON.parse(line) as string)
  }
}

/** Until the returned function is called no reply ends by itself, however slow the machine is. */
function holdReplies(session: GuiSession) {
  const hold = join(session.fixture.base, 'queue-prompts.ndjson.hold')
  writeFileSync(hold, '')
  return () => rmSync(hold)
}

const send = (session: GuiSession, text: string) =>
  session.chat.evaluate((message) => window.gui.send(message), text)

const queued = async (session: GuiSession) => (await session.chatSnapshot()).meta.queue

const prompts = (queue: QueuedMessage[]) => queue.map((item) => item.prompt)

/** Waits until `count` turns exist and none is running. */
async function waitForIdle(session: GuiSession, count: number, timeout = 60_000) {
  const idle = async () => {
    const snapshot = await session.chatSnapshot()
    const settled = snapshot.turns.length === count
    return settled && snapshot.turns.every((turn) => turn.status !== 'running') ? snapshot : null
  }
  return waitFor(idle, `${count} turns to finish`, { timeout, interval: 250 })
}

/** Which of `markers` each recorded prompt carries, in the order the agent received them. */
const received = (recorded: string[], markers: string[]) =>
  recorded.map((text) => markers.find((marker) => text.includes(marker)) ?? '?')

test('keep-awake follows a running agent until its turn is stopped', async ({ launch }) => {
  test.skip(process.platform !== 'darwin', 'Reads the system sleep assertion with pmset')
  const session = await launch({ fixture: 'vite', prefs: { keepAwakeMode: 'working' } })
  await session.declineConsentDialogs()
  await waitFor(async () => (await session.state()).project !== null, 'the project to open')
  const recorded = await useQueueAgent(session)
  const held = () => holdsIdleSleep(session.app.process().pid)
  expect(held()).toBe(false)

  const marker = 'HOLD-FOR-CANCEL'
  expect(await send(session, marker)).toBe(true)
  await expect.poll(() => recorded().some((prompt) => prompt.includes(marker))).toBe(true)
  await expect.poll(held).toBe(true)

  await session.chat.evaluate(() => window.gui.cancel())
  const { turns } = await waitForIdle(session, 1)
  expect(turns[0]?.status).toBe('cancelled')
  await expect.poll(held).toBe(false)
})

test('keep-awake lets the Mac sleep while a permission waits, and until its chat closes', async ({
  launch,
}) => {
  test.skip(process.platform !== 'darwin', 'Reads the system sleep assertion with pmset')
  const session = await launch({ fixture: 'vite', prefs: { keepAwakeMode: 'working' } })
  await session.declineConsentDialogs()
  await waitFor(async () => (await session.state()).project !== null, 'the project to open')
  await useQueueAgent(session, true)
  await session.chat.evaluate(() => window.gui.setAutoApprove(false))
  await waitFor(async () => !(await session.chatSnapshot()).meta.autoApprove, 'Ask mode')
  const held = () => holdsIdleSleep(session.app.process().pid)

  expect(await send(session, 'ASK-FIRST HOLD-FOR-CANCEL')).toBe(true)
  const card = await waitFor(async () => {
    const [turn] = (await session.chatSnapshot()).turns
    const item = turn?.items.find((it) => it.kind === 'permission' && it.resolved === null)
    return turn && item ? { turnId: turn.id, itemId: item.id } : null
  }, 'the permission card')
  await expect.poll(held).toBe(false)

  await session.chat.evaluate(
    ({ turnId, itemId }) => window.gui.respondPermission(turnId, itemId, 'allow'),
    card,
  )
  await expect.poll(held).toBe(true)

  const { activeTab } = await session.state()
  await session.chrome.evaluate(() => window.gui.newTab())
  await session.chrome.evaluate((id) => window.gui.closeTab(id), activeTab)
  await expect.poll(held).toBe(false)
})

test('messages sent while the agent works run in order; Stop pauses the queue', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.declineConsentDialogs()
  const open = async () => (await session.state()).project !== null
  await waitFor(open, 'the project to open')
  const recorded = await useQueueAgent(session)
  const markers = [
    'QUEUE-A',
    'QUEUE-B',
    'QUEUE-C',
    'QUEUE-E',
    'QUEUE-D',
    'QUEUE-F',
    'QUEUE-G',
    'QUEUE-H',
    'QUEUE-I',
    'QUEUE-J',
    'QUEUE-K',
    'QUEUE-L',
    'QUEUE-M',
    'QUEUE-N',
    'QUEUE-O',
    'QUEUE-P',
    'QUEUE-Q',
    'QUEUE-R',
  ]

  // A starts; B and C, sent while it runs, are accepted and wait in the queue.
  expect(await send(session, 'QUEUE-A first')).toBe(true)
  expect(await send(session, 'QUEUE-B second')).toBe(true)
  expect(await send(session, 'QUEUE-C third')).toBe(true)
  expect(prompts(await queued(session))).toEqual(['QUEUE-B second', 'QUEUE-C third'])

  // They run one after another, in the order sent, and the queue empties.
  const afterAbc = await waitForIdle(session, 3)
  expect(afterAbc.turns.map((turn) => turn.prompt)).toEqual([
    'QUEUE-A first',
    'QUEUE-B second',
    'QUEUE-C third',
  ])
  expect(afterAbc.turns.map((turn) => turn.status)).toEqual(['done', 'done', 'done'])
  expect(received(recorded(), markers)).toEqual(['QUEUE-A', 'QUEUE-B', 'QUEUE-C'])
  expect(afterAbc.meta.queue).toEqual([])
  expect(afterAbc.meta.queuePaused).toBe(false)

  // Stop while E runs: D, queued behind it, stays and the queue pauses.
  expect(await send(session, 'QUEUE-E fourth')).toBe(true)
  expect(await send(session, 'QUEUE-D queued then stopped')).toBe(true)
  const prompted = async () => recorded().length === 4
  await waitFor(prompted, 'the agent to receive E')
  await session.chat.evaluate(() => window.gui.cancel())
  const stopped = await waitForIdle(session, 4)
  expect(stopped.turns[3]?.status).toBe('cancelled')
  expect(stopped.meta.queuePaused).toBe(true)
  expect(prompts(stopped.meta.queue)).toEqual(['QUEUE-D queued then stopped'])
  // Paused means paused: D doesn't start on its own.
  await sleep(PROMPT_MS + 500)
  expect(recorded()).toHaveLength(4)
  expect((await session.chatSnapshot()).turns).toHaveLength(4)

  // "Send next" runs it.
  await session.chat.evaluate(() => window.gui.sendQueuedNow())
  const resumed = await waitForIdle(session, 5)
  expect(resumed.turns[4]?.prompt).toBe('QUEUE-D queued then stopped')
  expect(resumed.turns[4]?.status).toBe('done')
  expect(resumed.meta.queue).toEqual([])
  expect(resumed.meta.queuePaused).toBe(false)
  expect(received(recorded(), markers).at(-1)).toBe('QUEUE-D')

  // A removed message never runs.
  expect(await send(session, 'QUEUE-F fifth')).toBe(true)
  expect(await send(session, 'QUEUE-G removed')).toBe(true)
  expect(await send(session, 'QUEUE-H sixth')).toBe(true)
  const queue = await queued(session)
  expect(prompts(queue)).toEqual(['QUEUE-G removed', 'QUEUE-H sixth'])
  const removed = queue[0]?.id ?? ''
  await session.chat.evaluate((id) => window.gui.removeQueued(id), removed)
  const dropped = async () => {
    const now = prompts(await queued(session))
    return now.length === 1 && now[0] === 'QUEUE-H sixth'
  }
  await waitFor(dropped, 'the removed message to leave the queue')
  const final = await waitForIdle(session, 7)
  expect(final.turns.slice(5).map((turn) => turn.prompt)).toEqual([
    'QUEUE-F fifth',
    'QUEUE-H sixth',
  ])
  expect(received(recorded(), markers).slice(5)).toEqual(['QUEUE-F', 'QUEUE-H'])
  expect(final.meta.queue).toEqual([])

  // A queued message can be edited and moved while it waits; the agent gets the new
  // text, in the new order.
  expect(await send(session, 'QUEUE-I seventh')).toBe(true)
  expect(await send(session, 'QUEUE-J eighth draft')).toBe(true)
  expect(await send(session, 'QUEUE-K ninth')).toBe(true)
  const editing = await queued(session)
  expect(prompts(editing)).toEqual(['QUEUE-J eighth draft', 'QUEUE-K ninth'])
  await session.chat.evaluate(
    (id) => window.gui.editQueued(id, 'QUEUE-J eighth, edited'),
    editing[0]?.id ?? '',
  )
  await session.chat.evaluate((id) => window.gui.moveQueued(id, 0), editing[1]?.id ?? '')
  const rearranged = async () => {
    const snapshot = await session.chatSnapshot()
    const now = prompts(snapshot.meta.queue)
    return (
      (now[0] === 'QUEUE-K ninth' && now[1] === 'QUEUE-J eighth, edited') ||
      snapshot.turns[8]?.prompt === 'QUEUE-K ninth'
    )
  }
  await waitFor(rearranged, 'the edit and move to reach the queue')
  const afterEdit = await waitForIdle(session, 10)
  expect(afterEdit.turns.slice(7).map((turn) => turn.prompt)).toEqual([
    'QUEUE-I seventh',
    'QUEUE-K ninth',
    'QUEUE-J eighth, edited',
  ])
  expect(received(recorded(), markers).slice(7)).toEqual(['QUEUE-I', 'QUEUE-K', 'QUEUE-J'])

  // Stop pauses three held messages; sending the middle one from its row runs just it,
  // and the others stay held.
  expect(await send(session, 'QUEUE-L tenth')).toBe(true)
  expect(await send(session, 'QUEUE-M held one')).toBe(true)
  expect(await send(session, 'QUEUE-N held two')).toBe(true)
  expect(await send(session, 'QUEUE-O held three')).toBe(true)
  const lPrompted = async () => recorded().length === 11
  await waitFor(lPrompted, 'the agent to receive L')
  await session.chat.evaluate(() => window.gui.cancel())
  const held = await waitForIdle(session, 11)
  expect(held.meta.queuePaused).toBe(true)
  expect(prompts(held.meta.queue)).toEqual([
    'QUEUE-M held one',
    'QUEUE-N held two',
    'QUEUE-O held three',
  ])
  const list = session.chat.getByRole('list', { name: 'Queued messages' })
  // Dragging uses the same order as the accessible move buttons.
  // Dispatch HTML drag events: native drag input across Electron views is unreliable.
  const drag = async (from: number, to: number) => {
    const dataTransfer = await session.chat.evaluateHandle(() => new DataTransfer())
    const source = list.getByRole('listitem').nth(from)
    const target = list.getByRole('listitem').nth(to)
    await source.dispatchEvent('dragstart', { dataTransfer })
    await target.dispatchEvent('dragover', { dataTransfer })
    await target.dispatchEvent('drop', { dataTransfer })
    await source.dispatchEvent('dragend', { dataTransfer })
    await dataTransfer.dispose()
  }
  await drag(2, 0)
  await waitFor(
    async () =>
      prompts(await queued(session)).join('|') ===
      'QUEUE-O held three|QUEUE-M held one|QUEUE-N held two',
    'the dragged message to move first',
  )
  await expect(list.getByRole('listitem').nth(0).locator('p')).toHaveText('QUEUE-O held three')
  await drag(0, 2)
  await waitFor(
    async () =>
      prompts(await queued(session)).join('|') ===
      'QUEUE-M held one|QUEUE-N held two|QUEUE-O held three',
    'the dragged message to move last',
  )
  const middleRow = list.getByRole('listitem').nth(1)
  await middleRow.hover()
  await middleRow.getByRole('button', { name: 'Send queued message now: QUEUE-N held two' }).click()
  const afterMiddle = await waitForIdle(session, 12)
  expect(afterMiddle.turns[11]?.prompt).toBe('QUEUE-N held two')
  expect(afterMiddle.turns[11]?.status).toBe('done')
  expect(prompts(afterMiddle.meta.queue)).toEqual(['QUEUE-M held one', 'QUEUE-O held three'])
  expect(afterMiddle.meta.queuePaused).toBe(true)
  await sleep(500)
  expect(recorded()).toHaveLength(12)

  // The row buttons rearrange and edit what's held; "Send next" then runs the rest in
  // their new order, with the new text.
  const firstRow = list.getByRole('listitem').nth(0)
  await firstRow.hover()
  await firstRow.getByRole('button', { name: 'Move queued message down: QUEUE-M held one' }).click()
  const swapped = async () => {
    const now = prompts(await queued(session))
    return now[0] === 'QUEUE-O held three' && now[1] === 'QUEUE-M held one'
  }
  await waitFor(swapped, 'the swap to reach the queue')
  const editRow = list.getByRole('listitem').nth(0)
  await editRow.hover()
  await editRow.getByRole('button', { name: 'Edit queued message: QUEUE-O held three' }).click()
  await editRow
    .getByRole('textbox', { name: 'Edit queued message: QUEUE-O held three' })
    .fill('QUEUE-O held three, edited')
  await editRow.getByRole('button', { name: 'Save' }).click()
  const editedHeld = async () => prompts(await queued(session))[0] === 'QUEUE-O held three, edited'
  await waitFor(editedHeld, 'the held edit to reach the queue')
  await session.chat.evaluate(() => window.gui.sendQueuedNow())
  const afterHeld = await waitForIdle(session, 14)
  expect(afterHeld.turns.slice(12).map((turn) => turn.prompt)).toEqual([
    'QUEUE-O held three, edited',
    'QUEUE-M held one',
  ])
  expect(afterHeld.meta.queue).toEqual([])
  expect(afterHeld.meta.queuePaused).toBe(false)

  // "Clear all" drops everything waiting; none of it runs.
  expect(await send(session, 'QUEUE-P eleventh')).toBe(true)
  expect(await send(session, 'QUEUE-Q cleared one')).toBe(true)
  expect(await send(session, 'QUEUE-R cleared two')).toBe(true)
  expect(prompts(await queued(session))).toEqual(['QUEUE-Q cleared one', 'QUEUE-R cleared two'])
  await session.chat.getByRole('button', { name: 'Clear all' }).click()
  const cleared = async () => (await queued(session)).length === 0
  await waitFor(cleared, 'the queue to clear')
  const afterClear = await waitForIdle(session, 15)
  expect(afterClear.turns[14]?.prompt).toBe('QUEUE-P eleventh')
  expect(received(recorded(), markers)).toHaveLength(15)
  expect(received(recorded(), markers).at(-1)).toBe('QUEUE-P')
})

test('removing queued messages keeps focus in the queue and composer', async ({ launch }) => {
  const session = await launch({ fixture: 'vite' })
  await session.declineConsentDialogs()
  await waitFor(async () => (await session.state()).project !== null, 'the project to open')
  await useQueueAgent(session)
  await send(session, 'Focus running')
  await send(session, 'Focus first')
  await send(session, 'Focus second')
  await session.chat.evaluate(() => window.gui.cancel())
  await expect.poll(async () => (await queued(session)).length).toBe(2)
  const list = session.chat.getByRole('list', { name: 'Queued messages' })
  await list.getByRole('button', { name: 'Remove queued message: Focus first' }).click()
  await expect(
    list.getByRole('button', { name: 'Edit queued message: Focus second' }),
  ).toBeFocused()
  // Editing one: Esc that cancels a word being composed keeps the edit, the next Esc drops it.
  await list.getByRole('button', { name: 'Edit queued message: Focus second' }).click()
  const edit = list.getByRole('textbox', { name: 'Edit queued message: Focus second' })
  await edit.fill('Focus second, and more')
  await pressWhileComposing(session.chat, 'Escape')
  await expect(edit).toHaveValue('Focus second, and more')
  await edit.press('Escape')
  await expect(edit).toHaveCount(0)
  await list.getByRole('button', { name: 'Remove queued message: Focus second' }).click()
  await expect(session.chat.locator('[data-composer]')).toBeFocused()
})

// The card was squeezed and what didn't fit cut off: no wheel reached the last messages.
/** A picture to attach, of a single pixel. */
const picture = (name: string) => ({
  name,
  mimeType: 'image/png',
  buffer: Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
    'base64',
  ),
})

/** Presses there twice, as a double-click: the second says it's the second, wherever it lands. */
async function doubleClick(session: GuiSession, button: Locator) {
  await expect(button).toBeEnabled()
  const box = await button.boundingBox()
  if (!box) throw new Error('The button has no layout box')
  const { mouse } = session.chat
  await mouse.click(box.x + box.width / 2, box.y + box.height / 2)
  await sleep(180)
  await mouse.down({ clickCount: 2 })
  await mouse.up({ clickCount: 2 })
}

test('a double-click on Send doesn’t stop the reply, nor one on Remove take two messages', async ({
  launch,
}) => {
  // With nothing gliding, what comes to stand there takes the second press. Docked, or the panel
  // would grow with the first message and move Stop.
  const session = await launch({
    fixture: 'vite',
    reducedMotion: 'reduce',
    prefs: { chatSidebar: true },
  })
  await session.declineConsentDialogs()
  await waitFor(async () => (await session.state()).project !== null, 'the project to open')
  await useQueueAgent(session)
  const { chat } = session
  const running = async () => (await session.chatSnapshot()).turns.at(-1)?.status === 'running'
  const button = (name: string) => chat.getByRole('button', { name, exact: true })
  const composer = chat.getByRole('textbox', { name: /^Message / })

  await composer.fill('HOLD-FOR-CANCEL')
  await doubleClick(session, button('Send'))
  await waitFor(running, 'the reply to start')
  await sleep(500)
  expect(await running()).toBe(true)
  // The keyboard is still in the message box.
  await expect(composer).toBeFocused()

  for (const text of ['One', 'Two', 'Three', 'Four']) await send(session, text)
  await expect(button('Remove queued message: Four')).toBeVisible()
  await doubleClick(session, button('Remove queued message: Four'))
  await sleep(500)
  expect(prompts(await queued(session))).toEqual(['One', 'Two', 'Three'])

  // A click of its own stops it.
  await button('Stop').click()
  await waitForIdle(session, 1)
})

/** Whether something slides in the chat, and whether the browser is still taking its pictures. */
const slide = (session: GuiSession) =>
  session.chat.evaluate(() => {
    const sliding = document
      .getAnimations()
      .some(({ effect }) =>
        (effect as KeyframeEffect | null)?.pseudoElement?.startsWith('::view-transition'),
      )
    const middle = document.elementFromPoint(innerWidth / 2, innerHeight / 2)
    return { sliding, pictures: !sliding && middle === document.documentElement }
  })

/**
 * Until a press reaches the chat. While the browser takes its pictures it gives each one to the page
 * itself: for a frame or two, or 0.2 s on a busy machine.
 */
const untilPictured = (session: GuiSession) =>
  waitFor(async () => !(await slide(session)).pictures, 'the slide to begin', { interval: 20 })

test('clicks count while things move, and a double-click still does one thing', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite', prefs: { chatSidebar: true } })
  await session.declineConsentDialogs()
  await waitFor(async () => (await session.state()).project !== null, 'the project to open')
  await useQueueAgent(session)
  const { chat } = session
  const running = async () => (await session.chatSnapshot()).turns.at(-1)?.status === 'running'
  const button = (name: string) => chat.getByRole('button', { name, exact: true })
  // As long as a slow machine takes to press again: everything stays on its way.
  await chat.addStyleTag({ content: '::view-transition-group(*) { animation-duration: 3s; }' })

  const composer = chat.getByRole('textbox', { name: /^Message / })
  await composer.fill('HOLD-FOR-CANCEL')
  await doubleClick(session, button('Send'))
  await waitFor(running, 'the reply to start')
  await sleep(500)
  expect(await running()).toBe(true)
  await untilPictured(session)
  // The message still rises: what's typed after a click on the box is there.
  const box = await composer.boundingBox()
  if (!box) throw new Error('The message box has no layout box')
  await chat.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
  await chat.keyboard.type('Next')
  await expect(composer).toHaveText('Next')
  await composer.fill('')
  const still = async () => !(await slide(session)).sliding
  await waitFor(still, 'the message to be there')

  for (const text of ['One', 'Two', 'Three']) await send(session, text)
  await expect(button('Remove queued message: Three')).toBeVisible()
  await sleep(3500)
  await waitFor(still, 'the messages to be there')
  // Up by one, not back again.
  await doubleClick(session, button('Move queued message up: Three'))
  await sleep(3500)
  await waitFor(still, 'the message to be moved')
  expect(prompts(await queued(session))).toEqual(['One', 'Three', 'Two'])

  const stop = await button('Stop').boundingBox()
  if (!stop) throw new Error('Stop has no layout box')
  await button('Remove queued message: Two').click()
  await expect(button('Remove queued message: Two')).toHaveCount(0)
  await untilPictured(session)
  await chat.mouse.click(stop.x + stop.width / 2, stop.y + stop.height / 2)
  await waitForIdle(session, 1)
})

test('in the smallest window every queued message can be reached, with Send and Stop in sight', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.declineConsentDialogs()
  await waitFor(async () => (await session.state()).project !== null, 'the project to open')
  await useQueueAgent(session)
  const release = holdReplies(session)
  const { app, chat, chrome } = session
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(960, 640))
  await expect.poll(() => chrome.evaluate(() => window.innerWidth)).toBe(960)
  await send(session, 'Room running')
  for (let i = 1; i <= 5; i++) await send(session, `Room ${i}`)
  const list = chat.getByRole('list', { name: 'Queued messages' })
  const rows = list.getByRole('listitem')
  await expect(rows).toHaveCount(5)
  const controlsShow = async () => {
    for (const name of ['Queue message', 'Stop'])
      await expect(chat.getByRole('button', { name, exact: true })).toBeInViewport({ ratio: 1 })
  }
  const reachLast = async () => {
    await list.locator('..').hover()
    await expect(async () => {
      await chat.mouse.wheel(0, 400)
      await expect(rows.last()).toBeInViewport({ ratio: 0.9, timeout: 250 })
    }).toPass({ timeout: 10_000 })
  }
  await controlsShow()
  await reachLast()
  // It scrolls down, not sideways too: that scrollbar would take its height.
  const across = () => list.evaluate((el) => (el as HTMLElement).offsetHeight - el.clientHeight)
  expect(await across()).toBe(0)
  // A long message being typed gives way to those two as well, but only after the list has.
  const text = chat.locator('[data-composer]')
  await text.fill('Make the heading larger. '.repeat(30))
  await controlsShow()
  expect((await text.boundingBox())?.height).toBeGreaterThan(60)
  await reachLast()
  await controlsShow()
  // So do pictures, however many: a row of them stays, and the others scroll.
  const images = chat.getByRole('list', { name: 'Attached images' })
  for (const count of [1, 6]) {
    await chat
      .locator('input[type="file"]')
      .setInputFiles(
        Array.from({ length: count === 1 ? 1 : 5 }, (_, i) => picture(`${count}-${i}.png`)),
      )
    await expect(images.getByRole('listitem')).toHaveCount(count)
    await controlsShow()
    await expect(images).toBeInViewport({ ratio: 1 })
    expect((await images.boundingBox())?.height).toBeGreaterThan(60)
  }
  const scrolled = await images.evaluate((el) => {
    el.scrollTop = el.scrollHeight
    return el.scrollTop
  })
  expect(scrolled).toBeGreaterThan(0)
  await expect(images.getByRole('listitem').last()).toBeInViewport({ ratio: 0.9 })
  // With a note above as well, there's no room to give: the message box keeps what's in it.
  await chat
    .locator('input[type="file"]')
    .setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('hello') })
  await expect(chat.getByRole('status').filter({ hasText: 'attach' })).toBeVisible()
  await controlsShow()
  const end = async (part: Locator) => {
    const rect = await part.boundingBox()
    return rect ? rect.y + rect.height : Number.NaN
  }
  const box = chat.locator('[data-popover-anchor]').filter({ has: text })
  expect(await end(box)).toBeGreaterThanOrEqual(
    await end(chat.getByRole('button', { name: 'Queue message', exact: true })),
  )
  await reachLast()
  await controlsShow()
  release()
})

test('editing a waiting message goes on as the stopped one comes back to the message box', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.declineConsentDialogs()
  await waitFor(async () => (await session.state()).project !== null, 'the project to open')
  const recorded = await useQueueAgent(session, true)
  holdReplies(session)
  await startSteerable(session, recorded, 'Stopped')
  expect(await send(session, 'Waiting')).toBe(true)
  // The agent takes CANCEL_MS to stop, and its message comes back only then.
  await session.chat.getByRole('button', { name: 'Stop' }).click()
  await session.chat.getByRole('button', { name: 'Edit queued message: Waiting' }).click()
  const edit = session.chat.getByRole('textbox', { name: 'Edit queued message: Waiting' })
  await session.chat.keyboard.type(' for')
  const box = session.chat.locator('[data-composer]')
  await expect(box).toHaveText('')
  await expect(box).toHaveText('Stopped')
  await session.chat.keyboard.type(' this')
  await expect(edit).toHaveValue('Waiting for this')
  await expect(box).toHaveText('Stopped')
})

test('an edit goes on in the message box when its waiting message is sent by itself', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.declineConsentDialogs()
  await waitFor(async () => (await session.state()).project !== null, 'the project to open')
  await useQueueAgent(session)
  let release = holdReplies(session)
  const { chat } = session
  const box = chat.locator('[data-composer]')
  const edit = async (text: string) => {
    await chat.getByRole('button', { name: `Edit queued message: ${text}` }).click()
    await expect(chat.getByRole('textbox', { name: `Edit queued message: ${text}` })).toBeFocused()
  }
  const sent = async () => (await session.chatSnapshot()).turns.at(-1)?.prompt
  await send(session, 'Running')
  await send(session, 'Make it dark')
  await edit('Make it dark')
  await chat.keyboard.type(' or ')
  release()
  await expect.poll(sent).toBe('Make it dark')
  release = holdReplies(session)
  await expect(chat.locator('[data-queue-item]')).toHaveCount(0)
  await chat.keyboard.type('blue')
  await expect(box).toHaveText('Make it dark or blue')

  // Beside those words the next one's edit has no place. Saved in time, it's only the keyboard.
  await send(session, 'And round')
  await edit('And round')
  await chat.keyboard.type('er')
  await chat.keyboard.press('Enter')
  await expect.poll(async () => prompts(await queued(session))).toEqual(['And rounder'])
  release()
  await expect.poll(sent).toBe('And rounder')
  await expect(chat.locator('[data-queue-item]')).toHaveCount(0)
  await chat.keyboard.type('!')
  await expect(box).toHaveText('Make it dark or blue!')

  // The caret is where the user left it by the time the box has the keyboard, not a moment later:
  // a letter typed on in between landed in front of the text.
  const caret = (how: 'handed over' | 'there already') =>
    box.evaluate(async (el: HTMLElement, how) => {
      // The editor reads the caret the keys moved first.
      await new Promise((settled) => requestAnimationFrame(() => setTimeout(settled, 50)))
      const selection = getSelection()
      if (!selection) return -1
      if (how === 'handed over') {
        el.blur()
        selection.removeAllRanges()
      } else selection.collapse(el.querySelector('p')?.firstChild ?? null, 4)
      el.focus()
      const before = document.createRange()
      before.setStart(el, 0)
      if (selection.focusNode) before.setEnd(selection.focusNode, selection.focusOffset)
      return before.toString().length
    }, how)
  expect(await caret('handed over')).toBe('Make it dark or blue!'.length)
  await chat.keyboard.press('ArrowLeft')
  expect(await caret('handed over')).toBe('Make it dark or blue'.length)
  // It stays put where the box had the keyboard already.
  expect(await caret('there already')).toBe('Make'.length)
})

test('a stopped message comes back to the message box without closing the model picker', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.declineConsentDialogs()
  await waitFor(async () => (await session.state()).project !== null, 'the project to open')
  const recorded = await useQueueAgent(session, true)
  holdReplies(session)
  await startSteerable(session, recorded, 'Stopped')
  const { chat } = session
  await chat.getByRole('button', { name: 'Stop', exact: true }).click()
  await chat.getByRole('button', { name: 'Agent: Queue' }).click()
  const search = chat.getByRole('combobox', { name: 'Search all models' })
  await expect(search).toBeFocused()
  await chat.keyboard.type('so')
  const box = chat.locator('[data-composer]')
  await expect(box).toHaveText('Stopped')
  await chat.keyboard.type('nnet')
  await expect(search).toHaveValue('sonnet')
  await expect(box).toHaveText('Stopped')
})

// Each of these buttons goes, or turns off, as it's pressed. The keyboard went with it, and what
// was typed next was lost until a click in the message box.
test('after Send, Queue message or New chat is clicked, typing goes on in the message box', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.declineConsentDialogs()
  await waitFor(async () => (await session.state()).project !== null, 'the project to open')
  await useQueueAgent(session)
  const release = holdReplies(session)
  const { chat } = session
  const box = chat.locator('[data-composer]')
  const press = (name: string) => chat.getByRole('button', { name, exact: true }).click()
  const turns = async () => (await session.chatSnapshot()).turns.length

  await box.click()
  await chat.keyboard.type('First')
  await press('Send')
  await expect.poll(turns).toBe(1)
  await expect(box).toHaveText('')
  await chat.keyboard.type('Second')
  await expect(box).toHaveText('Second')
  await press('Queue message')
  await expect.poll(async () => prompts(await queued(session))).toEqual(['Second'])
  await expect(box).toHaveText('')
  await chat.keyboard.type('Third')
  await expect(box).toHaveText('Third')

  // With a reply running it asks first, and Cancel is a no: back to the button.
  await press('New chat')
  await press('Cancel')
  await expect(chat.getByRole('button', { name: 'New chat', exact: true })).toBeFocused()
  await press('New chat')
  await press('Stop and start new chat')
  await expect.poll(turns).toBe(0)
  await chat.keyboard.type(' one')
  await expect(box).toHaveText('Third one')

  // With none running it starts at once. (Return: where Stop just stood, a click on Send may still
  // count as one for Stop, for half a second.)
  release()
  await chat.keyboard.press('Enter')
  await waitForIdle(session, 1)
  await press('New chat')
  await expect.poll(turns).toBe(0)
  await chat.keyboard.type('Fourth')
  await expect(box).toHaveText('Fourth')

  // The line about the app's errors goes with its button too.
  const preview = await session.previewPage()
  await preview.evaluate(() => void setTimeout(() => Promise.reject(new Error('Not today'))))
  await press('Dismiss errors')
  await expect(chat.getByRole('button', { name: 'Dismiss errors' })).toHaveCount(0)
  await chat.keyboard.type(' too')
  await expect(box).toHaveText('Fourth too')
})

/** The messages steered into `turn`'s reply, in order. */
const steeredInto = (snapshot: Awaited<ReturnType<GuiSession['chatSnapshot']>>, turn = 0) =>
  snapshot.turns[turn]?.items.flatMap((item) => (item.kind === 'steer' ? [item.prompt] : [])) ?? []

/** Starts `text` on the steering agent and waits until its reply takes messages. */
async function startSteerable(session: GuiSession, recorded: () => string[], text: string) {
  const before = recorded().length
  expect(await send(session, text)).toBe(true)
  await waitFor(async () => recorded().length === before + 1, `the agent to receive ${text}`)
  await waitFor(
    async () => (await session.chatSnapshot()).meta.canSteer,
    'the reply to take steers',
  )
}

test('Enter queues by default and ⌘↩ steers; Send now steers from the queue; ⌘↩ allows a waiting card', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.declineConsentDialogs()
  await waitFor(async () => (await session.state()).project !== null, 'the project to open')
  const recorded = await useQueueAgent(session, true)
  expect((await session.chatSnapshot()).meta.whileWorking).toBe('queue')

  const release = holdReplies(session)
  await startSteerable(session, recorded, 'STEER-A first')
  const box = session.chat.locator('[data-composer]')
  await expect(box).toHaveAttribute('aria-placeholder', 'Queue a message…')
  await box.fill('STEER-B from Enter')
  const button = session.chat.getByRole('button', { name: 'Queue message' })
  await expect(button).toHaveAttribute('title', 'Queue · ⌘↩ to send now')

  // Enter queues.
  await box.press('Enter')
  await waitFor(
    async () => prompts(await queued(session)).join('|') === 'STEER-B from Enter',
    'B to be queued',
  )
  await expect(box).toHaveText('')

  // ⌘↩ sends into the reply under way instead.
  await box.fill('STEER-C with cmd')
  await box.press('ControlOrMeta+Enter')
  await waitFor(
    async () => steeredInto(await session.chatSnapshot()).join('|') === 'STEER-C with cmd',
    'C to steer',
  )
  await expect(box).toHaveText('')
  expect(prompts(await queued(session))).toEqual(['STEER-B from Enter'])

  // Send now on a queued row puts it into the reply too.
  const row = session.chat.getByRole('list', { name: 'Queued messages' }).getByRole('listitem')
  await row.hover()
  await row.getByRole('button', { name: 'Send queued message now: STEER-B from Enter' }).click()
  await waitFor(
    async () => steeredInto(await session.chatSnapshot()).length === 2,
    'B to steer from the queue',
  )
  await expect(session.chat.locator('[data-steer-message]')).toHaveText([
    'STEER-C with cmd',
    'STEER-B from Enter',
  ])

  // One turn did it all: no new turn, nothing left waiting.
  release()
  const done = await waitForIdle(session, 1)
  expect(done.turns[0]?.status).toBe('done')
  expect(done.meta.queue).toEqual([])
  expect(done.meta.canSteer).toBe(false)
  const sent = recorded()
  expect(sent).toHaveLength(3)
  expect(sent[1]).toMatch(/^STEER .*STEER-C with cmd/s)
  expect(sent[2]).toMatch(/^STEER .*STEER-B from Enter/s)

  // While a permission card waits, ⌘↩ is Allow: the draft stays in the box.
  const allowItem = () =>
    session.app.evaluate(
      ({ Menu }) => Menu.getApplicationMenu()?.getMenuItemById('allow')?.enabled ?? null,
    )
  expect(await allowItem()).toBe(false)
  await session.chat.evaluate(() => window.gui.setAutoApprove(false))
  await waitFor(async () => !(await session.chatSnapshot()).meta.autoApprove, 'Ask mode')
  expect(await send(session, 'ASK-FIRST then go on')).toBe(true)
  await waitFor(
    async () =>
      (await session.chatSnapshot()).turns[1]?.items.some(
        (item) => item.kind === 'permission' && item.resolved === null,
      ) ?? false,
    'the permission card',
  )
  await expect.poll(allowItem).toBe(true)
  await box.fill('STEER-D held while asked')
  await box.press('ControlOrMeta+Enter')
  await waitFor(async () => recorded().includes('ANSWER allow'), 'the card to be allowed')
  await expect(box).toHaveText('STEER-D held while asked')
  expect(await queued(session)).toEqual([])
  expect(steeredInto(await session.chatSnapshot(), 1)).toEqual([])
  await expect.poll(allowItem).toBe(false)

  // The reply goes on and ends with the draft still there, never sent.
  const after = await waitForIdle(session, 2)
  await expect(box).toHaveText('STEER-D held while asked')
  expect(after.meta.queue).toEqual([])
  expect(steeredInto(after, 1)).toEqual([])
  expect(recorded().filter((text) => text.includes('STEER-D'))).toEqual([])
})

test('with Steer chosen in Settings, Enter steers and ⌘↩ queues', async ({ launch }) => {
  const session = await launch({ fixture: 'vite' })
  await session.declineConsentDialogs()
  await waitFor(async () => (await session.state()).project !== null, 'the project to open')
  const recorded = await useQueueAgent(session, true)

  await session.chrome.evaluate(() => window.gui.openSettings('general'))
  const settings = async () =>
    session.app
      .context()
      .pages()
      .find((page) => page.url().endsWith('/settings.html'))
  await waitFor(async () => (await settings()) !== undefined, 'the settings window')
  const page = await settings()
  if (!page) throw new Error('Missing settings window')
  const choice = page.getByRole('radiogroup', { name: 'Sending while the agent works' })
  // Queue first, and chosen.
  await expect(choice.getByRole('radio')).toHaveText(['Queue', 'Steer'])
  await expect(choice.getByRole('radio', { name: 'Queue' })).toHaveAttribute('aria-checked', 'true')
  await expect(
    page.getByText('Steer adds to the reply under way, with Claude Code and Codex.'),
  ).toBeVisible()
  await expect(page.getByText('Other agents always queue.')).toBeVisible()
  await choice.getByRole('radio', { name: 'Steer' }).click()
  await waitFor(
    async () => (await session.chatSnapshot()).meta.whileWorking === 'steer',
    'the chat to follow the setting',
  )
  await page.close()

  const release = holdReplies(session)
  await startSteerable(session, recorded, 'SWAP-A first')
  const box = session.chat.locator('[data-composer]')
  await expect(box).toHaveAttribute('aria-placeholder', 'Steer the agent…')
  await box.fill('SWAP-B from Enter')
  await expect(session.chat.getByRole('button', { name: 'Steer message' })).toHaveAttribute(
    'title',
    'Steer · ⌘↩ to queue',
  )
  await box.press('Enter')
  await waitFor(
    async () => steeredInto(await session.chatSnapshot()).join('|') === 'SWAP-B from Enter',
    'B to steer',
  )
  await box.fill('SWAP-C with cmd')
  await box.press('ControlOrMeta+Enter')
  await waitFor(
    async () => prompts(await queued(session)).join('|') === 'SWAP-C with cmd',
    'C to be queued',
  )
  release()
  const done = await waitForIdle(session, 2)
  expect(done.turns.map((turn) => turn.prompt)).toEqual(['SWAP-A first', 'SWAP-C with cmd'])
  expect(steeredInto(done)).toEqual(['SWAP-B from Enter'])
})

test('an agent that takes no message mid-reply always queues, and keeps Send next', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.declineConsentDialogs()
  await waitFor(async () => (await session.state()).project !== null, 'the project to open')
  const recorded = await useQueueAgent(session)

  const release = holdReplies(session)
  expect(await send(session, 'PLAIN-A first')).toBe(true)
  await waitFor(async () => recorded().length === 1, 'the agent to receive A')
  expect((await session.chatSnapshot()).meta.canSteer).toBe(false)

  // Enter queues, and so does ⌘↩: there's no reply to steer.
  const box = session.chat.locator('[data-composer]')
  await expect(box).toHaveAttribute('aria-placeholder', 'Queue a message…')
  await box.fill('PLAIN-B from Enter')
  const button = session.chat.getByRole('button', { name: 'Queue message' })
  await expect(button).toHaveAttribute('title', 'Queue message (↩)')
  await box.press('Enter')
  await box.fill('PLAIN-C with cmd')
  await box.press('ControlOrMeta+Enter')
  await waitFor(
    async () => prompts(await queued(session)).join('|') === 'PLAIN-B from Enter|PLAIN-C with cmd',
    'B and C to be queued',
  )

  // Send next moves C to the front; nothing goes into the reply.
  const list = session.chat.getByRole('list', { name: 'Queued messages' })
  const second = list.getByRole('listitem').nth(1)
  await second.hover()
  await expect(second.getByRole('button', { name: /^Send queued message now/ })).toHaveCount(0)
  await second.getByRole('button', { name: 'Send queued message next: PLAIN-C with cmd' }).click()
  await waitFor(
    async () => prompts(await queued(session)).join('|') === 'PLAIN-C with cmd|PLAIN-B from Enter',
    'C to move first',
  )

  release()
  const after = await waitForIdle(session, 3)
  expect(after.turns.map((turn) => [turn.prompt, turn.status])).toEqual([
    ['PLAIN-A first', 'done'],
    ['PLAIN-C with cmd', 'done'],
    ['PLAIN-B from Enter', 'done'],
  ])
  expect(after.turns.flatMap((turn) => turn.items).some((item) => item.kind === 'steer')).toBe(
    false,
  )
  expect(after.meta.queue).toEqual([])
})

test('after Stop, a message sent to steer is queued, never steered into the stopping reply', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.declineConsentDialogs()
  await waitFor(async () => (await session.state()).project !== null, 'the project to open')
  const recorded = await useQueueAgent(session, true)

  await startSteerable(session, recorded, 'STOP-A first')
  await session.chat.getByRole('button', { name: 'Stop' }).click()
  // The agent takes CANCEL_MS to stop: the reply is still under way, but takes nothing more.
  await waitFor(async () => !(await session.chatSnapshot()).meta.canSteer, 'Stop to end steering')
  const box = session.chat.locator('[data-composer]')
  await box.fill('STOP-B after stop')
  await box.press('ControlOrMeta+Enter')
  await waitFor(
    async () => prompts(await queued(session)).join('|') === 'STOP-B after stop',
    'B to be queued',
  )
  // Straight to main as well: asked to steer, it's queued.
  expect(
    await session.chat.evaluate(() => window.gui.send('STOP-C asked to steer', [], [], null, true)),
  ).toBe(true)
  const stopped = await waitForIdle(session, 1)
  expect(stopped.turns[0]?.status).toBe('cancelled')
  expect(steeredInto(stopped)).toEqual([])
  expect(prompts(stopped.meta.queue)).toEqual(['STOP-B after stop', 'STOP-C asked to steer'])
  expect(stopped.meta.queuePaused).toBe(true)
  expect(recorded().filter((text) => text.startsWith('STEER '))).toEqual([])
})

test('a chat that can’t be saved says so by the message box, until it’s saved by itself', async ({
  launch,
}) => {
  test.skip(process.platform === 'win32', 'A folder can’t be made read-only this way')
  const session = await launch({ fixture: 'vite' })
  await session.declineConsentDialogs()
  await waitFor(async () => (await session.state()).project !== null, 'the project to open')
  await useQueueAgent(session)
  const chats = join(session.fixture.userData, 'chats')
  const saved = () =>
    readdirSync(chats)
      .filter((name) => /^[a-f0-9]{16}\.json$/.test(name))
      .map((name) => readFileSync(join(chats, name), 'utf8'))
      .join()
  expect(await send(session, 'First')).toBe(true)
  await waitForIdle(session, 1)
  await waitFor(() => saved().includes('"status":"done"'), 'the first message to be saved')

  const notice = session.chat.getByRole('status').filter({ hasText: 'isn’t allowed to save' })
  const composer = session.chat.locator('[data-composer]')
  chmodSync(chats, 0o555)
  try {
    expect(await send(session, 'Second')).toBe(true)
    await waitForIdle(session, 2)
    await composer.pressSequentially('and then')
    await expect(notice).toHaveCount(1)
    await expect(notice).toContainText(chats)
    await expect(composer).toHaveText('and then')
    await expect(composer).toBeFocused()
  } finally {
    chmodSync(chats, 0o755)
  }
  await expect(notice).toHaveCount(0)
  expect(saved()).toContain('Second')
  expect(saved()).not.toContain('allowed to save')
})

// A click where Stop stood a moment ago was for Stop. Not here: they stopped the reply themselves,
// for a new chat, and the words waiting in the box are its first message.
test('a click on Send right after "Stop and start new chat" sends the message', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.declineConsentDialogs()
  await waitFor(async () => (await session.state()).project !== null, 'the project to open')
  await useQueueAgent(session)
  holdReplies(session)
  const { chat } = session
  await send(session, 'Old chat')
  const box = chat.locator('[data-composer]')
  await box.fill('New chat')
  await expect(chat.locator('[data-turn-row]')).toHaveCount(1)
  // While its agent still starts up, New chat doesn't ask.
  await expect.poll(async () => (await session.chatSnapshot()).meta.status).toBe('working')
  // Pressed by the page itself, as nothing else is as quick on a slow computer.
  await chat.evaluate(() => {
    const button = (name: string) =>
      document.querySelector<HTMLElement>(`form button[aria-label="${name}"]`)
    const stop = button('Stop')?.getBoundingClientRect()
    if (!stop) throw new Error('No Stop')
    new MutationObserver((_, observer) => {
      const send = button('Send')
      if (!send || document.querySelector('[data-turn-row]')) return
      observer.disconnect()
      const at = {
        bubbles: true,
        cancelable: true,
        clientX: stop.x + stop.width / 2,
        clientY: stop.y + stop.height / 2,
        pointerId: 1,
      }
      send.dispatchEvent(new PointerEvent('pointerdown', at))
      send.dispatchEvent(new PointerEvent('click', at))
    }).observe(document.body, { attributes: true, childList: true, subtree: true })
  })
  await chat.getByRole('button', { name: 'New chat', exact: true }).click()
  await chat.getByRole('button', { name: 'Stop and start new chat' }).click()
  const asked = async () => (await session.chatSnapshot()).turns.map((turn) => turn.prompt)
  await expect.poll(asked).toEqual(['New chat'])
  await expect(box).toHaveText('')
})
