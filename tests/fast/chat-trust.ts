// Isolated process: the Electron stub must not replace modules used by other fast tests.
import { mock } from 'bun:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ChatOptions } from '../../src/main/chat'

const userData = await mkdtemp(join(tmpdir(), 'gui-chat-trust-'))
class Stub extends EventEmitter {}
const noop = () => undefined
mock.module('electron', () => ({
  app: Object.assign(new Stub(), {
    isPackaged: false,
    getPath: () => userData,
    getAppPath: () => userData,
    getVersion: () => '0.0.0',
    whenReady: () => new Promise(noop),
  }),
  BrowserWindow: class extends Stub {
    static getAllWindows = () => []
    static getFocusedWindow = () => null
  },
  dialog: { showMessageBox: async () => ({ response: 1 }), showErrorBox: noop },
  shell: { openExternal: async () => undefined, showItemInFolder: noop },
  net: { fetch: async () => new Response('{}') },
  powerMonitor: new Stub(),
  powerSaveBlocker: {},
  autoUpdater: new Stub(),
  nativeImage: {
    createFromBuffer: () => ({}),
    createFromDataURL: () => ({}),
    createEmpty: () => ({}),
  },
  nativeTheme: Object.assign(new Stub(), { shouldUseDarkColors: false }),
  safeStorage: { isEncryptionAvailable: () => false },
  Menu: { buildFromTemplate: () => ({ popup: noop }) },
  clipboard: {},
  ipcMain: new Stub(),
  protocol: {},
  screen: {},
  session: {},
  systemPreferences: {},
  webContents: {},
  WebContentsView: class {},
  View: class {},
}))

const history = await import('../../src/main/history')
const { ChatController } = await import('../../src/main/chat')
const { trust, untrust } = await import('../../src/main/trust')
const { agentHealth } = await import('../../src/main/agent-status')
const { saveAgentSetting } = await import('../../src/main/prefs')

type Health = Partial<import('../../src/shared/types').AgentHealth>
const setAgent = (patch: Health) =>
  (agentHealth as unknown as { set: (id: string, patch: Health) => void }).set('claude', patch)
/** Long enough for a message that goes out to have started an agent */
const nothingMore = () => new Promise((resolve) => setTimeout(resolve, 100))

// A canvas Gui didn't make has no setup card, so its chat asks before a message starts the agent
// (chat.ts `confirmTrust`). A project's chat never asks: its card does.

let folders = 0
async function open(askTrust?: ChatOptions['askTrust']) {
  const root = join(userData, `folder-${++folders}`)
  await mkdir(root, { recursive: true })
  const file = await history.claimHistoryFile(root)
  const controller = new ChatController(root, { storeEarly: noop } as never, {
    agentId: 'claude',
    docked: false,
    saved: null,
    historyFile: file,
    recordings: { retain: noop, attachments: async () => [] } as never,
    toolAccess: () => null,
    viewport: () => null,
    startupReport: () => '',
    askTrust,
  })
  // Stands in for the agent: counts its starts, and fails before anything is spawned.
  const starts: string[] = []
  const inner = controller as unknown as { ensureAgent: () => Promise<never> }
  inner.ensureAgent = () => {
    starts.push(root)
    return Promise.reject(new Error('stand-in'))
  }
  const ended = () => new Promise<void>((resolve) => controller.once('turnEnd', () => resolve()))
  return {
    root,
    controller,
    ended,
    starts,
    turns: () => controller.snapshot().turns,
    meta: () => controller.snapshot().meta,
    async send(text: string) {
      const end = ended()
      assert.equal(controller.send(text), true)
      await end
    },
    async retry() {
      const end = ended()
      assert.equal(controller.retry(controller.snapshot().meta.retryTurnId ?? ''), true)
      await end
    },
    async close() {
      await controller.dispose()
      history.releaseHistoryFile(file)
    },
  }
}

const notices = (chat: Awaited<ReturnType<typeof open>>) =>
  chat
    .turns()
    .at(-1)
    ?.items.flatMap((item) => (item.kind === 'notice' ? [item.text] : []))

/** A canvas: no, then Retry and yes, then trusted, then revoked. */
{
  let asked = 0
  let answer = false
  const chat = await open(async () => {
    asked++
    if (answer) await trust(chat.root)
    return answer
  })
  await chat.send('Make it blue')
  assert.equal(asked, 1)
  assert.deepEqual(chat.starts, [])
  assert.equal(chat.turns()[0]?.status, 'cancelled')
  assert.deepEqual(notices(chat), [
    'Not started: you haven’t let your agent work in this canvas. Your next message asks again.',
  ])
  // Typing `/` looks for commands, and neither asks nor starts anything.
  await chat.controller.loadCommands()
  assert.equal(asked, 1)
  assert.deepEqual(chat.starts, [])

  // The message is kept: Retry sends it again, and the yes lets that same message through.
  answer = true
  await chat.retry()
  assert.equal(asked, 2)
  assert.equal(chat.turns()[1]?.prompt, 'Make it blue')
  assert.equal(chat.starts.length, 1)

  await chat.send('And bigger')
  assert.equal(asked, 2)
  assert.equal(chat.starts.length, 2)

  answer = false
  await untrust(chat.root)
  await chat.send('And red')
  assert.equal(asked, 3)
  assert.equal(chat.starts.length, 2)
  await chat.close()
}

/** Messages sent while the sheet is up wait behind it, and a no holds them back. */
{
  let decide: (yes: boolean) => void = noop
  const chat = await open(
    () =>
      new Promise<boolean>((resolve) => {
        decide = resolve
      }),
  )
  const end = new Promise<void>((resolve) => chat.controller.once('turnEnd', () => resolve()))
  assert.equal(chat.controller.send('First'), true)
  assert.equal(chat.controller.send('Second'), true)
  while (decide === noop) await new Promise((resolve) => setTimeout(resolve, 5))
  assert.deepEqual(chat.starts, [])
  decide(false)
  await end
  assert.deepEqual(
    chat.meta().queue.map((item) => item.prompt),
    ['Second'],
  )
  assert.equal(chat.meta().queuePauseReason, 'untrusted')
  assert.deepEqual(chat.starts, [])
  await chat.close()
}

/** A project: nothing asks, and its notice points at the card. */
{
  const chat = await open()
  await chat.send('Make it blue')
  assert.deepEqual(chat.starts, [])
  assert.deepEqual(notices(chat), ['Not started: agree to start this project first, on its card.'])
  const [refused] = chat.turns()
  const settled = async (does: () => unknown) => {
    const end = chat.ended()
    does()
    await end
  }
  // The agent getting ready isn't the user agreeing.
  setAgent({ status: 'signed-out' })
  let ends = 0
  chat.controller.on('turnEnd', () => ends++)
  setAgent({ status: 'ready' })
  await nothingMore()
  assert.equal(ends, 0)
  // Whatever says that they have, it's looked up again: no trust, no agent.
  await settled(() => chat.controller.agreed())
  assert.deepEqual(chat.starts, [])
  assert.deepEqual(notices(chat), ['Not started: agree to start this project first, on its card.'])
  // Trust alone doesn't send it either; the user's yes does, in its own place, and once.
  await trust(chat.root)
  await nothingMore()
  assert.deepEqual(chat.starts, [])
  await settled(() => chat.controller.agreed())
  assert.equal(chat.starts.length, 1)
  assert.deepEqual(
    chat.turns().map((turn) => [turn.id, turn.prompt, turn.status, turn.items]),
    [[refused?.id, 'Make it blue', 'error', []]],
  )
  chat.controller.agreed()
  await nothingMore()
  assert.equal(chat.starts.length, 1)
  await chat.close()
}

/** Once the user did anything else, it stays where it is, whenever they agree. */
const { now } = Date
type Chat = Awaited<ReturnType<typeof open>>
const kept: Record<string, (chat: Chat) => unknown> = {
  'a new chat was started': (chat) => chat.controller.reset(),
  'the project was closed': (chat) => chat.controller.dispose(),
  'the agent was turned off': () => setAgent({ enabled: false }),
  'another model was picked': () => saveAgentSetting('claude', 'model', 'other'),
  'ten minutes had passed': () => (Date.now = () => now() + 10 * 60_000 + 1),
}
for (const [what, meanwhile] of Object.entries(kept)) {
  const chat = await open()
  await chat.send('Make it blue')
  await meanwhile(chat)
  await trust(chat.root)
  chat.controller.agreed()
  await nothingMore()
  assert.deepEqual(chat.starts, [], what)
  Date.now = now
  setAgent({ enabled: true })
  await chat.close()
}

/** Stopped while Gui looked whether the folder is trusted, it isn't sent later. */
{
  const chat = await open()
  const end = chat.ended()
  chat.controller.send('Make it blue')
  chat.controller.cancel()
  await end
  await trust(chat.root)
  chat.controller.agreed()
  await nothingMore()
  assert.deepEqual(chat.starts, [])
  await chat.close()
}

/** Of two sent before the yes, the last goes: the user wrote it knowing the first hadn't. */
{
  const chat = await open()
  await chat.send('Make it blue')
  await chat.send('No, red')
  await trust(chat.root)
  const end = chat.ended()
  chat.controller.agreed()
  await end
  await nothingMore()
  assert.equal(chat.starts.length, 1)
  assert.deepEqual(
    chat.turns().map((turn) => [turn.prompt, turn.status]),
    [
      ['Make it blue', 'cancelled'],
      ['No, red', 'error'],
    ],
  )
  await chat.close()
}

await rm(userData, { recursive: true, force: true })
console.log('A canvas’s chat asks before its agent starts passed.')
process.exit(0)
