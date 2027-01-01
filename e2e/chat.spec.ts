import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type AgentId, CUSTOM_AGENT_PREFIX } from '../src/shared/types'
import { electronExecutable, sleep, TAKES_FOCUS, takesFocus, waitFor } from './helpers/env'
import { gitStatus } from './helpers/fixtures'
import { useStartingAgent } from './helpers/starting-agent'
import { expect, test } from './helpers/test'

/** Runs in the chat page: two sends back to back, so the first is still starting. */
function sendTwice() {
  const first = window.gui.send('Make the counter button red.')
  const second = window.gui.send('A second message while the first is running.')
  return Promise.all([first, second])
}

// No agent login is needed: both cancels land while the agent, a stand-in, is still starting.
test('busy chat queues sends and a cancelled start leaves no trace', async ({ launch }) => {
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  await useStartingAgent(session)
  // The project is trusted, so no agent trust prompt may appear; one would be declined here.
  await session.declineConsentDialogs()
  const { root } = session.fixture

  // One turn at a time: the second message waits in the queue instead of interleaving.
  const accepted = await session.chat.evaluate(sendTwice)
  expect.soft(accepted).toEqual([true, true])

  // Stopping during startup is a cancel, not an agent error, and nothing was written.
  await session.chat.evaluate(() => window.gui.cancel())
  const first = await session.waitForTurn(0, 30_000)
  expect(first.turn.status).toBe('cancelled')
  expect(first.turn.error).toBeNull()
  expect(first.meta.status).not.toBe('error')
  expect(first.meta.error).toBeNull()
  expect(gitStatus(root)).toBe('')

  // Stopping pauses the queue: the waiting message stays put rather than starting on its own.
  const meta = () => session.chat.evaluate(() => window.gui.getChat().then((chat) => chat.meta))
  await expect.poll(async () => (await meta()).queuePaused).toBe(true)
  const { queue } = await meta()
  expect(queue.map((message) => message.prompt)).toEqual([
    'A second message while the first is running.',
  ])
  await session.chat.evaluate((id) => window.gui.removeQueued(id), queue[0]?.id ?? '')
  await expect.poll(async () => (await meta()).queue.length).toBe(0)

  // The busy lock is released by the cancel; otherwise the chat would be stuck for good.
  const again = await session.chat.evaluate(() => window.gui.send('Try once more.'))
  expect(again).toBe(true)
  await session.chat.evaluate(() => window.gui.cancel())
  const second = await session.waitForTurn(1, 30_000)
  expect(second.turn.status).toBe('cancelled')
  expect(gitStatus(root)).toBe('')
  expect(await session.consentPrompts()).toEqual([])
})

// Main can decline a message (the project closing as it's sent, a clip that's gone): the
// message box says so, and keeps the draft to send again.
test('a message Gui could not send stays in the message box, with a notice', async ({ launch }) => {
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  // Every message is declined, so nothing reaches an agent.
  await session.app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler('chat:send')
    ipcMain.handle('chat:send', () => false)
  })
  const box = session.chat.getByRole('textbox')
  await box.fill('Make the counter button red.')
  await box.press('Enter')
  await expect(session.chat.getByRole('status').filter({ hasText: 'send' })).toHaveText(
    'Gui couldn’t send that message. Try again.',
  )
  await expect(box).toHaveText('Make the counter button red.')
  expect((await session.chatSnapshot()).turns).toEqual([])
})

// The message box can be in sight a moment before its chat is there: in a window that opens on a
// project, or once another tab was looked at meanwhile. What's sent then goes out once it is.
test('a message sent while the project opens goes out once its chat is there', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite', open: 'recent', prefs: { agentId: 'jcode' } })
  const { app, chat, chrome } = session
  const health = async () =>
    (await session.state()).agents.find((agent) => agent.id === 'jcode')?.status
  await waitFor(async () => (await health()) === 'not-installed', 'the look for agents')
  // The opening stops at Gui's own tools server, its last step before the chat.
  await app.evaluate(() => {
    const { Server } = process.getBuiltinModule('node:net')
    const listen = Server.prototype.listen
    const held = globalThis as unknown as { guiOpening?: () => void }
    Server.prototype.listen = function (this: unknown, ...args: unknown[]) {
      held.guiOpening = () => Reflect.apply(listen, this, args)
      Server.prototype.listen = listen
      return this
    } as typeof listen
  })
  await chrome.evaluate((root) => window.gui.openRecent(root), session.fixture.root)
  await waitFor(() => app.evaluate(() => 'guiOpening' in globalThis), 'the opening to be held')
  const box = chat.getByRole('textbox', { name: /^Message / })
  await box.fill('Make the counter button red.')
  await box.press('Enter')
  await sleep(500)
  await expect(chat.getByText('Gui couldn’t send that message.')).toHaveCount(0)
  await expect(box).toHaveText('Make the counter button red.')
  await app.evaluate(() => (globalThis as unknown as { guiOpening: () => void }).guiOpening())

  // It waits for its agent as any message does: this one isn't installed.
  const queued = async () => (await session.chatSnapshot()).meta.queue.map(({ prompt }) => prompt)
  await expect.poll(queued).toEqual(['Make the counter button red.'])
  await expect(box).toHaveText('')
})

// Hot reload that falls back to a full reload (an agent's edit, mid-turn) loads a new document
// in the preview, which takes the keyboard from the chat's message box as it goes.
test('a full reload of the preview leaves the keyboard in the message box', async ({ launch }) => {
  test.skip(takesFocus, TAKES_FOCUS)
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  // Design mode stays on after the pick, as it does while you write about what you picked.
  await session.pickElement('button')
  expect((await session.state()).preview.selecting).toBe(true)
  const keyboard = () =>
    session.app.evaluate(({ BrowserWindow, webContents }) => ({
      window: BrowserWindow.getAllWindows()[0]?.isFocused() ?? false,
      chat: webContents
        .getAllWebContents()
        .some((wc) => wc.getURL().endsWith('chat.html') && wc.isFocused()),
    }))
  // The keyboard only goes anywhere in the key window; the pick gave it to the chat.
  await session.bringToFront()
  await session.app.evaluate(({ webContents }) => {
    webContents
      .getAllWebContents()
      .find((wc) => wc.getURL().endsWith('chat.html'))
      ?.focus()
  })
  await waitFor(async () => (await keyboard()).chat, 'the chat to have the keyboard')
  const box = session.chat.getByRole('textbox')
  await expect(box).toBeFocused()
  await session.chat.keyboard.type('Make it ')
  expect(await keyboard()).toEqual({ window: true, chat: true })

  const preview = await session.previewPage()
  await preview.evaluate(() => location.reload())
  await preview.waitForLoadState('load')
  await sleep(500)
  expect(await keyboard()).toEqual({ window: true, chat: true })
  await session.chat.keyboard.type('red')
  await expect(box).toHaveText('1Button Make it red')
})

test('hovering a finished turn reveals Copy reply in the turn gap without adding height', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite', prefs: { chatSidebar: true } })
  const agentId: AgentId = `${CUSTOM_AGENT_PREFIX}CopyCheck`
  const reply = 'Run `bun run build` and inspect `out/`.\n\nNo source files were changed.'
  const script = join(session.fixture.base, 'copy-check-agent.cjs')
  writeFileSync(
    script,
    [
      `const REPLY = ${JSON.stringify(reply)}`,
      "const write = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n')",
      'const handle = ({ id, method, params }) => {',
      '  if (method === undefined || id === undefined) return',
      "  if (method === 'initialize')",
      '    return write({ id, result: { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } }, authMethods: [] } })',
      "  if (method === 'session/new') return write({ id, result: { sessionId: 's-' + process.pid } })",
      "  if (method === 'session/prompt') {",
      "    write({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: REPLY } } } })",
      "    return write({ id, result: { stopReason: 'end_turn' } })",
      '  }',
      "  write({ id, error: { code: -32601, message: 'Method not found' } })",
      '}',
      "let buf = ''",
      "process.stdin.setEncoding('utf8')",
      "process.stdin.on('data', (c) => {",
      '  buf += c',
      "  for (let i = buf.indexOf('\\n'); i !== -1; i = buf.indexOf('\\n')) {",
      '    const line = buf.slice(0, i).trim()',
      '    buf = buf.slice(i + 1)',
      '    if (line) handle(JSON.parse(line))',
      '  }',
      '})',
    ].join('\n'),
  )
  writeFileSync(
    join(session.fixture.userData, 'agents.json'),
    JSON.stringify({
      CopyCheck: {
        command: electronExecutable(),
        args: [script],
        env: { ELECTRON_RUN_AS_NODE: '1' },
      },
    }),
  )
  await session.chrome.evaluate(() => window.gui.checkAgents())
  await waitFor(
    async () => (await session.state()).agents.some((a) => a.id === agentId),
    'stand-in agent listed',
  )
  await session.chrome.evaluate((id) => window.gui.setAgent(id), agentId)
  await waitFor(
    async () => (await session.chatSnapshot()).meta.agentId === agentId,
    'stand-in agent selected',
  )
  await session.waitForPreview()

  await session.chat.evaluate(() => window.gui.send('How do I check the bundle?'))
  const done = await session.waitForTurn(0)
  expect(done.turn.status).toBe('done')

  const turnRow = session.chat.locator('[data-turn-row]').first()
  const copy = turnRow.getByRole('button', { name: 'Copy reply' })
  const copyBar = copy.locator('..')
  // Hidden at rest and parked below the turn row's bottom edge (inside TURN_GAP), adding 0px height.
  const restBox = await turnRow.boundingBox()
  const copyBox = await copy.boundingBox()
  if (!restBox || !copyBox) throw new Error('expected turn and copy bounding boxes')
  expect(copyBox.y).toBeGreaterThanOrEqual(restBox.y + restBox.height)
  await expect(copyBar).toHaveCSS('opacity', '0')

  await turnRow.hover()
  await expect(copyBar).toHaveCSS('opacity', '1')
  const hoverBox = await turnRow.boundingBox()
  expect(hoverBox?.height).toBe(restBox.height)

  await copy.click()
  await expect(copy).toHaveText('Copied')
  await expect(copy).toHaveAttribute('title', 'Copied')
  const copied = await session.app.evaluate(({ clipboard }) => clipboard.readText())
  expect(copied).toBe(reply)
})
