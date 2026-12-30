import { afterEach, beforeEach, expect, mock, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { IS_WINDOWS } from '../../src/shared/platform'
import { AGENTS, type AgentHealth, type AgentId, type ModelSettings } from '../../src/shared/types'

// Isolated process, run by tests/agent-status.test.ts with `bun test`: the store starts agent
// sessions and finds their CLIs, which are stubbed here, and a run keeps the first stubs it
// loads.
//
// An agent switched off in Settings isn't checked. It used to be marked "checking" on launch
// all the same and stayed so, and switching it on again didn't check it: only an agent whose
// status is still unknown is checked then.

let userData = ''
/** Codex signs in through its session, not through its CLI */
const CODEX_LOGIN = { id: 'chat-gpt', name: 'ChatGPT', terminalArgs: null }
/** Agents a session was started for, in order: each start is a check. */
const started: AgentId[] = []
/** Agents whose CLI is gone when a check starts them, though the scan found them */
const gone = new Set<AgentId>()
/** Models a check finds, by agent (none for the others) */
const lists = new Map<AgentId, ModelSettings>()
/** Settings checks changed in their sessions, in order */
const switched: [string, string][] = []
/** Checks running at once, now and at most */
const checks = { running: 0, most: 0 }
class AgentMissingError extends Error {}
class AgentAuthError extends Error {
  readonly failure = 'signed_out'
  constructor(
    message: string,
    readonly methods: { id: string; name: string; terminalArgs: string[] | null }[] = [],
  ) {
    super(message)
  }
}
/** Agents whose check finds the user isn't signed in */
const signedOut = new Set<AgentId>()
/** Agents that start only once this settles, as on a slow computer */
let slow: Promise<void> | null = null
/** An agent that's up says whether it's signed in once this settles; the browser sign-in, too */
let report: Promise<void> | null = null
let browser: Promise<void> | null = null
/** Agents that can't be reached: offline, or a crash */
const failing = new Set<AgentId>()
/** Agents whose CLI isn't on the PATH */
const missing = new Set<AgentId>()
/** Sessions ended before they were up */
let givenUp = 0
/**
 * Agents that start a session signed out, and only say so once it's up (Claude's adapter,
 * AgentSession.signInRequired), with Claude's sign-in
 */
const saysSignedOut = new Set<AgentId>()
const CLAUDE_LOGIN = {
  id: 'claude-ai-login',
  name: 'Claude Subscription',
  terminalArgs: ['--cli', 'auth', 'login', '--claudeai'],
}
/** Sign-ins run in the agent's own CLI (`runSignIn`): its arguments */
const signIns: string[][] = []
/** Their processes still alive, and the ones ended from outside */
const alive = new Map<number, () => void>()
const ended: number[] = []
/** Commands run in the user's terminal, and whether agents sign in there */
const terminal: string[] = []
let signInThere = false
/** Usage events sent */
const tracked: { event: string; props: unknown }[] = []
/** Agents whose CLI Gui downloaded */
const installs: AgentId[] = []
/** The user's own Codex is below Gui's floor, until they update it */
let codexTooOld = false
/** Neither Claude Code nor a copy of Gui's is there, until the user installs their own */
let noClaude = false
/** How Gui's download goes; it works at once unless a test says otherwise */
let download: () => Promise<void> = async () => undefined
/** The version of an agent's CLI there is, '1' unless a test says otherwise */
const versions = new Map<AgentId, string>()
/** Agents Gui looked for a newer copy of by itself (`fetchNewer`), and how that goes */
const fetches: AgentId[] = []
let fetchNewer: (id: AgentId, signal: AbortSignal) => Promise<'fetched' | 'again' | null> =
  async () => null
/** What `agentBinary` found, until `forgetBinaries` (as in agent-binaries.ts) */
const binaries = new Map<AgentId, unknown>()
function findBinary(id: AgentId) {
  if (id === 'claude' && noClaude) {
    return { kind: 'missing', found: null, mismatch: null, needed: '2.1.296' }
  }
  return id === 'codex' && codexTooOld
    ? {
        kind: 'missing',
        found: { path: '/x/codex', version: '0.160.0' },
        mismatch: 'older',
        needed: '0.164.0',
      }
    : { kind: 'ready', binary: { path: '', version: versions.get(id) ?? '1', source: 'gui' } }
}
/** Holds the scan for installed agents open, to act while launch is still getting to the checks. */
let scanning: Promise<void> = Promise.resolve()

mock.module('electron', () => ({
  app: { getPath: () => userData },
  shell: { openExternal: async () => undefined },
  // Usage data (analytics.ts), which a build from source never sends.
  net: {},
  powerMonitor: {},
  autoUpdater: {},
}))
mock.module('../../src/main/agents', () => ({
  listAgents: async () => {
    await scanning
    return {
      agents: AGENTS.map((agent) => ({
        ...agent,
        command: null,
        installed: !missing.has(agent.id),
        installUrl: null,
        terminalSignIn: signInThere ? { command: `${agent.id} login`, hint: '' } : null,
      })),
      customError: null,
    }
  },
}))
mock.module('../../src/main/agent', () => ({
  AgentAuthError,
  forgetVersions: () => undefined,
  installedVersion: async () => null,
  AgentSession: class {
    private end = () => {}
    private ended = new Promise<never>((_resolve, reject) => {
      this.end = () => reject(new Error('Agent was stopped'))
    })
    constructor(readonly agentId: AgentId) {
      this.ended.catch(() => undefined)
    }
    async start({ authenticate }: { authenticate?: string } = {}) {
      started.push(this.agentId)
      checks.running++
      checks.most = Math.max(checks.most, checks.running)
      try {
        await Promise.race([
          slow ?? new Promise((resolve) => setTimeout(resolve, 2)),
          this.ended,
        ]).catch((error) => {
          givenUp++
          throw error
        })
      } finally {
        checks.running--
      }
      if (failing.has(this.agentId)) throw new Error('fetch failed')
      if (gone.has(this.agentId)) throw new AgentMissingError(`${this.agentId} isn't installed.`)
      if (authenticate) signedOut.delete(this.agentId)
      if (signedOut.has(this.agentId)) {
        const methods = this.agentId === 'codex' ? [CODEX_LOGIN] : []
        throw new AgentAuthError(`Sign in to ${this.agentId}.`, methods)
      }
      return { models: lists.get(this.agentId) ?? null }
    }
    async signInRequired() {
      const { agentId } = this
      if (report) {
        // Ended meanwhile, it needs no sign-in (agent.ts).
        const ended = await Promise.race([report.then(() => false), this.ended.catch(() => true)])
        if (ended) return null
      }
      return saysSignedOut.has(agentId)
        ? new AgentAuthError(`${agentId} is not signed in.`, [CLAUDE_LOGIN])
        : null
    }
    async setConfigOption(configId: string, value: string) {
      switched.push([configId, value])
      return null
    }
    dispose() {
      this.end()
    }
  },
}))
mock.module('../../src/main/analytics', () => ({
  track: (event: string, props: unknown) => tracked.push({ event, props }),
}))
// Sign-in runs the CLI itself, which opens the browser; the stand-in signs the user in.
mock.module('../../src/main/process', () => ({
  readLimit: (timeout: number) => ({ timeout }),
  spawnProcess: (_path: string, args: string[]) => {
    signIns.push(args)
    const child = new EventEmitter() as EventEmitter & { pid: number; exitCode: number | null }
    child.pid = signIns.length
    child.exitCode = null
    alive.set(child.pid, () => child.emit('exit', null))
    const done = browser ?? new Promise((resolve) => setTimeout(resolve, 2))
    void done.then(() => {
      if (!alive.delete(child.pid)) return
      saysSignedOut.delete('claude')
      child.exitCode = 0
      child.emit('exit', 0)
    })
    return child
  },
  killProcessGroup: (pid: number) => {
    const end = alive.get(pid)
    if (!end) return
    alive.delete(pid)
    ended.push(pid)
    end()
  },
  // Imported along the way (tailscale.ts), never run here.
  execFile: () => {
    throw new Error('Not run in this test')
  },
  execFileSync: () => {
    throw new Error('Not run in this test')
  },
}))
mock.module('../../src/main/agent-binaries', () => ({
  AgentMissingError,
  agentBinary: async (id: AgentId) => {
    if (!binaries.has(id)) binaries.set(id, findBinary(id))
    return binaries.get(id)
  },
  forgetBinaries: (id?: AgentId) => (id ? binaries.delete(id) : binaries.clear()),
  fetchNewer: (id: AgentId, signal: AbortSignal) => {
    fetches.push(id)
    return fetchNewer(id, signal)
  },
  installAgentBinary: async (id: AgentId) => {
    installs.push(id)
    await download()
  },
  missingMessage: () => '',
  pinnedAgent: (id: AgentId) => (id === 'claude' || id === 'codex' ? id : null),
  requireAgentBinary: async () => ({ path: '', version: '1', source: 'own' }),
}))
/** Reads of the login shell for a missing program (shell-env.ts), and what each finds */
const reads: boolean[] = []
/** The PATH there is, and the one a new read of the login shell gives */
let path = '/none'
let nextPath = '/none'
mock.module('../../src/main/shell-env', () => ({
  getShellEnv: async () => ({ PATH: path }),
  refreshShellEnv: async (has: (env: NodeJS.ProcessEnv) => Promise<boolean>) => {
    const found = await has({ PATH: nextPath })
    reads.push(found)
    if (found) path = nextPath
  },
}))
mock.module('../../src/main/terminal', () => ({
  runInTerminal: async (command: string) => void terminal.push(command),
}))

const { AgentHealthStore, agentHealth } = await import('../../src/main/agent-status')
const { flushPrefsSync, setPrefs } = await import('../../src/main/prefs')
// The app's own store listens to the same switches; each test makes its own.
agentHealth.dispose()

let store: InstanceType<typeof AgentHealthStore>
const statusOf = (id: AgentId) => store.list().find((agent) => agent.id === id)?.status
/** Every status the agent was shown with, as the windows would have drawn them. */
function watch(id: AgentId) {
  const seen: AgentHealth['status'][] = []
  store.on('change', (health) => {
    const status = health.find((agent) => agent.id === id)?.status
    if (status && seen.at(-1) !== status) seen.push(status)
  })
  return seen
}
async function until(check: () => boolean) {
  for (let tries = 0; tries < 200 && !check(); tries++) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  expect(check()).toBe(true)
}

beforeEach(() => {
  userData = mkdtempSync(join(tmpdir(), 'gui-agent-status-'))
  started.length = 0
  gone.clear()
  signedOut.clear()
  saysSignedOut.clear()
  signIns.length = 0
  alive.clear()
  ended.length = 0
  terminal.length = 0
  signInThere = false
  tracked.length = 0
  installs.length = 0
  lists.clear()
  switched.length = 0
  checks.most = 0
  scanning = Promise.resolve()
  codexTooOld = false
  noClaude = false
  download = async () => undefined
  versions.clear()
  fetches.length = 0
  fetchNewer = async () => null
  binaries.clear()
  slow = null
  report = null
  browser = null
  failing.clear()
  missing.clear()
  givenUp = 0
  reads.length = 0
  path = '/none'
  nextPath = '/none'
})
afterEach(() => {
  // A store left listening would answer the next test's switches too.
  store.dispose()
  // Preferences are saved a moment after they change: into this test's folder, before it goes.
  flushPrefsSync()
  rmSync(userData, { recursive: true, force: true })
})

test('on launch, the agents switched on are checked and say so at once', async () => {
  setPrefs({ disabledAgents: [] })
  store = new AgentHealthStore()
  const launch = store.checkOnLaunch('claude')
  expect(statusOf('claude')).toBe('checking')
  expect(statusOf('codex')).toBe('checking')
  await launch
  expect(statusOf('claude')).toBe('ready')
  expect(statusOf('codex')).toBe('ready')
  expect([...started].sort()).toEqual(['claude', 'codex'])
})

test('an agent switched off is never said to be checking', async () => {
  setPrefs({ disabledAgents: ['codex'] })
  store = new AgentHealthStore()
  const seen = watch('codex')
  const launch = store.checkOnLaunch('claude')
  expect(statusOf('claude')).toBe('checking')
  expect(statusOf('codex')).toBe('unknown')
  await launch
  expect(statusOf('codex')).toBe('unknown')
  expect(seen).not.toContain('checking')
  expect(started).toEqual(['claude'])
})

test('switched off, it is checked all the same when the user asks to', async () => {
  setPrefs({ disabledAgents: ['codex'] })
  store = new AgentHealthStore()
  await store.checkOnLaunch('claude')
  await store.checkAgain('codex')
  expect(started).toEqual(['claude', 'codex'])
})

test('switched on again, it is checked', async () => {
  setPrefs({ disabledAgents: ['codex'] })
  store = new AgentHealthStore()
  await store.checkOnLaunch('claude')
  setPrefs({ disabledAgents: [] })
  expect(statusOf('codex')).toBe('checking')
  await until(() => statusOf('codex') === 'ready')
  expect(started).toEqual(['claude', 'codex'])
})

test('switched off while launch is getting to it, it stops saying so and is checked later', async () => {
  setPrefs({ disabledAgents: [] })
  store = new AgentHealthStore()
  let scanned = () => {}
  scanning = new Promise((resolve) => {
    scanned = resolve
  })
  const launch = store.checkOnLaunch('claude')
  expect(statusOf('codex')).toBe('checking')
  setPrefs({ disabledAgents: ['codex'] })
  scanned()
  await launch
  expect(statusOf('codex')).toBe('unknown')
  expect(started).toEqual(['claude'])

  setPrefs({ disabledAgents: [] })
  await until(() => statusOf('codex') === 'ready')
  expect(started).toEqual(['claude', 'codex'])
})

test('the default agent is checked too, unless it is switched off', async () => {
  setPrefs({ disabledAgents: ['opencode'] })
  store = new AgentHealthStore()
  await store.checkOnLaunch('opencode')
  expect(statusOf('opencode')).toBe('unknown')
  expect([...started].sort()).toEqual(['claude', 'codex'])
})

test('an agent gone since Gui found it reads Not installed, not an error to try again', async () => {
  setPrefs({ disabledAgents: [] })
  store = new AgentHealthStore()
  await store.checkOnLaunch('claude')
  gone.add('opencode')
  await store.check('opencode')
  expect(statusOf('opencode')).toBe('not-installed')
  expect(store.list().find((agent) => agent.id === 'opencode')?.message ?? null).toBeNull()
})

const messageOf = (id: AgentId) => store.list().find((agent) => agent.id === id)?.message

test('a check whose folder can’t be made says so as its error, and checks again once it can', async () => {
  setPrefs({ disabledAgents: [] })
  // The folder checks start agents in can't be made (Windows has said ENOENT for it).
  const folder = join(userData, 'agent-check')
  writeFileSync(folder, '')
  store = new AgentHealthStore()
  await store.checkOnLaunch('claude')
  expect(statusOf('claude')).toBe('error')
  expect(statusOf('codex')).toBe('error')
  expect(messageOf('claude')).toContain('agent-check')
  // An agent picked later: the same, rather than a rejection nothing handles.
  await store.check('opencode')
  expect(statusOf('opencode')).toBe('error')
  expect(started).toEqual([])

  rmSync(folder)
  await store.check('claude')
  expect(statusOf('claude')).toBe('ready')
})

test('a check never rejects: what it didn’t expect shows as the agent’s error', async () => {
  setPrefs({ disabledAgents: [] })
  store = new AgentHealthStore()
  let throwing = true
  store.on('change', (health) => {
    if (!throwing || health.find((agent) => agent.id === 'opencode')?.status !== 'checking') return
    throwing = false
    throw new Error('A window went away.')
  })
  await store.check('opencode')
  expect(statusOf('opencode')).toBe('error')
  expect(messageOf('opencode')).toBe('A window went away.')
  await store.check('opencode')
  expect(statusOf('opencode')).toBe('ready')
})

test('after launch, every other agent switched on is checked, two at a time', async () => {
  setPrefs({ disabledAgents: ['amp'] })
  store = new AgentHealthStore()
  await store.checkOnLaunch('claude')
  started.length = 0
  checks.most = 0
  await store.checkInBackground()
  const expected = AGENTS.map((agent) => agent.id).filter(
    (id) => id !== 'claude' && id !== 'codex' && id !== 'amp',
  )
  expect([...started].sort()).toEqual([...expected].sort())
  expect(checks.most).toBe(2)
  expect(statusOf('amp')).toBe('unknown')
  // Checked already: not again.
  started.length = 0
  await store.checkInBackground()
  expect(started).toEqual([])
})

test('an agent’s models are listed from its last check until it is checked again', async () => {
  setPrefs({ disabledAgents: [] })
  const models: ModelSettings = {
    model: { id: 'model', value: 'k3', options: [{ value: 'k3', name: 'Kimi K3', group: null }] },
    effort: null,
    fast: null,
    provider: null,
  }
  lists.set('opencode', models)
  store = new AgentHealthStore()
  await store.check('opencode')
  expect(store.listedModels('opencode')).toEqual(models)
  store.dispose()

  // The next launch, before its check: the list from the file.
  lists.clear()
  store = new AgentHealthStore()
  expect(store.listedModels('opencode')).toEqual({ model: models.model, provider: null })
  // Checked, and it has none now: none listed.
  await store.check('opencode')
  expect(store.listedModels('opencode')).toBeNull()
  store.dispose()
  store = new AgentHealthStore()
  expect(store.listedModels('opencode')).toBeNull()
})

test('a check looks at the model the user picked, only for an agent with Fast mode', async () => {
  const choice = (value: string) => ({ value, name: value, group: null })
  const plain: ModelSettings = {
    model: { id: 'model', value: 'a', options: [choice('a'), choice('b')] },
    effort: null,
    provider: null,
    fast: null,
  }
  const fast = { id: 'fast-mode', value: 'off', options: [choice('off'), choice('on')] }
  setPrefs({
    disabledAgents: [],
    agentSettings: { codex: { model: 'b' }, opencode: { model: 'b' } },
  })
  lists.set('codex', { ...plain, fast })
  lists.set('opencode', plain)
  store = new AgentHealthStore()
  await store.check('opencode')
  expect(switched).toEqual([])
  await store.check('codex')
  expect(switched).toEqual([['model', 'b']])
  // Its models stay the agent's own.
  expect(store.list().find((agent) => agent.id === 'codex')?.models?.model.value).toBe('a')
})

// Each check starts the agent's CLI, so the checks after launch skip an agent a check found in
// the last day: it lists its models from then, and is checked when the user picks it.

const HOUR = 60 * 60_000
const T = Date.UTC(2026, 10, 17)
const kimi: ModelSettings = {
  model: { id: 'model', value: 'k3', options: [{ value: 'k3', name: 'Kimi K3', group: null }] },
  effort: null,
  fast: null,
  provider: null,
}
/** A launch at `now`: the agents in use, then the others in the background. */
async function launchAt(now: number) {
  store = new AgentHealthStore(() => now)
  await store.checkOnLaunch('claude')
  started.length = 0
  await store.checkInBackground()
}

test('after launch, an agent checked less than a day ago isn’t checked again', async () => {
  setPrefs({ disabledAgents: [] })
  lists.set('opencode', kimi)
  await launchAt(T)
  expect(started).toContain('opencode')
  expect(started).toContain('kiro')
  store.dispose()

  // Next launch, an hour on: its list from then, unchecked. So is an agent with none to list.
  await launchAt(T + HOUR)
  expect(started).not.toContain('opencode')
  expect(started).not.toContain('kiro')
  expect(statusOf('opencode')).toBe('unknown')
  expect(store.listedModels('opencode')).toEqual({ model: kimi.model, provider: null })
  // Picked by the user: checked right away all the same.
  store.ensureChecked('opencode')
  await until(() => statusOf('opencode') === 'ready')
  expect(started).toContain('opencode')
  store.dispose()

  // A day after its last check: checked again.
  await launchAt(T + 26 * HOUR)
  expect(started).toContain('opencode')
})

test('a clock set back makes the last check’s time due', async () => {
  setPrefs({ disabledAgents: [] })
  lists.set('opencode', kimi)
  await launchAt(T)
  store.dispose()
  await launchAt(T - HOUR)
  expect(started).toContain('opencode')
})

test('an agent not signed in isn’t started again until a day on, unless the user asks', async () => {
  setPrefs({ disabledAgents: [] })
  signedOut.add('opencode')
  await launchAt(T)
  expect(statusOf('opencode')).toBe('signed-out')
  store.dispose()

  await launchAt(T + HOUR)
  expect(started).not.toContain('opencode')
  expect(store.listedModels('opencode')).toBeNull()
  await store.check('opencode')
  expect(statusOf('opencode')).toBe('signed-out')
  store.dispose()

  await launchAt(T + 26 * HOUR)
  expect(started).toContain('opencode')
})

test('an agent with no models to list isn’t started again until a day on', async () => {
  setPrefs({ disabledAgents: [] })
  await launchAt(T)
  expect(started).toContain('kiro')
  expect(statusOf('kiro')).toBe('ready')
  store.dispose()

  await launchAt(T + HOUR)
  expect(started).not.toContain('kiro')
  store.dispose()

  await launchAt(T + 26 * HOUR)
  expect(started).toContain('kiro')
})

test('a check that fails doesn’t count, so the next launch checks again', async () => {
  setPrefs({ disabledAgents: [] })
  lists.set('opencode', kimi)
  await launchAt(T - 26 * HOUR)
  store.dispose()
  gone.add('opencode')
  await launchAt(T)
  expect(statusOf('opencode')).toBe('not-installed')
  store.dispose()
  gone.clear()
  await launchAt(T + HOUR)
  expect(started).toContain('opencode')
})

test('a too-old Codex the user updates is used on their return to Gui, or on Check again', async () => {
  setPrefs({ disabledAgents: [] })
  codexTooOld = true
  store = new AgentHealthStore()
  await store.checkOnLaunch('claude')
  expect(statusOf('codex')).toBe('not-installed')
  expect(store.list().find((agent) => agent.id === 'codex')?.install).toBe('update')

  // They ran `codex update` in a terminal and came back to Gui.
  codexTooOld = false
  await store.onAppFocus()
  expect(statusOf('codex')).toBe('ready')

  // Check again reads the version again too.
  codexTooOld = true
  await store.checkAll()
  expect(statusOf('codex')).toBe('not-installed')
  codexTooOld = false
  await store.checkAll()
  expect(statusOf('codex')).toBe('ready')
})

// Claude's adapter starts a session when Claude Code isn't signed in, and only the first prompt
// failed: the check said Ready, and a new user's first message was what found out. The check
// now asks the session (AgentSession.signInRequired), so the chat's setup step asks first.

test('Claude Code that starts signed out reads Not signed in, with its sign-in, not Ready', async () => {
  setPrefs({ disabledAgents: [] })
  saysSignedOut.add('claude')
  store = new AgentHealthStore()
  await store.checkOnLaunch('claude')
  const claude = store.list().find((agent) => agent.id === 'claude')
  expect(claude?.status).toBe('signed-out')
  expect(claude?.signIn).toEqual({
    methodId: 'claude-ai-login',
    label: 'Sign in with Claude Subscription',
  })
  expect(claude?.models).toBeNull()
  // Nothing worked yet: not counted as connected, and counted as signed out.
  expect(tracked.some(({ event }) => event === 'agent_connected')).toBe(false)
  expect(
    tracked.some(
      ({ event, props }) =>
        event === 'agent_unavailable' && (props as { reason: string }).reason === 'signed_out',
    ),
  ).toBe(true)
})

test('setting it up from there runs its sign-in, then it’s ready and counted as connected', async () => {
  setPrefs({ disabledAgents: [] })
  saysSignedOut.add('claude')
  store = new AgentHealthStore()
  await store.checkOnLaunch('claude')
  await store.connect('claude')
  expect(signIns).toEqual([['auth', 'login', '--claudeai']])
  expect(statusOf('claude')).toBe('ready')
  expect(tracked).toContainEqual({ event: 'agent_connected', props: { agent: 'claude' } })
})

// The browser's tab closed, a sign-in went on waiting for five minutes, and every press of its
// button joined that one: nothing happened. A second press starts it over.

/** Claude signed out, its sign-in waiting in a browser that never comes back. `at.now`: the clock. */
async function leftInBrowser() {
  setPrefs({ disabledAgents: [] })
  saysSignedOut.add('claude')
  const at = { now: 0 }
  store = new AgentHealthStore(() => at.now)
  await store.checkOnLaunch('claude')
  browser = new Promise(() => {})
  const first = store.connect('claude')
  await until(() => signIns.length === 1)
  expect(statusOf('claude')).toBe('signing-in')
  return { at, first }
}

for (const press of ['connect', 'signIn'] as const) {
  test(`a sign-in left behind in the browser starts over when pressed again (${press})`, async () => {
    const { at, first } = await leftInBrowser()
    at.now = 4_000
    browser = null
    const failures = tracked.length
    const seen = watch('claude')
    await store[press]('claude')
    expect(seen).toEqual(['checking', 'signed-out', 'signing-in', 'checking', 'ready'])
    expect(tracked.slice(failures).map(({ event }) => event)).toEqual(['agent_connected'])
    expect(ended).toEqual([1])
    expect(signIns.length).toBe(2)
    expect(statusOf('claude')).toBe('ready')
    await first
    expect(statusOf('claude')).toBe('ready')
  })
}

test('a double click on Sign in opens the browser once, also when starting over', async () => {
  const { at, first } = await leftInBrowser()
  at.now = 3_999
  void store.connect('claude')
  void store.signIn('claude')
  await pause(20)
  expect(ended).toEqual([])
  expect(signIns.length).toBe(1)
  at.now = 4_000
  void store.signIn('claude')
  void store.connect('claude')
  void store.signIn('claude')
  await first
  await until(() => signIns.length === 2)
  void store.signIn('claude')
  await pause(20)
  expect(ended).toEqual([1])
  expect(signIns.length).toBe(2)
  expect(statusOf('claude')).toBe('signing-in')
})

test('a sign-in that went through as it was pressed again counts, and isn’t asked twice', async () => {
  const { at } = await leftInBrowser()
  at.now = 60_000
  // Its login is saved, and it hasn't ended yet.
  saysSignedOut.delete('claude')
  await store.connect('claude')
  expect(statusOf('claude')).toBe('ready')
  expect(signIns.length).toBe(1)
})

test('a sign-in that failed can be pressed again at once', async () => {
  const { first } = await leftInBrowser()
  browser = null
  alive.get(1)?.()
  await first
  expect(statusOf('claude')).toBe('signed-out')
  await store.connect('claude')
  expect(signIns.length).toBe(2)
  expect(statusOf('claude')).toBe('ready')

  // Through the agent itself, too.
  signedOut.add('codex')
  await store.check('codex')
  failing.add('codex')
  await store.signIn('codex')
  expect(statusOf('codex')).toBe('error')
  failing.delete('codex')
  await store.connect('codex')
  expect(statusOf('codex')).toBe('ready')
})

test('closing Gui ends a sign-in', async () => {
  await leftInBrowser()
  store.dispose()
  expect(ended).toEqual([1])
})

test('closing Gui as it is pressed again starts no other', async () => {
  const { at } = await leftInBrowser()
  at.now = 60_000
  const again = store.connect('claude')
  store.dispose()
  await again
  await pause(20)
  expect(ended).toEqual([1])
  expect(signIns.length).toBe(1)
})

test('a sign-in through the agent itself starts over as well', async () => {
  setPrefs({ disabledAgents: [] })
  signedOut.add('codex')
  const at = { now: 0 }
  store = new AgentHealthStore(() => at.now)
  await store.checkOnLaunch('claude')
  slow = new Promise(() => {})
  void store.connect('codex')
  await until(() => statusOf('codex') === 'signing-in' && checks.running === 1)
  const before = started.length
  at.now = 1_000
  void store.signIn('codex')
  await pause(20)
  expect(started.length).toBe(before)
  at.now = 5_000
  slow = null
  const seen = watch('codex')
  await store.signIn('codex')
  expect(started.length).toBe(before + 2)
  expect(givenUp).toBe(1)
  // Ended by the press, not by the agent: never shown as failed, nor counted.
  expect(seen).toEqual(['checking', 'signed-out', 'signing-in', 'ready'])
  expect(statusOf('codex')).toBe('ready')
})

test('a sign-in in Terminal is opened there once until the user is back', async () => {
  setPrefs({ disabledAgents: [] })
  signInThere = true
  signedOut.add('opencode')
  store = new AgentHealthStore()
  await store.checkOnLaunch('claude')
  await store.check('opencode')
  await store.signIn('opencode')
  await store.signIn('opencode')
  expect(terminal).toEqual(['opencode login'])
  await store.onAppFocus()
  await until(() => statusOf('opencode') === 'signed-out')
  await store.signIn('opencode')
  expect(terminal.length).toBe(2)
})

// Check again on a Claude Code or Codex the user had to update used to set the agent up in the
// chat and on the start screen, which downloaded Gui's copy over the one they had just updated.

test('Check again on a too-old Codex the user just updated uses theirs, and downloads nothing', async () => {
  setPrefs({ disabledAgents: [] })
  codexTooOld = true
  store = new AgentHealthStore()
  await store.checkOnLaunch('claude')
  expect(store.list().find((agent) => agent.id === 'codex')?.install).toBe('update')

  // They ran `codex update`. A plain check still has the old version it found.
  codexTooOld = false
  await store.check('codex')
  expect(statusOf('codex')).toBe('not-installed')
  await store.checkAgain('codex')
  expect(statusOf('codex')).toBe('ready')
  expect(installs).toEqual([])
})

test('setting it up is what downloads Gui’s copy', async () => {
  setPrefs({ disabledAgents: [] })
  codexTooOld = true
  store = new AgentHealthStore()
  await store.checkOnLaunch('claude')
  await store.connect('codex')
  expect(installs).toEqual(['codex'])
})

// An agent in use that was signed out or missing is looked at again as the user comes back to Gui:
// they read "sign in" or "isn't installed", did that in a terminal, and nothing changed in Gui.

const AGAIN = 40
const back = () => new AgentHealthStore(Date.now, true, AGAIN)
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

test('signed in to in a terminal: ready on return, with nothing shown until then', async () => {
  setPrefs({ disabledAgents: [], agentId: 'claude' })
  saysSignedOut.add('claude')
  store = back()
  await store.checkOnLaunch('claude')
  const seen = watch('claude')
  // Back too early: asked, and the card and its button stay.
  await store.onAppFocus()
  await until(() => started.filter((id) => id === 'claude').length === 2)
  await pause(10)
  expect(seen).toEqual([])
  saysSignedOut.delete('claude')
  await store.onAppFocus()
  await until(() => statusOf('claude') === 'ready')
  expect(seen).toEqual(['ready'])
  expect(tracked).toContainEqual({ event: 'agent_connected', props: { agent: 'claude' } })
  // Codex isn't in use, and a ready agent isn't asked.
  const { length } = started
  await store.onAppFocus()
  await pause(AGAIN * 2)
  expect(started.length).toBe(length)
  expect(started.filter((id) => id === 'codex').length).toBe(1)
})

test('fifty window switches ask twice: at the first, and once after the last', async () => {
  setPrefs({ disabledAgents: [], agentId: 'claude' })
  saysSignedOut.add('claude')
  store = new AgentHealthStore(Date.now, true, 1000)
  await store.checkOnLaunch('claude')
  started.length = 0
  checks.most = 0
  for (let i = 0; i < 50; i++) await store.onAppFocus()
  await until(() => started.length > 0)
  await pause(50)
  expect(started).toEqual(['claude'])
  // The sign-in finished meanwhile: nobody has to come back once more.
  saysSignedOut.delete('claude')
  for (let i = 0; i < 400 && statusOf('claude') !== 'ready'; i++) await pause(10)
  expect(statusOf('claude')).toBe('ready')
  expect(started).toEqual(['claude', 'claude'])
  expect(checks.most).toBe(1)
})

test('an agent that can’t be reached stays signed out, with its button', async () => {
  setPrefs({ disabledAgents: [], agentId: 'claude' })
  saysSignedOut.add('claude')
  store = back()
  await store.checkOnLaunch('claude')
  const before = JSON.stringify(store.list())
  failing.add('claude')
  await store.onAppFocus()
  await until(() => started.filter((id) => id === 'claude').length === 2)
  await pause(10)
  expect(JSON.stringify(store.list())).toBe(before)
})

test('Sign in pressed while it is being asked goes ahead at once', async () => {
  setPrefs({ disabledAgents: [], agentId: 'claude' })
  saysSignedOut.add('claude')
  store = back()
  await store.checkOnLaunch('claude')
  let answer = () => {}
  slow = new Promise((resolve) => {
    answer = resolve
  })
  await store.onAppFocus()
  await until(() => started.filter((id) => id === 'claude').length === 2)
  const signIn = store.connect('claude')
  await until(() => signIns.length === 1)
  expect(givenUp).toBe(1)
  answer()
  await signIn
  expect(statusOf('claude')).toBe('ready')
  expect(signIns.length).toBe(1)
})

test('Sign in pressed just before it answers isn’t undone by the answer', async () => {
  setPrefs({ disabledAgents: [], agentId: 'claude' })
  saysSignedOut.add('claude')
  store = back()
  await store.checkOnLaunch('claude')
  report = new Promise(() => {})
  await store.onAppFocus()
  await until(() => started.filter((id) => id === 'claude').length === 2)
  await pause(10)
  let finish = () => {}
  browser = new Promise((resolve) => {
    finish = resolve
  })
  const seen = watch('claude')
  const signIn = store.connect('claude')
  report = null
  await pause(20)
  expect(seen).toEqual(['signing-in'])
  finish()
  await signIn
  expect(seen).toEqual(['signing-in', 'checking', 'ready'])
})

test('a login only a message found refused is not said to be ready again', async () => {
  setPrefs({ disabledAgents: [], agentId: 'claude' })
  saysSignedOut.add('claude')
  store = back()
  await store.checkOnLaunch('claude')
  // Signed in to since, and revoked later: a check can't tell, and would say ready.
  saysSignedOut.delete('claude')
  await store.check('claude')
  expect(statusOf('claude')).toBe('ready')
  store.signedOut('claude', new AgentAuthError('Login expired.', [CLAUDE_LOGIN]) as never)
  started.length = 0
  await store.onAppFocus()
  await pause(AGAIN)
  expect(started).toEqual([])
  expect(statusOf('claude')).toBe('signed-out')
})

test('an agent switched off, or not in use, is not asked', async () => {
  setPrefs({ disabledAgents: [], agentId: 'claude' })
  for (const id of ['claude', 'codex', 'opencode'] as const) signedOut.add(id)
  store = back()
  await store.checkOnLaunch('claude')
  await store.check('opencode')
  setPrefs({ disabledAgents: ['claude'] })
  started.length = 0
  await store.onAppFocus()
  await pause(AGAIN)
  expect(started).toEqual([])
  // An open tab's chat runs on it.
  store.inUse = (id) => id === 'opencode'
  signedOut.delete('opencode')
  await store.onAppFocus()
  await until(() => statusOf('opencode') === 'ready')
  expect(started).toEqual(['opencode'])
})

test('missing agents in use have the PATH read again, the others don’t', async () => {
  setPrefs({ disabledAgents: [], agentId: 'opencode' })
  missing.add('opencode').add('amp')
  store = back()
  await store.checkOnLaunch('opencode')
  expect(statusOf('opencode')).toBe('not-installed')
  await store.onAppFocus()
  await until(() => reads.length === 1)
  expect(reads).toEqual([false])
  // Its installer put a new folder on the PATH.
  nextPath = userData
  writeFileSync(join(userData, IS_WINDOWS ? 'opencode.exe' : 'opencode'), '', { mode: 0o755 })
  await store.onAppFocus()
  await until(() => reads.length === 2)
  expect(reads).toEqual([false, true])
  // On the PATH and still not usable: reading that again finds nothing new.
  await pause(AGAIN * 2)
  await store.onAppFocus()
  await pause(AGAIN * 2)
  expect(reads.length).toBe(2)
  setPrefs({ disabledAgents: ['opencode'] })
  path = '/none'
  await store.onAppFocus()
  await pause(AGAIN)
  expect(reads.length).toBe(2)
  setPrefs({ disabledAgents: [], agentId: 'claude' })
  await store.onAppFocus()
  await pause(AGAIN)
  expect(reads.length).toBe(2)
})

// Gui's download of an agent failed, so the user installed or updated it in a terminal. Only ones
// that read "not installed" were looked for: the failed download stayed, Try again went on
// downloading, and the message that waited for the agent never went out.

const healthOf = (id: AgentId) => store.list().find((agent) => agent.id === id)
const offline = async () => {
  throw new Error('No connection.')
}
/** Claude Code isn't there and Codex is too old, and Gui could download neither. */
async function failedDownloads() {
  setPrefs({ disabledAgents: [], agentId: 'claude' })
  noClaude = true
  codexTooOld = true
  download = offline
  store = back()
  await store.checkOnLaunch('claude')
  await Promise.all([store.connect('claude'), store.connect('codex')])
  expect(healthOf('claude')).toMatchObject({ status: 'error', install: 'install' })
  expect(healthOf('codex')).toMatchObject({ status: 'error', install: 'update' })
  expect(started).toEqual([])
}

for (const id of ['claude', 'codex'] as const) {
  test(`a failed download of ${id}, then their own from a terminal: used on their return`, async () => {
    await failedDownloads()
    const seen = watch(id)
    const before = JSON.stringify(store.list())
    // Back without it: why the download failed stays, and nothing flickers.
    for (let i = 0; i < 5; i++) await store.onAppFocus()
    expect(JSON.stringify(store.list())).toBe(before)
    expect(seen).toEqual([])

    if (id === 'claude') noClaude = false
    else codexTooOld = false
    // Two windows come forward, one after the other.
    await Promise.all([store.onAppFocus(), store.onAppFocus()])
    expect(seen).toEqual(['checking', 'ready'])
    expect(healthOf(id)).toMatchObject({ message: null, install: null })
    expect(started).toEqual([id])
    expect(installs.length).toBe(2)
  })
}

test('back while the download is tried again: it goes on, and nothing else starts', async () => {
  await failedDownloads()
  let fail = () => {}
  download = () =>
    new Promise((_resolve, reject) => {
      fail = () => reject(new Error('Still no connection.'))
    })
  const again = store.connect('claude')
  await until(() => statusOf('claude') === 'installing')
  noClaude = false
  const seen = watch('claude')
  await store.onAppFocus()
  await pause(10)
  expect(seen).toEqual([])
  expect(started).toEqual([])
  expect(reads).toEqual([])
  fail()
  await again
  expect(messageOf('claude')).toBe('Still no connection.')
  // It failed once more: theirs is found at the next return.
  await store.onAppFocus()
  expect(statusOf('claude')).toBe('ready')
  expect(started).toEqual(['claude'])
})

test('an agent that is there and fails for another reason isn’t started on every return', async () => {
  setPrefs({ disabledAgents: [], agentId: 'claude' })
  failing.add('claude')
  store = back()
  await store.checkOnLaunch('claude')
  expect(healthOf('claude')).toMatchObject({ status: 'error', install: null })
  const before = JSON.stringify(store.list())
  started.length = 0
  await store.onAppFocus()
  await pause(AGAIN * 2)
  expect(started).toEqual([])
  expect(reads).toEqual([])
  expect(JSON.stringify(store.list())).toBe(before)
})

test('after a failed download the PATH is read again too, for an installer’s new folder', async () => {
  await failedDownloads()
  await store.onAppFocus()
  await until(() => reads.length === 1)
  nextPath = userData
  writeFileSync(join(userData, IS_WINDOWS ? 'claude.exe' : 'claude'), '', { mode: 0o755 })
  await store.onAppFocus()
  await until(() => reads.length === 2)
  expect(reads).toEqual([false, true])
})

// After an update of Gui, whoever runs on a Claude Code or Codex that Gui installed goes on with
// it, and Gui fetches the one it's built for by itself: nothing asks, and nothing shows.

const FIRST = 30
const LATER = 60
const updated = () => new AgentHealthStore(Date.now, true, AGAIN, { first: FIRST, again: LATER })
const offering = (...names: string[]): ModelSettings => ({
  model: {
    id: 'model',
    value: names[0] ?? '',
    options: names.map((name) => ({ value: name, name, group: null })),
  },
  effort: null,
  provider: null,
  fast: null,
})

test('the newer one is fetched once Gui has settled, one after the other, without a word', async () => {
  setPrefs({ disabledAgents: [], agentId: 'claude' })
  versions.set('claude', '2.1.319')
  lists.set('claude', offering('opus-5'))
  store = updated()
  await store.checkOnLaunch('claude')
  expect(healthOf('claude')?.binary?.version).toBe('2.1.319')
  started.length = 0
  const shown = { claude: watch('claude'), codex: watch('codex') }
  let arrive = () => {}
  const arrived = new Promise<void>((resolve) => {
    arrive = resolve
  })
  fetchNewer = async (id) => {
    if (id !== 'claude') return null
    await arrived
    versions.set('claude', '2.1.355')
    binaries.delete('claude')
    lists.set('claude', offering('opus-5-6', 'sonnet-5-6'))
    return 'fetched'
  }
  const current = store.keepCurrent()
  await pause(FIRST / 3)
  expect(fetches).toEqual([])
  await until(() => fetches.length > 0)
  await pause(20)
  // Codex waits its turn, and what Settings says of Claude Code is still so.
  expect(fetches).toEqual(['claude'])
  expect(healthOf('claude')?.binary?.version).toBe('2.1.319')
  arrive()
  await current
  expect(fetches).toEqual(['claude', 'codex'])
  // New chats run on it: its version, and the models it has.
  expect(healthOf('claude')?.binary).toEqual({ source: 'gui', version: '2.1.355' })
  expect(store.listedModels('claude')).toEqual(offering('opus-5-6', 'sonnet-5-6'))
  expect(started).toEqual(['claude'])
  expect(shown).toEqual({ claude: ['ready'], codex: ['ready'] })
  // Nobody pressed Install.
  expect(installs).toEqual([])
  expect(tracked).toEqual([])
})

test('what doesn’t work out is tried again after a pause, not at once, and changes nothing', async () => {
  setPrefs({ disabledAgents: [], agentId: 'claude' })
  store = updated()
  await store.checkOnLaunch('claude')
  const before = JSON.stringify(store.list())
  const at: number[] = []
  fetchNewer = async (id) => {
    if (id === 'codex') return null
    at.push(performance.now())
    return at.length < 3 ? 'again' : null
  }
  await store.keepCurrent()
  expect(at.length).toBe(3)
  for (const i of [1, 2]) expect((at[i] ?? 0) - (at[i - 1] ?? 0)).toBeGreaterThan(LATER - 5)
  expect(JSON.stringify(store.list())).toBe(before)
})

test('not for an agent that’s switched off', async () => {
  setPrefs({ disabledAgents: ['claude'], agentId: 'codex' })
  store = updated()
  await store.checkOnLaunch('codex')
  await store.keepCurrent()
  expect(fetches).toEqual(['codex'])
})

test('quitting Gui stops the download, and none begins after that', async () => {
  setPrefs({ disabledAgents: [], agentId: 'claude' })
  store = updated()
  await store.checkOnLaunch('claude')
  let stopped = false
  fetchNewer = (_id, signal) =>
    new Promise((resolve) => {
      signal.addEventListener('abort', () => {
        stopped = true
        resolve('again')
      })
    })
  const current = store.keepCurrent()
  await until(() => fetches.length === 1)
  store.dispose()
  await current
  expect(stopped).toBe(true)
  await pause(LATER * 1.5)
  expect(fetches).toEqual(['claude'])
})

test('Check again pressed while the newer one’s models are read goes ahead at once', async () => {
  setPrefs({ disabledAgents: [], agentId: 'claude' })
  store = updated()
  await store.checkOnLaunch('claude')
  started.length = 0
  fetchNewer = async (id) => (id === 'claude' ? 'fetched' : null)
  let answer = () => {}
  slow = new Promise((resolve) => {
    answer = resolve
  })
  const current = store.keepCurrent()
  await until(() => started.length === 1)
  const seen = watch('claude')
  const check = store.checkAgain('claude')
  await until(() => started.length === 2)
  expect(givenUp).toBe(1)
  answer()
  await Promise.all([check, current])
  expect(seen).toEqual(['checking', 'ready'])
})

// Which agents there are, for a first start (first-agent.ts): Claude Code and Codex are looked for
// on their own, after the rest, and read as there until then.
const onlyThere = (...ids: AgentId[]) => {
  for (const { id } of AGENTS) if (!ids.includes(id)) missing.add(id)
}

test('what’s installed is only told once Claude Code and Codex have been looked for too', async () => {
  onlyThere('claude', 'codex', 'antigravity')
  noClaude = true
  store = new AgentHealthStore()
  const told: string[] = []
  store.on('change', () => {
    const now = JSON.stringify(store.installed())
    if (told.at(-1) !== now) told.push(now)
  })
  expect(store.installed()).toBeNull()
  await store.checkOnLaunch('claude')
  expect(told).toEqual(['null', '["codex","antigravity"]'])
  // Looked for again (Check again), it stays known.
  await store.checkAll()
  expect(told).toEqual(['null', '["codex","antigravity"]'])
})

test('an agent that’s there but not ready is installed; one Gui could download, or that’s off, isn’t', async () => {
  onlyThere('claude', 'codex', 'grok', 'pi')
  setPrefs({ disabledAgents: ['pi'] })
  // Their own Codex, too old for Gui, is still the one they use.
  codexTooOld = true
  noClaude = true
  signedOut.add('grok')
  store = new AgentHealthStore()
  await store.checkOnLaunch('grok')
  expect(statusOf('grok')).toBe('signed-out')
  expect(statusOf('codex')).toBe('not-installed')
  expect(store.installed()).toEqual(['codex', 'grok'])
})
