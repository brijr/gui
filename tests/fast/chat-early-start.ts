// Isolated process: the Electron stub must not replace modules used by other fast tests.
import { mock } from 'bun:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { SavedChat } from '../../src/main/history'
import { AGENTS, type AgentHealth, type AgentId } from '../../src/shared/types'
import { ELECTRON_EXPORTS } from '../electron-stand-in'
import type { FakePlan } from '../fixtures/fake-acp-agent'
import { remove } from './remove'

const userData = await mkdtemp(join(tmpdir(), 'gui-chat-early-'))
const noop = () => undefined
mock.module('electron', () => ({
  ...ELECTRON_EXPORTS,
  app: Object.assign(new EventEmitter(), {
    isPackaged: false,
    getPath: () => userData,
    getAppPath: () => userData,
    getVersion: () => '0.0.0',
    whenReady: () => new Promise(noop),
  }),
}))

const log = join(userData, 'log')
const planFile = join(userData, 'plan')
const agent = {
  command: process.execPath,
  args: [join(import.meta.dirname, '..', 'fixtures', 'fake-acp-agent.ts')],
  env: { FAKE_LOG: log, FAKE_PLAN: planFile },
}
await writeFile(
  join(userData, 'agents.json'),
  JSON.stringify({ Fake: agent, Other: agent, Plain: agent }),
)

const FAKE = 'custom:Fake' as AgentId
const OTHER = 'custom:Other' as AgentId
const PLAIN = 'custom:Plain' as AgentId

const START_TIMEOUT_MS = 60_000
const UNSENT_AGENT_MS = 2 * 60_000
const EMPTIED_AGENT_MS = 10_000
/**
 * The chat's long waits still running, so a test can count them and let one pass. Others can be
 * as long: stopping a process on Windows gives taskkill ten seconds.
 */
const waits = new Map<unknown, { run: () => void; ms: number }>()
const { setTimeout: realSetTimeout, clearTimeout: realClearTimeout } = globalThis
globalThis.setTimeout = ((run: () => void, ms = 0, ...rest: []) => {
  const timer = realSetTimeout(run, ms, ...rest)
  const long = [START_TIMEOUT_MS, UNSENT_AGENT_MS, EMPTIED_AGENT_MS].includes(ms)
  if (long && /[\\/]main[\\/]chat\.ts/.test(new Error().stack?.split('\n')[2] ?? ''))
    waits.set(timer, { run, ms })
  return timer
}) as typeof setTimeout
globalThis.clearTimeout = ((timer: NodeJS.Timeout) => {
  waits.delete(timer)
  realClearTimeout(timer)
}) as typeof clearTimeout
const waiting = (ms: number) => [...waits.values()].filter((wait) => wait.ms === ms).length
function pass(ms: number) {
  assert.equal(waiting(ms), 1)
  for (const [timer, wait] of waits) {
    if (wait.ms !== ms) continue
    clearTimeout(timer as NodeJS.Timeout)
    wait.run()
  }
}

// The fake agents stand in for ones known to keep no session that was never used.
const agents = { ...(await import('../../src/main/agents')) }
mock.module('../../src/main/agents', () => ({
  ...agents,
  startsEarly: (id: AgentId) => id === FAKE || id === OTHER,
}))
const history = await import('../../src/main/history')
const { agentHealth } = await import('../../src/main/agent-status')
const { ChatController } = await import('../../src/main/chat')
const { ProjectTab } = await import('../../src/main/tab')
const { trust } = await import('../../src/main/trust')

const store = agentHealth as unknown as {
  check: (id: AgentId) => Promise<void>
  set: (id: AgentId, patch: Partial<AgentHealth>) => void
}
store.check = () => Promise.resolve()
await agentHealth.rescan()
store.set(FAKE, { status: 'ready' })
store.set(OTHER, { status: 'ready' })
store.set(PLAIN, { status: 'ready' })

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
  agentId = FAKE,
}: {
  plan?: FakePlan
  trusted?: boolean
  saved?: SavedChat | null
  agentId?: AgentId
} = {}) {
  const root = join(userData, `folder-${++folders}`)
  await mkdir(root, { recursive: true })
  if (trusted) await trust(root)
  await writeFile(log, '')
  await writeFile(planFile, JSON.stringify(plan))
  const file = await history.claimHistoryFile(root)
  /** How often the chat had the project's files stored early */
  const early = { count: 0 }
  const checkpoints = {
    snapshot: async () => 'a'.repeat(40),
    diff: async () => [],
    turnSlot: () => ({ ready: Promise.resolve(), release: noop }),
    // It may take long, and nothing waits for it.
    storeEarly: () => {
      early.count++
      return new Promise(noop)
    },
  }
  const chat = new ChatController(root, checkpoints as never, {
    agentId,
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
    warming: Promise<{ started: boolean }> | null
    savedChat(): SavedChat
  }
  const steps = async () => (await readFile(log, 'utf8')).split('\n').filter(Boolean)
  const count = async (step: string) =>
    (await steps()).filter((line) => line.startsWith(`${step} `)).length
  return {
    chat,
    early,
    statuses,
    steps,
    count,
    warmed: async () => (await inner.warming)?.started ?? false,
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
  chat.chat.draftTyped()
  chat.chat.draftTyped()
  assert.equal(await chat.warmed(), true)
  chat.chat.draftTyped()
  assert.equal(await chat.count('start'), 1)
  assert.equal(await chat.count('new'), 1)
  assert.equal(await chat.count('prompt'), 0)
  // Undo gets ready beside it.
  assert.equal(chat.early.count, 1)
  assert.equal((await chat.send())?.status, 'done')
  assert.equal((await chat.send('And bigger'))?.status, 'done')
  assert.equal(await chat.count('start'), 1)
  assert.equal(await chat.count('new'), 1)
  assert.equal(await chat.count('prompt'), 2)
  // In use, it stays: nothing is left that would stop it.
  chat.chat.draftTyped()
  chat.chat.draftEmptied()
  assert.equal(waits.size, 0)
  assert.equal(await chat.count('start'), 1)
  assert.equal(chat.chat.meta.status, 'ready')
  assert.deepEqual(notices(chat), [])
  await chat.close()
}

/** Sent without typing: undo gets ready while the agent starts, not after. */
{
  const chat = await open({ plan: { startMs: 300 } })
  const sent = chat.send()
  await until('undo gets ready', () => chat.early.count === 1)
  assert.equal(chat.chat.meta.status, 'starting')
  assert.equal((await sent)?.status, 'done')
  await chat.close()
}

/** Sent while the agent is still starting: the message waits for that one. */
{
  const chat = await open({ plan: { startMs: 150 } })
  chat.chat.draftTyped()
  await until('the agent started', async () => (await chat.count('start')) === 1)
  assert.equal((await chat.send())?.status, 'done')
  assert.equal(await chat.count('start'), 1)
  assert.equal(await chat.count('prompt'), 1)
  await chat.close()
}

/** Sent at once, before the early start got anywhere: still one. */
{
  const chat = await open()
  chat.chat.draftTyped()
  assert.equal((await chat.send())?.status, 'done')
  assert.equal(await chat.count('start'), 1)
  await chat.close()
}

/** Where Send would hold the message back, nothing starts. */
{
  const chat = await open({ trusted: false })
  chat.chat.draftTyped()
  assert.equal(await chat.warmed(), false)
  assert.equal(await chat.count('start'), 0)
  await chat.send()
  assert.equal(chat.early.count, 0)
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
  chat.chat.draftTyped()
  assert.equal(chat.warming(), null, status)
  assert.equal(await chat.count('start'), 0, status)
  assert.equal(chat.early.count, 0, status)
  store.set(FAKE, { status: 'ready' })
  await chat.close()
}

/** An agent whose own history might keep the unused session doesn't start; `/` still does it. */
{
  const chat = await open({ agentId: PLAIN })
  chat.chat.draftTyped()
  assert.equal(chat.warming(), null)
  void chat.chat.loadCommands()
  assert.equal(await chat.warmed(), true)
  // That one stays, as it always has.
  chat.chat.draftTyped()
  assert.equal(waits.size, 0)
  assert.equal((await chat.send())?.status, 'done')
  assert.equal(await chat.count('start'), 1)
  await chat.close()
}
assert.deepEqual(AGENTS.map(({ id }) => id).filter(agents.startsEarly), ['claude', 'codex', 'pi'])

/** An agent that can't start fails quietly, once; the message tries again and says why. */
{
  const chat = await open({ plan: { crash: true } })
  chat.chat.draftTyped()
  assert.equal(await chat.warmed(), false)
  await sleep(20)
  chat.chat.draftTyped()
  assert.equal(chat.warming(), null)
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

/**
 * One that fails or hangs while a message waits on it is that message's only start: it says why,
 * and never waits for a second one.
 */
for (const how of ['fails', 'hangs'] as const) {
  const chat = await open({
    plan: how === 'fails' ? { startMs: 150, crash: true } : { hang: true },
  })
  chat.chat.draftTyped()
  await until('the agent started', async () => (await chat.count('start')) === 1)
  const sent = chat.send()
  await until('the message waits', () => chat.chat.meta.status === 'starting')
  assert.equal(waiting(UNSENT_AGENT_MS), 0)
  // The minute it has began with the typing, not with Send.
  if (how === 'hangs') pass(START_TIMEOUT_MS)
  const turn = await sent
  assert.equal(turn?.status, 'error')
  assert.ok(turn?.error)
  assert.equal(chat.chat.meta.status, 'error')
  assert.ok(chat.chat.meta.error)
  assert.equal(await chat.count('start'), 1)
  assert.equal(waits.size, 0)
  // As after any failed start, the next message tries again.
  await writeFile(planFile, '{}')
  assert.equal((await chat.send('Again'))?.status, 'done')
  assert.equal(await chat.count('start'), 2)
  await chat.close()
}

/** One that dies before the message is quiet too, and its empty session isn't resumed. */
{
  const chat = await open()
  chat.chat.draftTyped()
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

/** Never sent, it stops after the typing does, or soon after the message is emptied. */
for (const emptied of [false, true]) {
  for (const hang of [false, true]) {
    const chat = await open({ plan: { hang } })
    chat.chat.draftTyped()
    if (hang) await until('the agent started', async () => (await chat.count('start')) === 1)
    else assert.equal(await chat.warmed(), true)
    // Emptied, then typed in again: it has the longer time again.
    chat.chat.draftEmptied()
    chat.chat.draftTyped()
    assert.equal(waiting(EMPTIED_AGENT_MS), 0)
    if (emptied) chat.chat.draftEmptied()
    assert.equal(waiting(UNSENT_AGENT_MS), emptied ? 0 : 1)
    pass(emptied ? EMPTIED_AGENT_MS : UNSENT_AGENT_MS)
    assert.equal(chat.chat.meta.status, 'idle')
    // Send starts its own at once; nothing left of the first is waited for.
    assert.equal(chat.warming(), null)
    await writeFile(planFile, '{}')
    const [pid] = await chat.pids()
    assert.equal((await chat.send())?.status, 'done')
    assert.equal(await chat.count('start'), 2)
    assert.deepEqual(notices(chat), [])
    assert.ok(pid)
    await until('the unused agent ended', () => !alive(pid))
    await chat.close()
    assert.equal(waits.size, 0)
  }
}

/** Gui has one unused early agent at most, however quickly another chat is typed in. */
for (const when of ['at once', 'starting', 'running'] as const) {
  const one = await open()
  const two = await open({ plan: { startMs: when === 'starting' ? 300 : 0 } })
  one.chat.draftTyped()
  if (when === 'starting')
    await until('the agent started', async () => (await one.count('start')) === 1)
  if (when === 'running') assert.equal(await one.warmed(), true)
  const first = await one.pids()
  two.chat.draftTyped()
  assert.equal(await two.warmed(), true)
  assert.equal(await two.count('start'), when === 'at once' ? 1 : 2)
  for (const pid of first) await until('the first agent ended', () => !alive(pid))
  assert.equal(waiting(UNSENT_AGENT_MS), 1)
  assert.equal(one.chat.meta.status, 'idle')
  assert.equal((await one.send())?.status, 'done')
  // That one is in use now, and the other still waits for its message.
  assert.equal(waiting(UNSENT_AGENT_MS), 1)
  await two.chat.dispose()
  assert.equal(waits.size, 0)
  await one.close()
  await two.close()
}

/** An agent a message already waits on isn't stopped for another chat's. */
{
  const one = await open()
  const two = await open({ plan: { startMs: 200 } })
  one.chat.draftTyped()
  await until('the agent started', async () => (await one.count('start')) === 1)
  const sent = one.send()
  two.chat.draftTyped()
  // Asked now: once that agent is up, there's nothing left to ask.
  const warmed = two.warmed()
  assert.equal((await sent)?.status, 'done')
  assert.equal(await warmed, true)
  assert.equal(await one.count('start'), 2)
  await two.chat.dispose()
  await one.close()
  await two.close()
}

/** The tab: not while it's in the background, nor while its app is set up or starting. */
{
  const heard: string[] = []
  const tab = Object.assign(Object.create(ProjectTab.prototype), {
    host: { isActive: () => true },
    panel: { setDrafted: noop },
    settingUp: null,
    state: { devServer: { status: 'running', slow: false } },
    resources: {
      chat: { draftTyped: () => heard.push('typed'), draftEmptied: () => heard.push('emptied') },
    },
  })
  const hears = (what: string, expected: string[], change: object) => {
    const before = Object.fromEntries(Object.keys(change).map((key) => [key, tab[key]]))
    Object.assign(tab, change)
    tab.draftTyped()
    assert.deepEqual(heard.splice(0), expected, what)
    Object.assign(tab, before)
  }
  const server = (status: string, slow = false) => ({ state: { devServer: { status, slow } } })
  hears('running', ['typed'], {})
  hears('background tab', [], { host: { isActive: () => false } })
  hears('setting up', [], { settingUp: {} })
  hears('starting', [], server('starting'))
  hears('long in starting', ['typed'], server('starting', true))
  hears('no app', ['typed'], server('idle'))
  hears('no chat', [], { resources: { chat: null } })
  tab.chatDrafted(true)
  assert.deepEqual(heard.splice(0), [])
  tab.chatDrafted(false)
  assert.deepEqual(heard.splice(0), ['emptied'])
}

/** Stopped, closed or cleared while its message waits on the early start: no second agent. */
for (const how of ['cancel', 'close', 'new chat', 'other agent'] as const) {
  // A new chat waits for the old one's agent to settle first, so that agent isn't slow for long.
  const chat = await open({ plan: { startMs: how === 'new chat' ? 300 : 5000 } })
  chat.chat.draftTyped()
  await until('the agent started', async () => (await chat.count('start')) === 1)
  assert.equal(chat.chat.send('Make it blue'), true)
  await until('the message waits', () => chat.chat.meta.status === 'starting')
  if (how === 'cancel') await chat.chat.cancel()
  else if (how === 'new chat') await chat.chat.reset()
  else if (how === 'other agent') await chat.chat.setAgent(OTHER)
  else await chat.chat.dispose()
  await sleep(150)
  assert.equal(await chat.count('start'), 1, how)
  // Stopped by the user, so nothing went wrong.
  assert.equal(chat.chat.meta.error, null, how)
  await chat.close()
}

/** Another agent picked while the first starts: that one stops, and the new one can start. */
{
  const chat = await open({ plan: { startMs: 5000 } })
  chat.chat.draftTyped()
  await until('the agent started', async () => (await chat.count('start')) === 1)
  const [first] = await chat.pids()
  assert.ok(first)
  await writeFile(planFile, '{}')
  await chat.chat.setAgent(OTHER)
  await until('the first agent ended', () => !alive(first))
  chat.chat.draftTyped()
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
  chat.chat.draftTyped()
  assert.equal(await chat.warmed(), true)
  assert.equal(chat.savedChat().sessionId, saved.sessionId)
  assert.deepEqual(notices(chat), [])
  assert.equal((await chat.send())?.status, 'done')
  assert.equal(await chat.count('start'), 1)
  assert.equal(notices(chat).length, forgets ? 1 : 0)
  assert.equal(chat.savedChat().sessionId === saved.sessionId, !forgets)
  await chat.close()
}

await remove(userData)
console.log('Early start passed.')
process.exit(0)
