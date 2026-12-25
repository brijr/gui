// Isolated process: the Electron stub must not replace modules used by other fast tests.
import { mock } from 'bun:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { SavedChat } from '../../src/main/history'
import type { AgentHealth, AgentId } from '../../src/shared/types'
import type { FakePlan } from '../fixtures/fake-acp-agent'

const userData = await mkdtemp(join(tmpdir(), 'gui-chat-early-'))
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

const log = join(userData, 'log')
const planFile = join(userData, 'plan')
const agent = {
  command: process.execPath,
  args: [join(import.meta.dirname, '..', 'fixtures', 'fake-acp-agent.ts')],
  env: { FAKE_LOG: log, FAKE_PLAN: planFile },
}
await writeFile(join(userData, 'agents.json'), JSON.stringify({ Fake: agent, Other: agent }))

/** The early agent's time to live is stood in for, so a test can let it pass. */
const UNSENT_AGENT_MS = 15 * 60_000
let expire: () => void = noop
const realSetTimeout = globalThis.setTimeout
globalThis.setTimeout = ((run: () => void, ms?: number, ...rest: unknown[]) => {
  if (ms === UNSENT_AGENT_MS) expire = run
  return realSetTimeout(run, ms, ...(rest as []))
}) as typeof setTimeout

const history = await import('../../src/main/history')
const { agentHealth } = await import('../../src/main/agent-status')
const { ChatController } = await import('../../src/main/chat')
const { trust } = await import('../../src/main/trust')

const FAKE = 'custom:Fake' as AgentId
const OTHER = 'custom:Other' as AgentId
const store = agentHealth as unknown as {
  check: (id: AgentId) => Promise<void>
  set: (id: AgentId, patch: Partial<AgentHealth>) => void
}
store.check = () => Promise.resolve()
await agentHealth.rescan()
store.set(FAKE, { status: 'ready' })
store.set(OTHER, { status: 'ready' })

async function until(what: string, holds: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 1000; i++) {
    if (await holds()) return
    await sleep(5)
  }
  assert.fail(`Never happened: ${what}`)
}

let folders = 0
async function open({
  plan = {},
  trusted = true,
  saved = null,
}: {
  plan?: FakePlan
  trusted?: boolean
  saved?: SavedChat | null
} = {}) {
  const root = join(userData, `folder-${++folders}`)
  await mkdir(root, { recursive: true })
  if (trusted) await trust(root)
  await writeFile(log, '')
  await writeFile(planFile, JSON.stringify(plan))
  expire = noop
  const file = await history.claimHistoryFile(root)
  const checkpoints = {
    snapshot: async () => 'a'.repeat(40),
    diff: async () => [],
    turnSlot: () => ({ ready: Promise.resolve(), release: noop }),
  }
  const chat = new ChatController(root, checkpoints as never, {
    agentId: FAKE,
    docked: false,
    saved,
    historyFile: file,
    recordings: { retain: noop, attachments: async () => [] } as never,
    toolAccess: () => null,
    viewport: () => null,
    startupReport: () => '',
  })
  const statuses: string[] = []
  chat.on('meta', (meta) => {
    if (statuses.at(-1) !== meta.status) statuses.push(meta.status)
  })
  const inner = chat as unknown as {
    warming: Promise<boolean> | null
    savedChat(): SavedChat
  }
  const steps = async () => (await readFile(log, 'utf8')).split('\n').filter(Boolean)
  const count = async (step: string) =>
    (await steps()).filter((line) => line.startsWith(`${step} `)).length
  return {
    chat,
    statuses,
    steps,
    count,
    warmed: async () => (await inner.warming) ?? false,
    warming: () => inner.warming,
    savedChat: () => inner.savedChat(),
    pids: async () => [...new Set((await steps()).map((line) => Number(line.split(' ')[1])))],
    async send(text = 'Make it blue') {
      const end = new Promise<void>((resolve) => chat.once('turnEnd', () => resolve()))
      assert.equal(chat.send(text), true)
      await end
      return chat.snapshot().turns.at(-1)
    },
    /** Closes the chat; nothing it started may be left running. */
    async close() {
      await chat.dispose()
      history.releaseHistoryFile(file)
      for (const pid of await this.pids()) await until(`${pid} ended`, () => !alive(pid))
    },
  }
}

function alive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const notices = (chat: Awaited<ReturnType<typeof open>>) =>
  chat.chat
    .snapshot()
    .turns.flatMap((turn) => turn.items)
    .flatMap((item) => (item.kind === 'notice' ? [item.text] : []))

/** The agent starts with the draft, is sent nothing until Send, and is the one Send uses. */
{
  const chat = await open()
  chat.chat.draftBegan()
  chat.chat.draftBegan()
  assert.equal(await chat.warmed(), true)
  chat.chat.draftBegan()
  assert.equal(await chat.count('start'), 1)
  assert.equal(await chat.count('new'), 1)
  assert.equal(await chat.count('prompt'), 0)
  assert.equal((await chat.send())?.status, 'done')
  assert.equal((await chat.send('And bigger'))?.status, 'done')
  assert.equal(await chat.count('start'), 1)
  assert.equal(await chat.count('new'), 1)
  assert.equal(await chat.count('prompt'), 2)
  // In use, it stays however long ago it was started.
  expire()
  assert.equal(await chat.count('start'), 1)
  assert.equal(chat.chat.meta.status, 'ready')
  assert.deepEqual(notices(chat), [])
  await chat.close()
}

/** Sent while the agent is still starting: the message waits for that one. */
{
  const chat = await open({ plan: { startMs: 150 } })
  chat.chat.draftBegan()
  await until('the agent started', async () => (await chat.count('start')) === 1)
  assert.equal((await chat.send())?.status, 'done')
  assert.equal(await chat.count('start'), 1)
  assert.equal(await chat.count('prompt'), 1)
  await chat.close()
}

/** Sent at once, before the early start got anywhere: still one. */
{
  const chat = await open()
  chat.chat.draftBegan()
  assert.equal((await chat.send())?.status, 'done')
  assert.equal(await chat.count('start'), 1)
  await chat.close()
}

/** Where Send would hold the message back, nothing starts. */
{
  const chat = await open({ trusted: false })
  chat.chat.draftBegan()
  assert.equal(await chat.warmed(), false)
  assert.equal(await chat.count('start'), 0)
  await chat.close()
}
for (const status of [
  'checking',
  'not-installed',
  'signed-out',
  'too-old',
  'updating',
  'error',
] as const) {
  const chat = await open()
  store.set(FAKE, { status })
  chat.chat.draftBegan()
  assert.equal(chat.warming(), null, status)
  assert.equal(await chat.count('start'), 0, status)
  store.set(FAKE, { status: 'ready' })
  await chat.close()
}

/** An agent that can't start fails quietly; the message tries again and says why. */
{
  const chat = await open({ plan: { crash: true } })
  chat.chat.draftBegan()
  assert.equal(await chat.warmed(), false)
  await sleep(20)
  assert.equal(await chat.count('start'), 1)
  assert.deepEqual(
    chat.statuses.filter((status) => status !== 'idle'),
    [],
  )
  assert.equal(chat.chat.meta.error, null)
  const turn = await chat.send()
  assert.equal(turn?.status, 'error')
  assert.ok(turn?.error)
  assert.equal(await chat.count('start'), 2)
  await chat.close()
}

/** One that dies before the message is quiet too, and its empty session isn't resumed. */
{
  const chat = await open()
  chat.chat.draftBegan()
  assert.equal(await chat.warmed(), true)
  assert.equal(chat.savedChat().sessionId, null)
  const [pid] = await chat.pids()
  assert.ok(pid)
  process.kill(pid, 'SIGKILL')
  await until('the agent’s end was noticed', () => chat.chat.meta.status === 'idle')
  assert.equal(chat.chat.meta.error, null)
  assert.equal((await chat.send())?.status, 'done')
  assert.equal(await chat.count('start'), 2)
  assert.equal(
    (await chat.steps()).some((step) => step.startsWith('load:')),
    false,
  )
  assert.deepEqual(notices(chat), [])
  await chat.close()
}

/** Never sent, it stops after a while; Send later starts another. */
{
  const chat = await open()
  chat.chat.draftBegan()
  assert.equal(await chat.warmed(), true)
  await until('its time was set', () => expire !== noop)
  const [pid] = await chat.pids()
  assert.ok(pid)
  expire()
  await until('the unused agent ended', () => !alive(pid))
  assert.equal(chat.chat.meta.status, 'idle')
  assert.equal((await chat.send())?.status, 'done')
  assert.equal(await chat.count('start'), 2)
  assert.deepEqual(notices(chat), [])
  await chat.close()
}

/** Stopped, closed or cleared while its message waits on the early start: no second agent. */
for (const how of ['cancel', 'close', 'new chat', 'other agent'] as const) {
  // A new chat waits for the old one's agent to settle first, so that agent isn't slow for long.
  const chat = await open({ plan: { startMs: how === 'new chat' ? 300 : 5000 } })
  chat.chat.draftBegan()
  await until('the agent started', async () => (await chat.count('start')) === 1)
  assert.equal(chat.chat.send('Make it blue'), true)
  await until('the message waits', () => chat.chat.meta.status === 'starting')
  if (how === 'cancel') await chat.chat.cancel()
  else if (how === 'new chat') await chat.chat.reset()
  else if (how === 'other agent') await chat.chat.setAgent(OTHER)
  else await chat.chat.dispose()
  await sleep(150)
  assert.equal(await chat.count('start'), 1, how)
  await chat.close()
}

/** Another agent picked while the first starts: that one stops, and the new one can start. */
{
  const chat = await open({ plan: { startMs: 5000 } })
  chat.chat.draftBegan()
  await until('the agent started', async () => (await chat.count('start')) === 1)
  const [first] = await chat.pids()
  assert.ok(first)
  await writeFile(planFile, '{}')
  await chat.chat.setAgent(OTHER)
  await until('the first agent ended', () => !alive(first))
  chat.chat.draftBegan()
  assert.equal(await chat.warmed(), true)
  assert.equal((await chat.send())?.status, 'done')
  assert.equal(await chat.count('start'), 2)
  assert.deepEqual(notices(chat), [])
  await chat.close()
}

/** A chat from before: writing picks its session up, and one that's gone is said at Send. */
for (const forgets of [false, true]) {
  const before = await open()
  await before.send()
  const saved = structuredClone(before.savedChat())
  await before.close()
  const chat = await open({ saved, plan: { forgets } })
  assert.equal(await chat.count('start'), 0)
  chat.chat.draftBegan()
  assert.equal(await chat.warmed(), true)
  assert.equal(chat.savedChat().sessionId, saved.sessionId)
  assert.deepEqual(notices(chat), [])
  assert.equal((await chat.send())?.status, 'done')
  assert.equal(await chat.count('start'), 1)
  assert.equal(notices(chat).length, forgets ? 1 : 0)
  assert.equal(chat.savedChat().sessionId === saved.sessionId, !forgets)
  await chat.close()
}

await rm(userData, { recursive: true, force: true })
console.log('Early start passed.')
process.exit(0)
