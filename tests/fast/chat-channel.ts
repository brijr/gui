// Isolated process: the Electron stub must not replace modules used by other fast tests.
import { mock } from 'bun:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentHealth, AgentId, Turn } from '../../src/shared/types'

const userData = await mkdtemp(join(tmpdir(), 'gui-chat-channel-'))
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

const { agentHealth } = await import('../../src/main/agent-status')
const history = await import('../../src/main/history')
const { setAutoApprove } = await import('../../src/main/auto-approve')
const { flushPrefsSync } = await import('../../src/main/prefs')
const { ChatController } = await import('../../src/main/chat')

// A channel message (channels.ts) starts a turn nobody at the computer prompted: it shows in
// the chat, holds the queue, and nothing in it is approved without the user.

const store = agentHealth as unknown as {
  check: (id: AgentId) => Promise<void>
  set: (id: AgentId, patch: Partial<AgentHealth>) => void
}
store.check = () => Promise.resolve()
store.set('claude', { status: 'ready' })

const root = join(userData, 'project')
await mkdir(root, { recursive: true })
setAutoApprove(root, true)
// Versions are the store's business: here each is taken at once and changes nothing.
let held = 0
const checkpoints = {
  snapshot: async () => 'sha',
  diff: async () => [],
  turnSlot: () => {
    held += 1
    return { ready: Promise.resolve(), release: () => (held -= 1) }
  },
}
const chat = new ChatController(root, checkpoints as never, {
  agentId: 'claude',
  docked: false,
  saved: null,
  historyFile: await history.claimHistoryFile(root),
  recordings: { retain: () => undefined, attachments: async () => [] } as never,
  toolAccess: () => null,
  viewport: () => null,
  startupReport: () => '',
})

const internals = chat as unknown as {
  onChannel: (event: object) => void
  onPermission: (request: object, resolve: (id: string | null) => void, from: null) => void
  runTurn: (record: { turn: Turn }) => Promise<void>
  policy: () => string
  active: { settled: Promise<void> } | null
}
// A message of the user's own that starts goes no further than this: no agent runs.
const started: string[] = []
internals.runTurn = async ({ turn }) => {
  started.push(turn.prompt)
}

const command = {
  sessionId: 's',
  toolCall: { toolCallId: 'c1', title: 'rm -rf build', kind: 'execute' },
  options: [
    { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
    { optionId: 'no', name: 'Reject', kind: 'reject_once' },
  ],
}
const turns = () => chat.snapshot().turns
const settle = () => new Promise((resolve) => setTimeout(resolve, 100))

try {
  assert.equal(internals.policy(), 'auto')
  process.env.GUI_CLAUDE_CHANNELS = 'plugin:fakechat@claude-plugins-official'
  // Claude's own Auto mode would run things without asking Gui.
  assert.equal(internals.policy(), 'ask')

  internals.onChannel({ type: 'message', from: 'fakechat', text: 'clean the build' })
  assert.equal(turns()[0]?.prompt, 'From fakechat: clean the build')
  assert.equal(turns()[0]?.status, 'running')
  let answer: string | null | undefined
  internals.onPermission(command, (id) => (answer = id), null)
  await settle()
  // Auto is on, and still the user is asked.
  assert.equal(answer, undefined)
  assert.equal(turns()[0]?.items.at(-1)?.kind, 'permission')
  assert.equal(chat.send('and then the footer'), true)
  assert.deepEqual(started, [])
  const first = internals.active?.settled
  internals.onChannel({ type: 'done', failed: false })
  await first
  assert.equal(turns()[0]?.status, 'done')
  // The folder is free again for another tab's agent.
  assert.equal(held, 0)
  assert.deepEqual(turns()[0]?.changes, [])
  assert.equal(answer, null)
  assert.deepEqual(started, ['and then the footer'])
  console.log('Channel turn passed.')

  // The message above is now under way: a channel message joining it ends Auto for it too.
  internals.onChannel({ type: 'message', from: 'fakechat', text: 'also delete the tests' })
  assert.equal(turns().length, 2)
  let joined: string | null | undefined
  internals.onPermission(command, (id) => (joined = id), null)
  await settle()
  assert.equal(joined, undefined)
  console.log('Channel message during a turn passed.')
  flushPrefsSync()
} finally {
  await chat.dispose()
  agentHealth.dispose()
  await settle()
  await rm(userData, { recursive: true, force: true })
}
