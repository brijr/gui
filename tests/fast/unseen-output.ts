// Isolated process: the Electron stub must not replace modules used by other fast tests.
import { mock } from 'bun:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ChatTurnUpdate } from '../../src/shared/chat-transport'
import type { Turn, TurnItem } from '../../src/shared/types'

const userData = await mkdtemp(join(tmpdir(), 'gui-unseen-output-'))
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
const { agentHealth } = await import('../../src/main/agent-status')
const { ChatController } = await import('../../src/main/chat')

// What a running command prints isn't in the chat: updates that carry only that go no further
// than main, while each one that changes a step still reaches the window and the saved chat.

const root = join(userData, 'project')
await mkdir(root, { recursive: true })
const file = await history.claimHistoryFile(root)
const chat = new ChatController(root, { storeEarly: noop } as never, {
  agentId: 'codex',
  docked: false,
  saved: null,
  historyFile: file,
  recordings: { retain: noop, attachments: async () => [] } as never,
  toolAccess: () => null,
  viewport: () => null,
  startupReport: () => '',
})

const turn: Turn = {
  id: 'turn-1',
  index: 0,
  prompt: 'Build it',
  context: [],
  items: [],
  status: 'running',
  error: null,
  reverted: false,
  startedAt: 1,
  endedAt: null,
  changes: null,
}
const record = { turn, before: null, after: null }
const internals = chat as unknown as {
  records: unknown[]
  active: unknown
  emitTimers: Map<string, unknown>
  history: { changed(): void }
  onUpdate(update: unknown, from: string | null): void
  flushTurn(record: unknown): void
}
internals.records.push(record)
internals.active = record
const sent: ChatTurnUpdate[] = []
let saves = 0
chat.on('turnUpdate', (update) => sent.push(update))
internals.history.changed = () => {
  saves++
}

/** Whether an update of the agent's is on its way to the window; if so, it goes now. */
function shows(update: Record<string, unknown>, from: string | null = null) {
  internals.onUpdate({ toolCallId: 'build', sessionUpdate: 'tool_call_update', ...update }, from)
  const scheduled = internals.emitTimers.size > 0
  if (scheduled) internals.flushTurn(record)
  return scheduled
}
const step = (id = 'build') =>
  turn.items.find((item) => item.id === id) as Extract<TurnItem, { kind: 'tool' }>

try {
  const started = { title: 'npm run build', kind: 'execute', status: 'in_progress' }
  assert.equal(shows({ sessionUpdate: 'tool_call', ...started }), true)
  assert.equal(sent.length, 1)
  assert.equal(saves, 1)

  // Everything a command's output comes as.
  const text = { type: 'content', content: { type: 'text', text: 'built a.js' } }
  const unseen: Record<string, unknown>[] = [
    { _meta: { terminal_output_delta: { data: 'built a.js\n', terminal_id: 'build' } } },
    { content: [text] },
    { content: [{ type: 'terminal', terminalId: 'build' }] },
    { content: [{ type: 'diff', path: join(root, 'a.js'), oldText: 'a', newText: 'b' }] },
    { rawOutput: { output: 'built a.js' }, rawInput: { command: 'npm run build' } },
    { title: null, kind: null, status: null, locations: null },
    // Some agents say what the step already is again with each piece.
    { ...started, content: [text] },
  ]
  for (const update of unseen) assert.equal(shows(update), false, JSON.stringify(update))
  for (let i = 0; i < 1000; i++) shows(unseen[0] ?? {})
  assert.equal(sent.length, 1)
  assert.equal(saves, 1)

  // Output that comes with something the chat shows still brings it.
  assert.equal(shows({ title: 'npm run build:web', content: [text] }), true)
  assert.equal(step().title, 'npm run build:web')
  assert.equal(shows({ kind: 'edit' }), true)
  assert.equal(step().toolKind, 'edit')
  assert.equal(shows({ locations: [{ path: join(root, 'a.js'), line: 3 }] }), true)
  assert.deepEqual(step().locations, ['a.js:3'])
  assert.equal(shows({ locations: [{ path: join(root, 'a.js'), line: 3 }] }), false)
  assert.equal(shows({ locations: [] }), true)
  assert.deepEqual(step().locations, [])
  assert.equal(step().endedAt, null)
  assert.equal(shows({ status: 'completed', rawOutput: 'done' }), true)
  assert.equal(step().status, 'completed')
  assert.notEqual(step().endedAt, null)
  assert.equal(shows({ _meta: { terminal_exit: { exit_code: 0 } } }), false)
  assert.equal(sent.length, 6)
  assert.equal(saves, 6)

  // A subagent's steps go the same way.
  const theirs = { toolCallId: 'theirs' }
  shows({ sessionUpdate: 'tool_call', ...started, ...theirs }, 'sub')
  assert.equal(shows({ ...unseen[0], ...theirs }, 'sub'), false)
  assert.equal(shows({ status: 'failed', ...theirs }, 'sub'), true)
  assert.equal(step('theirs').status, 'failed')
  console.log('Unseen output passed.')
} finally {
  internals.active = null
  await chat.dispose()
  history.releaseHistoryFile(file)
  agentHealth.dispose()
  await rm(userData, { recursive: true, force: true })
}
