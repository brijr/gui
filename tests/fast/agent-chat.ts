// A chat with the agent of fixtures/fake-acp-agent.ts, for tests of what goes on once it has
// answered. Import it before anything of src/: the Electron stub has to be there first. A test
// that does is a process of its own, as the stub must not replace modules other tests use.
import { mock } from 'bun:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { agentBinaries } from '../../scripts/agent-binaries'
import type { SavedChat } from '../../src/main/history'
import type { AgentId, TurnStatus } from '../../src/shared/types'
import { ELECTRON_EXPORTS } from '../electron-stand-in'
import { type FakePlan, finish } from '../fixtures/fake-acp-agent'

export const userData = await mkdtemp(join(await realpath(tmpdir()), 'gui-agent-chat-'))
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
// This computer's login shell, home and git settings have no part in it, nor has what
// another test left in GUI_PATH. PATH is set by name: on Windows a copy has only `Path`.
const own = { HOME: userData, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
Object.assign(process.env, own)
const shellEnv = { ...(await import('../../src/main/shell-env')) }
mock.module('../../src/main/shell-env', () => ({
  ...shellEnv,
  getShellEnv: async () => ({ ...process.env, PATH: process.env.PATH }),
  addToPath: async () => {},
}))
Object.assign(globalThis, {
  __GUI_AGENT_BINARIES__: agentBinaries(join(import.meta.dirname, '..', '..')),
})
/** What usage data counted: how each of its messages ended. */
export const counted: TurnStatus[] = []
const analytics = { ...(await import('../../src/main/analytics')) }
mock.module('../../src/main/analytics', () => ({
  ...analytics,
  trackTurn: (_agent: AgentId, status: TurnStatus) => counted.push(status),
}))

/** The chat's looks at an agent it waits for, which come every five seconds: here, when a test says. */
const looks = new Map<unknown, () => void>()
/** Whether Stop's ten seconds for the agent to end its work pass at once */
let hurried = false
const { setInterval: realSetInterval, clearInterval: realClearInterval } = globalThis
const { setTimeout: realSetTimeout } = globalThis
globalThis.setInterval = ((run: () => void, ms = 0, ...rest: []) => {
  const timer = realSetInterval(run, ms, ...rest)
  if (ms === 5000 && /[\\/]main[\\/]chat\.ts/.test(new Error().stack?.split('\n')[2] ?? '')) {
    realClearInterval(timer)
    looks.set(timer, run)
  }
  return timer
}) as typeof setInterval
globalThis.clearInterval = ((timer: NodeJS.Timeout) => {
  looks.delete(timer)
  realClearInterval(timer)
}) as typeof clearInterval
globalThis.setTimeout = ((run: () => void, ms = 0, ...rest: []) =>
  realSetTimeout(run, hurried && ms === 500 ? 0 : ms, ...rest)) as typeof setTimeout
/** So many looks, one after the other, and a moment for what they set off. */
export async function look(count = 1) {
  await until('the chat waits', () => looks.size > 0)
  for (let i = 0; i < count; i++) for (const each of [...looks.values()]) each()
  await sleep(50)
}
/** Stop, when the agent goes on all the same. */
export async function stopInVain({ controller, over }: Chat) {
  hurried = true
  await controller.cancel()
  await over()
  hurried = false
}

const log = join(userData, 'log')
export const planFile = join(userData, 'plan')
const agent = {
  command: process.execPath,
  args: [join(import.meta.dirname, '..', 'fixtures', 'fake-acp-agent.ts')],
  env: { FAKE_LOG: log, FAKE_PLAN: planFile },
}
await writeFile(join(userData, 'agents.json'), JSON.stringify({ Fake: agent }))
const FAKE = 'custom:Fake' as AgentId

export const history = await import('../../src/main/history')
export const { trust, untrust } = await import('../../src/main/trust')
const { agentHealth } = await import('../../src/main/agent-status')
const { setAutoApprove } = await import('../../src/main/auto-approve')
const { ChatController } = await import('../../src/main/chat')
const store = agentHealth as unknown as {
  check: (id: AgentId) => Promise<void>
  set: (id: AgentId, patch: { status: 'ready' }) => void
}
store.check = () => Promise.resolve()
await agentHealth.rescan()
store.set(FAKE, { status: 'ready' })

export async function until(what: string, holds: () => boolean) {
  for (let i = 0; i < 4000; i++) {
    if (holds()) return
    await sleep(5)
  }
  assert.fail(`Never happened: ${what}`)
}
/** What the agent and the snapshots did in this scene, in order. */
export const steps = () =>
  readFileSync(log, 'utf8')
    .split('\n')
    .flatMap((line) => (line ? [line.split(' ')[0]] : []))
/** How often one of them was done. */
export const times = (step: string) => steps().filter((other) => other === step).length
/** The process behind each thing the agent did in this scene. */
const agentPids = () =>
  readFileSync(log, 'utf8')
    .split('\n')
    .flatMap((line) => (/ \d+$/.test(line) ? [Number(line.split(' ')[1])] : []))
export const agentPid = () => agentPids().at(-1) ?? 0
export function alive(pid: number) {
  try {
    return process.kill(pid, 0)
  } catch {
    return false
  }
}
/** Ends the work of a subagent, or a wait of the agent's. */
export const end = (id: string) => writeFileSync(finish(planFile, id), '')
export const replan = (plan: FakePlan) => writeFileSync(planFile, JSON.stringify(plan))

/**
 * Removes a file or folder of the test's. Windows holds a folder a process worked in for a moment
 * after that has ended, and Bun's `rm` tries only once, whatever its `maxRetries`.
 */
export async function remove(path: string) {
  for (let i = 0; ; i++) {
    try {
      return await rm(path, { recursive: true, force: true })
    } catch (error) {
      const { code = '' } = error as NodeJS.ErrnoException
      if (i === 50 || !['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY'].includes(code)) throw error
      await sleep(100)
    }
  }
}
/** What stays in the temporary folder says nothing of Gui: a test that passed still does. */
export const cleanUp = () =>
  remove(userData).catch((error) => console.log(`Left behind: ${error.message}`))

/** Notes that a version was taken, before a message or after it. */
export const taken = (message: string) => appendFileSync(log, `${message.split(' ')[0]}\n`)

/** Versions of nothing: only when they're taken is noted. */
export const noVersions = () => ({
  snapshot: async (message: string) => {
    taken(message)
    return 'a'.repeat(40)
  },
  diff: async () => [],
  turnSlot: () => ({ ready: Promise.resolve(), release: noop }),
  storeEarly: noop,
})

export type Chat = Awaited<ReturnType<typeof open>>

let folders = 0
/** One scene: a chat of its own, whose first message has the agent do as `plan` says. */
export async function scene(
  plan: FakePlan,
  act: (chat: Chat) => Promise<void>,
  checkpoints: (root: string) => object = noVersions,
) {
  writeFileSync(log, '')
  replan(plan)
  for (const id of ['helper', 'nested', 'go', 'more', 'hook', 'steer', 'wake', 'hear'])
    await remove(finish(planFile, id))
  counted.length = 0
  const root = join(userData, `project-${++folders}`)
  await mkdir(root)
  await trust(root)
  setAutoApprove(root, false)
  const chat = await open(root, checkpoints(root))
  try {
    await act(chat)
  } catch (error) {
    // Enough to tell from a log what happened on a computer nobody can look at.
    const { lock, active } = chat.controller as unknown as Record<'lock' | 'active', unknown>
    const holder =
      lock === null ? 'nobody' : lock === active ? 'the turn under way' : 'another turn'
    const { turns } = chat.controller.snapshot()
    console.error(`Steps:\n${readFileSync(log, 'utf8')}The lock is held by ${holder}. Turns:`)
    console.error(JSON.stringify(turns, null, 1))
    throw error
  } finally {
    await chat.close()
    // Closing a chat ends its agent, which on Windows holds the folder until it's gone.
    for (const pid of new Set(agentPids())) await until(`agent ${pid} ended`, () => !alive(pid))
  }
}

export async function open(root: string, checkpoints: object, saved: SavedChat | null = null) {
  const file = await history.claimHistoryFile(root)
  const controller = new ChatController(root, checkpoints as never, {
    agentId: FAKE,
    docked: false,
    saved,
    historyFile: file,
    recordings: { retain: noop, attachments: async () => [] } as never,
    toolAccess: () => null,
    viewport: () => null,
    startupReport: () => '',
  })
  return {
    root,
    file,
    controller,
    turn: () => controller.snapshot().turns.at(-1),
    meta: () => controller.snapshot().meta,
    over: () => until('the turn ended', () => !controller.busy),
    async close() {
      await controller.dispose()
      history.releaseHistoryFile(file)
    },
  }
}
