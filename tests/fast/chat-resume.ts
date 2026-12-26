// Isolated process: the Electron stub must not replace modules used by other fast tests.
import { mock } from 'bun:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { SavedChat } from '../../src/main/history'
import type { AgentHealth, AgentId, Picked, Turn } from '../../src/shared/types'

const userData = await mkdtemp(join(tmpdir(), 'gui-chat-resume-'))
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
const { serializeHistory } = await import('../../src/main/history-format')
const { tailFile } = await import('../../src/main/history-summary')
const { agentHealth } = await import('../../src/main/agent-status')
const { flushPrefsSync } = await import('../../src/main/prefs')
const { ChatController } = await import('../../src/main/chat')
const { RESUME_PROMPT } = await import('../../src/main/prompt')

// Gui closed while the agent worked on a message: reopened, the chat offers to finish it
// (Resume), as a message of Gui's own that follows up on that turn.

/** The agent's state is the test's: nothing is checked or started. */
const store = agentHealth as unknown as {
  check: (id: AgentId) => Promise<void>
  set: (id: AgentId, patch: Partial<AgentHealth>) => void
}
store.check = () => Promise.resolve()

const CUT = 'turn-2'

/** As the file was when Gui closed: the second turn under way, a message waiting behind it. */
function closedMidReply(): SavedChat {
  return {
    version: 1,
    id: 'cccccccc-0000-4000-8000-000000000003',
    createdAt: 1,
    agentId: 'claude',
    sessionId: 'ses_old',
    checkpoints: { [CUT]: { before: 'before-sha', after: null } },
    redo: null,
    turns: [
      {
        id: 'turn-1',
        index: 0,
        prompt: 'Make the header sticky',
        context: [],
        items: [],
        status: 'done',
        error: null,
        reverted: false,
        startedAt: 1,
        endedAt: 2,
        changes: [],
      },
      {
        id: CUT,
        index: 1,
        prompt: 'Now make it blue',
        context: [],
        items: [{ id: 'reply', kind: 'text', text: 'Changing the header color.' }],
        status: 'running',
        error: null,
        reverted: false,
        startedAt: 3,
        endedAt: null,
        changes: null,
      },
    ],
    queue: [
      {
        message: {
          id: 'dddddddd-0000-4000-8000-000000000004',
          prompt: 'And the footer too',
          context: [],
          attachments: [],
          recordings: [],
        },
        images: [],
        selection: [],
        viewport: null,
      },
    ],
  }
}

/** What the user has picked for their next message meanwhile. */
const button = {
  kind: 'element',
  id: 'p1',
  url: 'http://localhost:5173/',
  viewport: { width: 1280, height: 800 },
  tag: 'button',
  selector: 'main > button',
  text: 'Buy now',
  attributes: {},
  outerHTML: '<button>Buy now</button>',
  rect: { x: 10, y: 20, width: 120, height: 40 },
  styles: {},
  componentStack: [],
  source: null,
  screenshot: null,
} as unknown as Picked

let projects = 0
/** Reopens the chat from its file, as Gui does at launch. */
async function reopen(saved = closedMidReply()) {
  const root = join(userData, `project-${++projects}`)
  await mkdir(root, { recursive: true })
  const file = await history.claimHistoryFile(root)
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, serializeHistory(saved))
  const controller = new ChatController(root, { storeEarly: noop } as never, {
    agentId: 'claude',
    docked: false,
    saved: await history.loadHistory(file),
    historyFile: file,
    recordings: { retain: noop, attachments: async () => [] } as never,
    toolAccess: () => null,
    viewport: () => null,
    startupReport: () => '',
  })
  // A turn that starts goes no further than this: no agent runs.
  const started: Turn[] = []
  const internals = controller as unknown as {
    runTurn: (record: { turn: Turn }) => Promise<void>
    onUpdate: (update: unknown, agent: null) => void
    history: { save: () => void; task: Promise<void> | null }
  }
  internals.runTurn = async ({ turn }) => {
    started.push(turn)
  }
  return {
    file,
    chat: controller,
    started,
    /** The agent says `text`, and the chat is saved. */
    async says(text: string) {
      const content = { type: 'text', text }
      internals.onUpdate({ sessionUpdate: 'agent_message_chunk', content }, null)
      internals.history.save()
      await internals.history.task
    },
    meta: () => controller.snapshot().meta,
    turns: () => controller.snapshot().turns,
    async close() {
      await controller.dispose()
      history.releaseHistoryFile(file)
    },
  }
}

const FOLLOW_UP = { turnId: CUT, number: 2, prompt: 'Now make it blue' }

try {
  {
    store.set('claude', { status: 'ready' })
    const tab = await reopen()
    // The turn Gui closing cut short is the one to finish; the message behind it still waits.
    assert.equal(tab.meta().resumeTurnId, CUT)
    assert.equal(tab.turns()[1]?.status, 'cancelled')
    assert.equal(tab.turns()[1]?.interrupted, true)
    assert.equal(tab.meta().queuePauseReason, 'restored')
    tab.chat.setSelection([button])
    assert.equal(tab.chat.resume('turn-1'), false)
    assert.equal(tab.chat.resume(CUT), true)
    // A turn of Gui's words, following up on that one, without what's picked now.
    assert.deepEqual(
      tab.started.map((turn) => turn.prompt),
      [RESUME_PROMPT],
    )
    const resumed = tab.turns()[2]
    assert.equal(resumed?.prompt, RESUME_PROMPT)
    assert.deepEqual(resumed?.followUp, FOLLOW_UP)
    assert.deepEqual(resumed?.context, [])
    assert.deepEqual(
      tab.meta().selection.map((picked) => picked.id),
      ['p1'],
    )
    // Offered once; the message that waited goes when this one is done.
    assert.equal(tab.meta().resumeTurnId, null)
    assert.equal(tab.meta().queuePaused, false)
    assert.deepEqual(
      tab.meta().queue.map((message) => message.prompt),
      ['And the footer too'],
    )
    assert.equal(tab.chat.resume(CUT), false)
    await tab.close()
    console.log('Resume passed.')
  }

  {
    // Signed out since: it waits for sign-in at the front of the queue, as a message would.
    store.set('claude', { status: 'signed-out' })
    const tab = await reopen()
    assert.equal(tab.meta().resumeTurnId, CUT)
    tab.chat.setSelection([button])
    assert.equal(tab.chat.resume(CUT), true)
    assert.deepEqual(tab.started, [])
    assert.deepEqual(
      tab.meta().queue.map((message) => message.prompt),
      [RESUME_PROMPT, 'And the footer too'],
    )
    assert.deepEqual(tab.meta().queue[0]?.followUp, FOLLOW_UP)
    assert.deepEqual(tab.meta().queue[0]?.context, [])
    assert.equal(tab.meta().queuePauseReason, 'setup')
    assert.equal(tab.meta().resumeTurnId, null)
    assert.deepEqual(
      tab.meta().selection.map((picked) => picked.id),
      ['p1'],
    )
    await tab.close()
    console.log('Resume while the agent needs setting up passed.')
  }

  {
    // While the reply streams, a big chat's own file stays as it is: nothing else in the chat
    // looks changed from one save to the next, or each would write all of it.
    store.set('claude', { status: 'ready' })
    const big = closedMidReply()
    big.turns[0].prompt = 'x'.repeat(1_000_000)
    const tab = await reopen(big)
    assert.equal(tab.chat.resume(CUT), true)
    await tab.says('Picking up')
    const { ino } = await stat(tab.file)
    await tab.says(' where it stopped.')
    await tab.says(' Done.')
    assert.equal((await stat(tab.file)).ino, ino)
    const [reply] = JSON.parse(await readFile(tailFile(tab.file), 'utf8')).items
    assert.equal(reply.text, 'Picking up where it stopped. Done.')
    // Closed mid-reply, all of it is in the chat's file again.
    await tab.close()
    await assert.rejects(stat(tailFile(tab.file)))
    const saved = await history.loadHistory(tab.file)
    assert.equal(JSON.stringify(saved?.turns[2]?.items), JSON.stringify([reply]))
    console.log('Saving a streaming reply passed.')
  }
  flushPrefsSync()
} finally {
  agentHealth.dispose()
  await new Promise((resolve) => setTimeout(resolve, 100))
  await rm(userData, { recursive: true, force: true })
}
