import { readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import type { Locator, Page } from '@playwright/test'
import { type AgentId, CUSTOM_AGENT_PREFIX, isRegion, type Picked } from '../src/shared/types'
import { electronExecutable, waitFor } from './helpers/env'
import type { GuiSession } from './helpers/session'
import { expect, test } from './helpers/test'

// Design Mode note fields (pick/overlay.tsx, pick/note-field.tsx):
// - In regular Design Mode (Voice mode off), picking an element sends the keyboard to the chat's
//   message box and does not auto-open a popover, so clicking and typing across multiple picks
//   stays in one prompt (pick.spec.ts).
// - Clicking a pick's numbered badge opens its inline note field (Save / Close, or Send / Add
//   more when an outside agent is waiting on `gui_wait_for_feedback`).
// - While empty, an open field fades on hover and lets clicks pass through to the page underneath;
//   with words in it, clicks stay in the field.

const AGENT: AgentId = `${CUSTOM_AGENT_PREFIX}Comments`

const AGENT_SCRIPT = String.raw`
const write = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
const handle = ({ id, method, params }) => {
  if (method === undefined || id === undefined) return
  if (method === 'initialize') {
    const agentCapabilities = { promptCapabilities: { image: true } }
    return write({ id, result: { protocolVersion: 1, agentCapabilities, authMethods: [] } })
  }
  if (method === 'session/new') return write({ id, result: { sessionId: 'session-' + process.pid } })
  if (method === 'session/prompt') {
    const text = params.prompt.filter((block) => block.type === 'text').map((block) => block.text).join('\n')
    const content = { type: 'text', text }
    write({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content } } })
    return write({ id, result: { stopReason: 'end_turn' } })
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

async function useStandIn(session: GuiSession) {
  const script = join(session.fixture.base, 'comments-agent.cjs')
  writeFileSync(script, AGENT_SCRIPT)
  const agents = {
    Comments: { command: electronExecutable(), args: [script], env: { ELECTRON_RUN_AS_NODE: '1' } },
  }
  writeFileSync(join(session.fixture.userData, 'agents.json'), JSON.stringify(agents))
  await session.chrome.evaluate(() => window.gui.checkAgents())
  const listed = async () => (await session.state()).agents.some((agent) => agent.id === AGENT)
  await waitFor(listed, 'the stand-in agent to be listed')
  await session.chrome.evaluate((id) => window.gui.setAgent(id), AGENT)
  const selected = async () => (await session.chatSnapshot()).meta.agentId === AGENT
  await waitFor(selected, 'the stand-in agent to be selected')
}

const selection = async (session: GuiSession) => (await session.chatSnapshot()).meta.selection
const selecting = async (session: GuiSession) => (await session.state()).preview.selecting
const turnCount = async (session: GuiSession) => (await session.chatSnapshot()).turns.length
const tagsOf = (picks: Picked[]) => picks.map((picked) => (isRegion(picked) ? 'area' : picked.tag))

const centerOf = (box: { x: number; y: number; width: number; height: number }) => ({
  x: box.x + box.width / 2,
  y: box.y + box.height / 2,
})

const fieldOf = (overlay: Page) => overlay.locator('[data-pick-note-popover]')
const inputOf = (overlay: Page) => overlay.locator('[data-pick-note-input]')

type Box = { x: number; y: number; width: number; height: number }

const within = (at: { x: number; y: number }, box: Box | null) =>
  !!box && at.x >= box.x && at.y >= box.y && at.x <= box.x + box.width && at.y <= box.y + box.height

const sameBox = (a: Box | null, b: Box) =>
  !!a &&
  [a.x - b.x, a.y - b.y, a.width - b.width, a.height - b.height].every((d) => Math.abs(d) < 2)

const opacityOf = (field: Locator) =>
  field.evaluate((box) => {
    for (const animation of box.getAnimations()) animation.finish()
    return Number(getComputedStyle(box).opacity)
  })

const watchPress = (overlay: Page) =>
  overlay.evaluate(() => {
    const seen = window as unknown as { pressedIn?: string }
    delete seen.pressedIn
    const note = (event: PointerEvent) => {
      const field = (event.target as Element).closest('[data-pick-note-popover]')
      seen.pressedIn = field ? 'field' : 'page'
    }
    addEventListener('pointerdown', note, { capture: true, once: true })
  })
const pressedIn = (overlay: Page) =>
  overlay.evaluate(() => (window as unknown as { pressedIn?: string }).pressedIn ?? null)

test('Design Mode picks focus the chat box without auto-opening a popover; badge-opened empty note fields let clicks through and save notes', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await useStandIn(session)
  await session.waitForPreview()
  const turns = await turnCount(session)

  await session.startPicking()
  const overlay = await session.pickPage()
  const heading = await session.viewBox('h1')
  await session.overlayGesture(centerOf(heading))
  await waitFor(async () => (await selection(session)).length === 1, 'h1 picked')

  // No auto-opened popover in normal Design Mode; keyboard went to the chat message box.
  const field = fieldOf(overlay)
  const input = inputOf(overlay)
  await expect(field).toHaveCount(0)
  await expect(session.chat.locator('[data-composer]')).toBeFocused()

  // Clicking the pick's badge opens its note field (Save / Close, not a standalone chat comment).
  await overlay.locator('[data-pick-badge="1"]').click()
  await expect(input).toBeFocused()
  await expect(field).toHaveAttribute('data-pick-note-mode', 'note')
  await expect(field).toHaveAttribute('aria-label', 'Note for selection 1')
  await expect(field).toContainText('Save')
  await expect(field).toContainText('Close')

  const outlined = await overlay.locator('[data-outline="picked"]').boundingBox()
  expect(outlined).not.toBeNull()
  const shift = { x: (outlined?.x ?? 0) - heading.x, y: (outlined?.y ?? 0) - heading.y }
  const buttonBox = await session.viewBox('button.counter')
  const button = centerOf(buttonBox)
  const drawnButton = { ...buttonBox, x: buttonBox.x + shift.x, y: buttonBox.y + shift.y }
  expect(within(centerOf(drawnButton), await field.boundingBox())).toBe(true)

  // With nothing in it, pointed at, it fades and lets a click pick the button underneath.
  expect(await opacityOf(field)).toBe(1)
  await session.overlayPointer(button)
  await expect.poll(() => opacityOf(field)).toBeCloseTo(0.15, 2)
  const hover = overlay.locator('[data-outline="hover"]')
  await expect
    .poll(async () => sameBox(await hover.boundingBox(), drawnButton), { timeout: 10_000 })
    .toBe(true)
  await session.shot('field-see-through')
  await session.overlayPointer(centerOf(heading))
  await expect.poll(() => opacityOf(field)).toBe(1)
  await session.overlayPointer(button)
  await expect.poll(() => opacityOf(field)).toBeCloseTo(0.15, 2)

  await watchPress(overlay)
  await session.overlayGesture(button)
  await waitFor(async () => (await selection(session)).length === 2, 'the button picked')
  await expect.poll(() => pressedIn(overlay)).toBe('page')
  await expect(field).toHaveCount(0)

  // Reopen heading's note field, type a note: clicking inside the box stays in the field, and
  // Return saves it as the pick's note without sending a chat turn.
  await overlay.locator('[data-pick-badge="1"]').click()
  await expect(input).toBeFocused()
  await input.fill('shorter')
  expect(within(centerOf(drawnButton), await field.boundingBox())).toBe(true)
  await session.overlayPointer(button)
  await watchPress(overlay)
  await session.overlayGesture(button)
  await expect.poll(() => pressedIn(overlay)).toBe('field')
  await expect(input).toHaveValue('shorter')
  expect(await opacityOf(field)).toBe(1)
  await input.press('Enter')
  await expect(field).toHaveCount(0)
  await waitFor(async () => (await selection(session))[0]?.note === 'shorter', "heading's note")
  await expect(overlay.locator('[data-pick-note-pill]')).toHaveText(['shorter'])
  expect(await turnCount(session)).toBe(turns)
  expect(tagsOf(await selection(session))).toEqual(['h1', 'button'])
})

async function freePort() {
  const probe = createServer()
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const { port } = probe.address() as AddressInfo
  await new Promise((resolve) => probe.close(resolve))
  return port
}

async function letOtherAgentsIn(session: GuiSession, port: number) {
  await session.chrome.evaluate(() => window.gui.openSettings('connect'))
  const find = () =>
    session.app
      .context()
      .pages()
      .find((page) => page.url().endsWith('/settings.html'))
  const settings = await waitFor(find, 'the Settings window', { timeout: 30_000 })
  await settings.waitForFunction(() => 'gui' in window)
  await settings.getByRole('switch', { name: 'Let other agents use Gui' }).click()
  await waitFor(
    () =>
      fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST' }).then(
        (reply) => reply.status === 401,
        () => false,
      ),
    'Gui listening for other agents',
  )
  await settings.close()
  return readFileSync(join(session.fixture.userData, 'outside-agents-token'), 'utf8').trim()
}

async function callTool(
  port: number,
  token: string,
  name: string,
  args: Record<string, unknown> = {},
) {
  const reply = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  })
  const { result } = (await reply.json()) as {
    result: { isError?: boolean; content: { text?: string }[] }
  }
  return {
    isError: result.isError === true,
    text: result.content.map((each) => each.text ?? '').join('\n'),
  }
}

test('an agent outside Gui waiting for feedback gets Return from a pick note, and the chat gets nothing', async ({
  launch,
}) => {
  const port = await freePort()
  const session = await launch({
    fixture: 'vite',
    env: { GUI_E2E_OUTSIDE_MCP_PORT: String(port) },
  })
  await useStandIn(session)
  await session.waitForPreview()
  const token = await letOtherAgentsIn(session, port)
  const turns = await turnCount(session)

  await session.startPicking()
  const overlay = await session.pickPage()
  await session.overlayGesture(centerOf(await session.viewBox('h1')))
  await waitFor(async () => (await selection(session)).length === 1, 'h1 picked')
  await overlay.locator('[data-pick-badge="1"]').click()
  const field = fieldOf(overlay)
  await expect(field).toHaveAttribute('data-pick-note-mode', 'note')

  // An outside agent starts waiting: the field becomes its feedback note.
  const waiting = callTool(port, token, 'gui_wait_for_feedback', { timeoutSeconds: 30 })
  await expect(field).toHaveAttribute('data-pick-note-mode', 'feedback')
  await expect(field).toHaveAttribute('aria-label', 'Note for selection 1')
  await expect(field).toContainText('Send')
  await expect(field).toContainText('Add more')
  await inputOf(overlay).fill('Ship it!')
  await inputOf(overlay).press('Enter')
  const feedback = await waiting
  expect(feedback.isError).toBe(false)
  expect(feedback.text).toContain("User's note (from the user, not the page): Ship it!")
  expect(feedback.text).toContain('Element: <h1>')

  await waitFor(async () => (await selection(session)).length === 0, 'the pick delivered')
  await expect(inputOf(overlay)).toHaveCount(0)
  expect(await turnCount(session)).toBe(turns)
  expect(await selecting(session)).toBe(true)
})
