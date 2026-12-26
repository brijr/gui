import { afterEach, beforeEach, expect, mock, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AGENTS, type AgentHealth, type AgentId, type ModelSettings } from '../../src/shared/types'

// Isolated process, run by tests/agent-status.test.ts with `bun test`: the store starts agent
// sessions and finds their CLIs, which are stubbed here, and a run keeps the first stubs it
// loads.
//
// An agent switched off in Settings isn't checked. It used to be marked "checking" on launch
// all the same and stayed so, and switching it on again didn't check it: only an agent whose
// status is still unknown is checked then.

let userData = ''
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
/** Usage events sent */
const tracked: { event: string; props: unknown }[] = []
/** Agents whose CLI Gui downloaded */
const installs: AgentId[] = []
/** The user's own Codex is below Gui's floor, until they update it */
let codexTooOld = false
/** What `agentBinary` found, until `forgetBinaries` (as in agent-binaries.ts) */
const binaries = new Map<AgentId, unknown>()
function findBinary(id: AgentId) {
  return id === 'codex' && codexTooOld
    ? {
        kind: 'missing',
        found: { path: '/x/codex', version: '0.160.0' },
        mismatch: 'older',
        needed: '0.164.0',
      }
    : { kind: 'ready', binary: { path: '', version: '1', source: 'own' } }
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
        installed: true,
        installUrl: null,
        terminalSignIn: null,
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
    constructor(readonly agentId: AgentId) {}
    async start() {
      started.push(this.agentId)
      checks.running++
      checks.most = Math.max(checks.most, checks.running)
      await new Promise((resolve) => setTimeout(resolve, 2))
      checks.running--
      if (gone.has(this.agentId)) throw new AgentMissingError(`${this.agentId} isn't installed.`)
      if (signedOut.has(this.agentId)) throw new AgentAuthError(`Sign in to ${this.agentId}.`)
      return { models: lists.get(this.agentId) ?? null }
    }
    async signInRequired() {
      return saysSignedOut.has(this.agentId)
        ? new AgentAuthError(`${this.agentId} is not signed in.`, [CLAUDE_LOGIN])
        : null
    }
    async setConfigOption(configId: string, value: string) {
      switched.push([configId, value])
      return null
    }
    dispose() {}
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
    saysSignedOut.delete('claude')
    const child = new EventEmitter() as EventEmitter & { pid: number; exitCode: number | null }
    child.pid = 1
    child.exitCode = null
    setTimeout(() => {
      child.exitCode = 0
      child.emit('exit', 0)
    }, 2)
    return child
  },
  killProcessGroup: () => undefined,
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
  installAgentBinary: async (id: AgentId) => {
    installs.push(id)
  },
  missingMessage: () => '',
  pinnedAgent: (id: AgentId) => (id === 'claude' || id === 'codex' ? id : null),
  requireAgentBinary: async () => ({ path: '', version: '1', source: 'own' }),
}))
mock.module('../../src/main/shell-env', () => ({ getShellEnv: async () => ({}) }))
mock.module('../../src/main/terminal', () => ({ runInTerminal: async () => undefined }))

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
  tracked.length = 0
  installs.length = 0
  lists.clear()
  switched.length = 0
  checks.most = 0
  scanning = Promise.resolve()
  codexTooOld = false
  binaries.clear()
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
