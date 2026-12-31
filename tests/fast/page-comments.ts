// Isolated process: the Electron stub must not replace modules used by other fast tests.
import { mock } from 'bun:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ContentBlock } from '@agentclientprotocol/sdk'
import type { AgentHealth, AgentId, ChatMeta, Picked, Turn } from '../../src/shared/types'

const userData = await mkdtemp(join(tmpdir(), 'gui-page-comments-'))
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
    createFromDataURL: () => ({ isEmpty: () => true }),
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
const { flushPrefsSync } = await import('../../src/main/prefs')
const { ChatController } = await import('../../src/main/chat')
const { SPOKEN_LINE } = await import('../../src/main/prompt')

// A comment typed at the page in Design mode goes into the chat as the message box's would:
// its words, a marker for each pick, the picks themselves, and the queue or steer as Settings
// says while the agent works.

/** The agent's state is the test's: nothing is checked or started. */
const store = agentHealth as unknown as {
  check: (id: AgentId) => Promise<void>
  set: (id: AgentId, patch: Partial<AgentHealth>) => void
}
store.check = () => Promise.resolve()

const pick = (id: string, tag: string, note?: string) =>
  ({
    kind: 'element',
    id,
    url: 'http://localhost:5173/',
    viewport: { width: 1280, height: 800 },
    tag,
    selector: `main > ${tag}`,
    text: 'Welcome',
    attributes: {},
    outerHTML: `<${tag}>Welcome</${tag}>`,
    rect: { x: 10, y: 20, width: 120, height: 40 },
    styles: {},
    componentStack: [],
    source: null,
    screenshot: null,
    ...(note ? { note } : {}),
  }) as unknown as Picked

interface Record {
  turn: Turn
  spoken?: boolean
}
interface Internals {
  runTurn: (record: Record, selection: Picked[]) => Promise<void>
  patchMeta: (patch: Partial<ChatMeta>) => void
  prompting: unknown
  records: Record[]
  queued: Map<string, { selection: Picked[]; spoken?: boolean }>
  lastSent: { payload: { spoken?: boolean } } | null
}

let projects = 0
/** A new chat in a project of its own; a turn that starts goes no further (no agent runs). */
async function open() {
  const root = join(userData, `project-${++projects}`)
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
  })
  const started: { record: Record; selection: Picked[] }[] = []
  const internals = controller as unknown as Internals
  internals.runTurn = async (record, selection) => {
    started.push({ record, selection })
  }
  return {
    chat: controller,
    internals,
    started,
    meta: () => controller.snapshot().meta,
    async close() {
      await controller.dispose()
      history.releaseHistoryFile(file)
    },
  }
}

/** The agent is on a reply that takes messages mid-turn; what it's sent there is kept. */
function replying(tab: Awaited<ReturnType<typeof open>>, whileWorking: 'queue' | 'steer') {
  const steered: ContentBlock[][] = []
  const record = tab.internals.records.at(-1)
  assert.ok(record, 'a turn under way')
  tab.internals.prompting = {
    record,
    agent: {
      agentId: 'claude',
      steer: async (blocks: ContentBlock[]) => {
        steered.push(blocks)
        return 'injected'
      },
    },
    info: { supportsSteering: true, supportsImages: false },
  }
  tab.internals.patchMeta({ canSteer: true, whileWorking })
  return steered
}

const said = (blocks: ContentBlock[]) =>
  blocks.flatMap((block) => (block.type === 'text' ? [block.text] : []))

try {
  store.set('claude', { status: 'ready' })

  {
    const tab = await open()
    tab.chat.setSelection([pick('p1', 'h1'), pick('p2', 'button', 'make it rounder')])
    // Nothing to say: nothing goes, and the picks stay.
    assert.equal(tab.chat.sendComment('  \n '), false)
    assert.equal(tab.started.length, 0)
    assert.equal(tab.chat.sendComment('  make the heading shorter \n'), true)
    // The words, after a marker for each pick in order, as the message box writes them.
    const [first] = tab.started
    assert.equal(first?.record.turn.prompt, '[Selection 1] [Selection 2] make the heading shorter')
    assert.deepEqual(
      first?.selection.map((picked) => [picked.id, picked.note]),
      [
        ['p1', undefined],
        ['p2', 'make it rounder'],
      ],
    )
    assert.deepEqual(
      first?.record.turn.context.map((picked) => picked.id),
      ['p1', 'p2'],
    )
    // The picks went with it, as their markers go from the message box.
    assert.deepEqual(tab.meta().selection, [])
    assert.equal(first?.record.spoken, undefined)
    await tab.close()
    console.log('A comment goes with its picks passed.')
  }

  {
    // How the pick looked, in full, is there for the turn's before and after, and let go then.
    const tab = await open()
    const screenshot = 'data:image/png;base64,AAAA'
    const looked = { ...pick('p1', 'h1'), screenshot, crop: {} } as unknown as Picked
    tab.chat.setSelection([looked])
    assert.equal(tab.chat.sendComment('make it bigger'), true)
    const id = tab.started[0]?.record.turn.id ?? ''
    assert.equal(tab.chat.takeBefore(id), screenshot)
    assert.equal(tab.chat.takeBefore(id), null)
    assert.equal(tab.chat.takeBefore('another'), null)
    assert.ok(!JSON.stringify(tab.chat.snapshot()).includes('AAAA'))
    await tab.close()
    console.log('The picture from before the turn passed.')
  }

  {
    const tab = await open()
    tab.chat.setSelection([pick('p1', 'h1')])
    assert.equal(tab.chat.sendComment('make it bigger', { spoken: true }), true)
    assert.equal(tab.started[0]?.record.spoken, true)
    // Retry sends it again as it was: said aloud.
    assert.equal(tab.internals.lastSent?.payload.spoken, true)

    // The agent is busy and Enter queues: it waits, with its picks and that it was said aloud.
    tab.chat.setSelection([pick('p2', 'button')])
    const steered = replying(tab, 'queue')
    assert.equal(tab.chat.sendComment('and this one blue', { spoken: true }), true)
    assert.equal(steered.length, 0)
    const [queued] = tab.meta().queue
    assert.equal(queued?.prompt, '[Selection 1] and this one blue')
    assert.deepEqual(
      queued?.context.map((picked) => picked.id),
      ['p2'],
    )
    assert.equal(tab.internals.queued.get(queued?.id ?? '')?.spoken, true)
    assert.deepEqual(tab.meta().selection, [])

    // ⌘↩ does the other: into the reply under way, saying it was said aloud.
    tab.chat.setSelection([pick('p3', 'a')])
    assert.equal(tab.chat.sendComment('underline it', { other: true, spoken: true }), true)
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(steered.length, 1)
    const words = said(steered[0] ?? [])
    assert.ok(words.includes('[Selection 1] underline it'))
    assert.equal(words[words.indexOf('[Selection 1] underline it') - 1], SPOKEN_LINE)
    assert.equal(tab.meta().queue.length, 1)
    assert.deepEqual(tab.meta().selection, [])
    await tab.close()
    console.log('A comment said aloud, queued and steered, passed.')
  }

  {
    const tab = await open()
    tab.chat.sendComment('first')
    // Enter steers: it goes into the reply; ⌘↩ queues it.
    const steered = replying(tab, 'steer')
    assert.equal(tab.chat.sendComment('tighter spacing'), true)
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(steered.length, 1)
    assert.ok(said(steered[0] ?? []).includes('tighter spacing'))
    assert.ok(!said(steered[0] ?? []).includes(SPOKEN_LINE))
    assert.equal(tab.chat.sendComment('then the footer', { other: true }), true)
    assert.equal(steered.length, 1)
    assert.deepEqual(
      tab.meta().queue.map((message) => message.prompt),
      ['then the footer'],
    )
    await tab.close()
    console.log('Steer as Settings says, and the other with Cmd+Return, passed.')
  }

  {
    // Signed out: it waits for sign-in, as a message from the box would.
    store.set('claude', { status: 'signed-out' })
    const tab = await open()
    tab.chat.setSelection([pick('p1', 'h1')])
    assert.equal(tab.chat.sendComment('shorter'), true)
    assert.equal(tab.started.length, 0)
    assert.deepEqual(
      tab.meta().queue.map((message) => message.prompt),
      ['[Selection 1] shorter'],
    )
    assert.equal(tab.meta().queuePauseReason, 'setup')
    assert.deepEqual(tab.meta().selection, [])
    await tab.close()
    console.log('A comment waits while the agent needs setting up passed.')
  }
  flushPrefsSync()
} finally {
  agentHealth.dispose()
  await new Promise((resolve) => setTimeout(resolve, 100))
  await rm(userData, { recursive: true, force: true })
}
