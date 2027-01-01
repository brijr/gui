import { EventEmitter } from 'node:events'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { app, clipboard } from 'electron'
import { IS_WINDOWS } from '../shared/platform'
import {
  AGENTS,
  type AgentHealth,
  type AgentId,
  type AgentModelList,
  FAST_MODE,
  type ModelSettings,
} from '../shared/types'
import {
  AgentAuthError,
  AgentSession,
  type AuthMethod,
  forgetVersions,
  installedVersion,
} from './agent'
import {
  AgentMissingError,
  agentBinary,
  fetchNewer,
  forgetBinaries,
  type InstallProgress,
  installAgentBinary,
  missingMessage,
  type PinnedAgentId,
  pinnedAgent,
  requireAgentBinary,
} from './agent-binaries'
import { type AgentDefinition, listAgents } from './agents'
import { track } from './analytics'
import { type AgentUnavailable, agentUnavailable, usageAgent } from './analytics-queue'
import { diskFile } from './coalesced-file'
import { openExternal } from './desktop-open'
import { AgentInWslError, AgentTooOldError, describeError, TimeoutError } from './errors'
import { findExecutable } from './executables'
import { ModelCache } from './model-cache'
import { getPrefs, isAgentEnabled, prefsEvents, savedAgentSettings } from './prefs'
import type { ChildProcess } from './process'
import { killProcessGroup, spawnProcess } from './process'
import { getShellEnv, refreshShellEnv } from './shell-env'
import { runInTerminal } from './terminal'

const CHECK_TIMEOUT_MS = 45_000
/**
 * How long a check waits, once the session is up, for the agent to say whether it's signed in
 * (AgentSession.signInRequired). Claude's adapter reads its CLI's login as it starts and gives
 * up after 5 seconds; its answer is usually in before the session is.
 */
const AUTH_REPORT_MS = 5_000
/** For the check's switch to the user's provider: listing it is a nicety, not the check. */
const PROVIDER_TIMEOUT_MS = 10_000
/** Browser sign-in waits on the user. */
const SIGN_IN_TIMEOUT_MS = 5 * 60_000
/** A press this soon after the last is a double click, or the browser is still opening. */
const SIGN_IN_AGAIN_MS = 4_000
/** Browser-based sign-in methods Gui can drive; API keys belong in the user's environment. */
const SIGN_IN_METHODS = [
  'claude-ai-login',
  'chat-gpt',
  'chatgpt',
  'browser',
  'oauth',
  'claude-ai',
  'login',
]
/** Marks a sign-in Gui starts in Terminal rather than through the agent. */
const TERMINAL_SIGN_IN = 'gui:terminal'
/** Agents whose CLI Gui pins and can install; checked on every launch. */
const PINNED: readonly PinnedAgentId[] = ['claude', 'codex']
/**
 * The other enabled agents are checked after launch, this many at a time: each check starts
 * that agent's CLI.
 */
const BACKGROUND_CHECKS = 2
/**
 * The background checks skip an agent a check found less than this long ago: its models from
 * then are listed, and it's checked when the user picks it.
 */
const BACKGROUND_CHECK_AGE_MS = 24 * 60 * 60_000
/** Download progress is pushed to every window; a 100 MB download has thousands of chunks. */
const PROGRESS_INTERVAL_MS = 150
/**
 * As the user comes back to Gui, agents in use that weren't signed in or installed are looked at
 * again (`lookAgain`), this long after the last look at the soonest: a look starts the agent, or
 * the login shell. Whoever comes back sooner has it once that's over.
 */
const LOOK_AGAIN_MS = 10_000
/**
 * After an update of Gui: when it fetches the Claude Code or Codex it's built for (`keepCurrent`),
 * counted from when it has settled, and how long it waits after a download that didn't work out.
 */
const FETCH_MS = { first: 60_000, again: 60 * 60_000 }
/** An agent that becomes ready from one of these was just connected (usage data, analytics.ts). */
const NOT_CONNECTED = new Set<AgentHealth['status']>([
  'not-installed',
  'installing',
  'signed-out',
  'signing-in',
])

const noopHandlers = {
  onUpdate: () => undefined,
  onPermission: (_request: unknown, resolve: (optionId: string | null) => void) => resolve(null),
  onExit: () => undefined,
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string) {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new TimeoutError(message, null)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

function killGroup(child: ChildProcess) {
  if (child.pid === undefined || child.exitCode !== null) return
  killProcessGroup(child.pid, 'SIGTERM', true)
}

/**
 * No CLI Gui can run was found: missing, or Gui's download of it failed (`install` stays set until
 * one is found, so any other error has none).
 */
const notThere = ({ status, install }: AgentHealth) =>
  status === 'not-installed' || (status === 'error' && install !== null)

const onlyIfInstalled = (id: AgentId) =>
  AGENTS.some((agent) => agent.id === id && agent.onlyIfInstalled === true)

const unchecked = (
  agent: Pick<AgentHealth, 'id' | 'name' | 'command' | 'installUrl'>,
  installed: boolean,
): AgentHealth => ({
  ...agent,
  enabled: isAgentEnabled(agent.id),
  status: installed ? 'unknown' : 'not-installed',
  message: null,
  detail: null,
  signIn: null,
  install: null,
  progress: null,
  update: null,
  binary: null,
  models: null,
})

/**
 * Every agent Gui knows (built in and from agents.json), whether it's installed, and
 * whether it can start a session, checked by actually starting one in an empty folder.
 * No prompt is sent, so checking costs no usage. Also sets agents up when the user asks:
 * downloads Claude Code or Codex, and runs sign-in.
 */
export class AgentHealthStore extends EventEmitter<{ change: [health: AgentHealth[]] }> {
  /** Every agent by id, once first used; see `health`. */
  private known: Map<AgentId, AgentHealth> | null = null
  /** Which CLIs are on the PATH has been looked at once: until then every agent reads as there */
  private scanned = false
  private running = new Map<AgentId, Promise<void>>()
  /** Sign-in methods the agent offered when it said the user isn't signed in */
  private methods = new Map<AgentId, AuthMethod>()
  /** Scans run one after another, so one asked for after a change sees that change. */
  private scans: Promise<void> = Promise.resolve()
  /** Why agents.json couldn't be read, if it couldn't */
  customError: string | null = null
  /** Probe processes still alive; detached, so they'd outlive the app if not stopped. */
  private sessions = new Set<AgentSession>()
  /** Browser sign-ins under way: since when, and what ends the process Gui started for one */
  private signIns = new Map<AgentId, { since: number; end: () => void }>()
  /** Of those, ended by a second press: that isn't the agent failing */
  private startingOver = new Set<AgentId>()
  private downloads = new Set<AbortController>()
  private lastProgress = new Map<AgentId, number>()
  private disposed = false
  /** Each agent's reasons it couldn't be used that usage data has counted this launch */
  private unavailable = new Set<string>()
  /** Agents whose sign-in can run in Terminal, from the catalog */
  private terminalSignIns = new Map<AgentId, NonNullable<AgentDefinition['terminalSignIn']>>()
  /** Signing in in Terminal right now; checked again when the user comes back to Gui */
  private awaitingTerminal = new Set<AgentId>()
  /**
   * Agents whose own check found them signed out, so another can tell when that's over. When only
   * a message did (its login was revoked), a check may well say ready.
   */
  private foundSignedOut = new Set<AgentId>()
  /** Checks nothing shows of (`probe`); what the user asks of the agent ends its */
  private asking = new Map<AgentId, AgentSession>()
  /** `lookAgain` under way, and whether the user came back since it began */
  private looking = false
  private cameBack = false
  /** Each agent's model list from its last check, this launch's or an earlier one's */
  private modelCache = new ModelCache(
    () => join(app.getPath('userData'), 'agent-models.json'),
    diskFile(() => join(app.getPath('userData'), 'agent-models.json')),
  )

  /**
   * Whether `id` is the agent in use: the one a chat would run with. index.ts adds the open
   * tabs' chats; until then (and in tests), the default agent new chats start on.
   */
  inUse: (id: AgentId) => boolean = (id) => getPrefs().agentId === id

  /**
   * `now` is the clock the background checks go by. `opensTerminal`: Gui can run a command in the
   * user's terminal (`runInTerminal`), which it can't on Windows.
   */
  constructor(
    private readonly now: () => number = Date.now,
    private readonly opensTerminal = !IS_WINDOWS,
    private readonly lookAgainMs = LOOK_AGAIN_MS,
    private readonly fetchMs = FETCH_MS,
  ) {
    super()
    // Every window and every chat listens.
    this.setMaxListeners(0)
    prefsEvents.on('change', () => this.syncEnabled())
  }

  /**
   * The built-in agents until the first scan. Made on first use rather than when this
   * module is imported: whether each is enabled comes from prefs, and index.ts moves
   * userData only after its imports have run.
   */
  private get health() {
    this.known ??= new Map(
      AGENTS.map((agent) => [
        agent.id,
        unchecked({ ...agent, command: null, installUrl: null }, true),
      ]),
    )
    return this.known
  }

  list(): AgentHealth[] {
    return [...this.health.values()]
  }

  /**
   * The agents to offer, in menus, pickers and Settings: every one, but an `onlyIfInstalled` agent
   * just where it was found. It stays while it's in use (`current`: by the chat that asks), so it
   * never goes from under anyone. Until the first scan is over, one that was here at the last
   * launch counts as found.
   */
  offered(current: AgentId | null = null): AgentHealth[] {
    return this.list().filter(({ id, status }) => {
      if (!onlyIfInstalled(id) || id === current || this.inUse(id)) return true
      return this.scanned ? status !== 'not-installed' : this.modelCache.has(id)
    })
  }

  has(id: AgentId) {
    return this.health.has(id)
  }

  /**
   * The agents there are on this computer and switched on. Null until that's known: the first scan
   * is over, and Claude Code and Codex, which it doesn't look for, have been. A Claude Code too old
   * for Gui is there all the same: it's the one its owner uses.
   */
  installed(): AgentId[] | null {
    const agents = this.list().filter((agent) => agent.enabled)
    const lookingFor = ({ id, status, binary, install }: AgentHealth) =>
      pinnedAgent(id) !== null &&
      (status === 'unknown' || status === 'checking') &&
      binary === null &&
      install === null
    if (!this.scanned || agents.some(lookingFor)) return null
    const there = ({ status, install }: AgentHealth) =>
      install === 'update' || (status !== 'not-installed' && install === null)
    return agents.filter(there).map((agent) => agent.id)
  }

  /** Re-reads agents.json and which CLIs are on PATH, without starting any agent. */
  rescan() {
    this.scans = this.scans.then(() => this.scan()).catch(() => undefined)
    return this.scans
  }

  /**
   * Checks every installed agent, including whether the user installed or updated a
   * pinned CLI. Starting a session leaves an empty one in some agents' own history, so
   * this runs when the user asks rather than on every launch.
   */
  async checkAll() {
    if (this.disposed) return
    forgetBinaries()
    forgetVersions()
    await this.rescan()
    await Promise.all(
      this.list()
        .filter((agent) => agent.enabled && this.checkable(agent))
        .map((agent) => this.check(agent.id)),
    )
  }

  /** On launch: Claude Code, Codex, and the one the user picked, when they're enabled. */
  async checkOnLaunch(preferred: AgentId) {
    if (this.disposed) return
    const targets = [...new Set([...PINNED, preferred])]
    // Finding what's installed takes a moment; say it's being checked rather than not. Only
    // of agents that are switched on: the others aren't checked, and would say so for good.
    for (const id of targets) {
      const agent = this.health.get(id)
      if (agent?.enabled && agent.status === 'unknown') this.set(id, { status: 'checking' })
    }
    await this.rescan()
    await Promise.all(
      targets.map((id) => {
        const agent = this.health.get(id)
        if (agent?.enabled && this.checkable(agent)) return this.check(id)
        // Switched off meanwhile: it isn't checked, so it stops saying it is, and is checked
        // when it's switched on again.
        if (agent?.status === 'checking' && !this.running.has(id)) {
          this.set(id, { status: 'unknown' })
        }
        return undefined
      }),
    )
  }

  /**
   * After launch: every other enabled agent, a few at a time, so the picker can list and search
   * every agent's models. Only agents whose state isn't known yet, and that a check hasn't found
   * in the last day (those list their models from then); no prompt is sent.
   */
  async checkInBackground() {
    if (this.disposed) return
    await this.rescan()
    const now = this.now()
    const queue = this.list()
      .filter((agent) => agent.enabled && agent.status === 'unknown' && this.checkable(agent))
      .filter((agent) => !this.modelCache.fresh(agent.id, now, BACKGROUND_CHECK_AGE_MS))
      .map((agent) => agent.id)
    const next = async () => {
      for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
        const agent = this.health.get(id)
        if (this.disposed) return
        if (agent?.enabled && agent.status === 'unknown') await this.check(id)
      }
    }
    await Promise.all(Array.from({ length: BACKGROUND_CHECKS }, next))
  }

  /**
   * After an update of Gui, without a word: fetches the Claude Code or Codex it's built for, one
   * after the other, for whoever runs on a copy Gui installed before (`fetchNewer`). Without a
   * connection, say, that one goes on, and this tries again after a pause.
   */
  async keepCurrent() {
    if (this.disposed) return
    const stop = new AbortController()
    this.downloads.add(stop)
    try {
      for (let wait = this.fetchMs.first, again = true; again; wait = this.fetchMs.again) {
        await sleep(wait, undefined, { ref: false, signal: stop.signal })
        again = false
        for (const id of PINNED) {
          if (stop.signal.aborted || !this.health.get(id)?.enabled) continue
          const went = await fetchNewer(id, stop.signal)
          if (went === 'again') again = true
          if (went === 'fetched') await this.nowOn(id)
        }
      }
    } catch (error) {
      if (!stop.signal.aborted) console.error('[gui] fetching a newer agent failed', error)
    } finally {
      this.downloads.delete(stop)
    }
  }

  /** New chats run on the copy `keepCurrent` fetched: its version, and the models it has. */
  private async nowOn(id: PinnedAgentId) {
    await this.running.get(id)
    const found = await agentBinary(id)
    if (found.kind !== 'ready' || !this.health.get(id)?.binary) return
    const { source, version } = found.binary
    this.set(id, { binary: { source, version } })
    const still = () => this.health.get(id)?.status === 'ready' && !this.running.has(id)
    if (still()) await this.probe(id, undefined, still)
  }

  /**
   * The agent's models to list: its check's, or while it hasn't been checked this launch (or
   * is being checked), the last list a check found. Null once a check finds it can't run.
   */
  listedModels(id: AgentId): AgentModelList | ModelSettings | null {
    const agent = this.health.get(id)
    if (!agent) return null
    if (agent.models) return agent.models
    const waiting = agent.status === 'unknown' || agent.status === 'checking'
    return waiting ? this.modelCache.get(id) : null
  }

  /** Checks an agent the user just picked, unless its state is already known. */
  ensureChecked(id: AgentId) {
    const agent = this.health.get(id)
    if (agent?.enabled && agent.status === 'unknown') void this.check(id)
  }

  check(id: AgentId) {
    if (this.disposed) return Promise.resolve()
    return this.exclusive(id, () => this.probe(id, undefined))
  }

  /**
   * The user's Check again for one agent: looks for its CLI again first, as `checkAll` does, so
   * a Claude Code or Codex they just updated (or an agent they just installed) is found. It never
   * downloads anything.
   */
  async checkAgain(id: AgentId) {
    if (this.disposed) return
    const pinned = pinnedAgent(id)
    if (pinned) forgetBinaries(pinned)
    forgetVersions()
    await this.rescan()
    await this.check(id)
  }

  /**
   * Claude Code and Codex: downloads the CLI into Gui's data folder, then checks it
   * (usually: sign in next). Other agents: opens their official install page.
   */
  install(id: AgentId) {
    const pinned = pinnedAgent(id)
    if (!pinned) {
      const url = this.health.get(id)?.installUrl
      if (url?.startsWith('https://')) void openExternal(url)
      return Promise.resolve()
    }
    if (this.disposed || !this.health.get(id)?.install) return Promise.resolve()
    return this.exclusive(id, async () => {
      const download = new AbortController()
      this.downloads.add(download)
      this.set(id, {
        status: 'installing',
        message: null,
        detail: null,
        progress: { received: 0, total: null },
      })
      try {
        await installAgentBinary(
          pinned,
          (progress) => this.setProgress(id, progress),
          download.signal,
        )
      } catch (error) {
        if (!download.signal.aborted) {
          const { message, detail } = describeError(error)
          this.set(id, { status: 'error', progress: null, message, detail })
        }
        return
      } finally {
        this.downloads.delete(download)
      }
      this.set(id, { progress: null })
      await this.probe(id, undefined)
    })
  }

  /**
   * Everything it takes to get the agent working, as one step: checks it if it hasn't been,
   * downloads it if Gui can (other agents: opens their install page), then runs its sign-in.
   * Stops at the first step that needs the user elsewhere or fails; its health says which. The
   * user's own CLI is updated only when they were shown it's too old, not when a check here
   * finds out.
   */
  async connect(id: AgentId) {
    const status = () => this.health.get(id)
    if (this.disposed || !status()?.enabled) return
    if (this.signIns.has(id)) return this.signIn(id)
    if (status()?.status === 'too-old') return this.update(id)
    // Joins a check already running (on launch, say) rather than starting another.
    if (status()?.status === 'unknown' || status()?.status === 'checking') await this.check(id)
    const agent = status()
    if (!agent) return
    const installs = agent.install || (agent.inWsl && agent.installUrl)
    if (agent.status === 'not-installed' || (agent.status === 'error' && installs)) {
      await this.install(id)
    } else if (agent.status === 'error' || (agent.status === 'signed-out' && !agent.signIn)) {
      await this.check(id)
    }
    const next = status()
    if (next?.status === 'signed-out' && next.signIn) await this.signIn(id)
  }

  /**
   * Runs the agent's own sign-in flow (usually opens the browser), then re-checks. Pressed again
   * while that waits, its browser tab may be gone: it's ended, and starts over unless it went
   * through at that very moment.
   */
  async signIn(id: AgentId): Promise<void> {
    const going = this.signIns.get(id)
    if (going) {
      const over = this.running.get(id)
      if (this.now() - going.since < SIGN_IN_AGAIN_MS) return over
      this.startingOver.add(id)
      going.end()
      await over
      this.startingOver.delete(id)
      if (this.health.get(id)?.status !== 'ready') await this.check(id)
    }
    const methodId = this.health.get(id)?.signIn?.methodId
    if (!methodId || this.disposed) return
    if (methodId === TERMINAL_SIGN_IN) return this.signInInTerminal(id)
    const method = this.methods.get(id)
    const pinned = pinnedAgent(id)
    return this.exclusive(id, async () => {
      if (!method?.terminalArgs || !pinned) {
        await this.probe(id, methodId)
        return
      }
      this.set(id, {
        status: 'signing-in',
        message: 'Continue in your browser to sign in…',
        detail: null,
      })
      try {
        await this.runSignIn(pinned, method.terminalArgs)
      } catch (error) {
        if (this.startingOver.has(id)) return
        const { message, detail } = describeError(error)
        this.set(id, { status: 'signed-out', message, detail })
        return
      }
      await this.probe(id, undefined)
    })
  }

  /**
   * The user came back to Gui: pick up agents installed or updated meanwhile, and re-check
   * ones they were signing in to in Terminal (and the default agent, if it's new here).
   */
  async onAppFocus() {
    if (this.disposed) return
    await this.rescan()
    const ids = new Set(this.awaitingTerminal)
    this.awaitingTerminal.clear()
    const preferred = this.health.get(getPrefs().agentId)
    if (preferred?.enabled && preferred.status === 'unknown') ids.add(preferred.id)
    for (const id of await this.newlyInstalled()) ids.add(id)
    const checks = [...[...ids].map((id) => this.check(id)), this.checkUpdated()]
    this.cameBack = true
    if (!this.looking) void this.lookAgain()
    await Promise.all(checks)
  }

  /**
   * Whether an agent in use was signed in to, or installed, in a terminal since. Nothing shows
   * until it was: mostly it wasn't, and the user is back for something else.
   */
  private async lookAgain() {
    this.looking = true
    try {
      while (this.cameBack && !this.disposed) {
        this.cameBack = false
        const signedOut = this.list().filter(({ id }) => this.mayAskAgain(id))
        const missing = this.list().filter(
          (agent) => agent.enabled && notThere(agent) && this.inUse(agent.id),
        )
        if (signedOut.length === 0 && missing.length === 0) return
        for (const { id } of signedOut) {
          const may = () => this.mayAskAgain(id)
          if (may()) await this.probe(id, undefined, may)
        }
        if (missing.length > 0) await this.readPathFor(missing)
        await new Promise((resolve) => setTimeout(resolve, this.lookAgainMs))
      }
    } catch (error) {
      console.error('[gui] looking at the agents again failed', error)
    } finally {
      this.looking = false
    }
  }

  private mayAskAgain(id: AgentId) {
    const agent = this.health.get(id)
    if (!agent?.enabled || agent.status !== 'signed-out' || this.running.has(id)) return false
    return this.inUse(id) && this.foundSignedOut.has(id) && !this.disposed
  }

  /**
   * An installer may have put a new folder on the PATH: reads it again for these, unless they're on
   * the one there is (and can't be used). With one found, `onAppFocus` runs again (index.ts).
   */
  private async readPathFor(missing: AgentHealth[]) {
    const commands = missing.map(({ id, command }) => command ?? pinnedAgent(id) ?? id)
    const onPath = async (path: string | undefined, command: string) =>
      (await findExecutable(command, path, { wait: false })) !== null
    const { PATH } = await getShellEnv()
    const wanted: string[] = []
    for (const command of commands) if (!(await onPath(PATH, command))) wanted.push(command)
    if (wanted.length === 0) return
    await refreshShellEnv(async (env) => {
      const found = await Promise.all(wanted.map((command) => onPath(env.PATH, command)))
      return found.includes(true)
    }, false)
  }

  /**
   * Agents shown as too old that the user has since updated, with Gui's button or on their own.
   * Reads each one's version without a visible "Checking", and checks it once that changed: it's
   * ready, or still too old and its card names the new version.
   */
  private async checkUpdated() {
    await Promise.all(
      this.list().map(async ({ id, enabled, update }) => {
        if (!enabled || !update) return
        const version = await installedVersion(id).catch(() => null)
        const agent = this.health.get(id)
        const changed = version && agent?.update && version !== agent.update.version
        if (changed && agent.enabled) await this.check(id)
      }),
    )
  }

  /**
   * Claude Code or Codex shown as missing, or whose download failed, that the user has since
   * installed (or updated) themselves. Only looks for the CLI, without a visible "Checking", so
   * focusing Gui doesn't flicker every missing agent, or take away why a download failed.
   */
  private async newlyInstalled() {
    const found: AgentId[] = []
    for (const agent of this.list()) {
      const pinned = pinnedAgent(agent.id)
      if (!pinned || !agent.enabled || !notThere(agent)) continue
      if (this.running.has(agent.id)) continue
      forgetBinaries(pinned)
      const binary = await agentBinary(pinned).catch(() => null)
      if (binary?.kind === 'ready') found.push(agent.id)
    }
    return found
  }

  /** Stops every check, download and sign-in in progress (a sign-in would outlive Gui). */
  dispose() {
    this.modelCache.flushSync()
    this.disposed = true
    for (const session of this.sessions) session.dispose()
    this.sessions.clear()
    for (const { end } of this.signIns.values()) end()
    this.signIns.clear()
    for (const download of this.downloads) download.abort()
    this.downloads.clear()
  }

  /**
   * Claude Code and Codex are always worth checking (a missing CLI is installable);
   * other agents only once their CLI is on PATH.
   */
  private checkable(agent: AgentHealth) {
    return agent.status !== 'not-installed' || pinnedAgent(agent.id) !== null
  }

  /**
   * One operation per agent at a time; a second request joins the one in progress. It never
   * rejects, since most callers don't wait on it: what it didn't expect is the agent's error.
   */
  private exclusive(id: AgentId, run: () => Promise<void>) {
    const pending = this.running.get(id)
    if (pending) return pending
    this.asking.get(id)?.dispose()
    const task = run()
      .catch((error: unknown) => this.unexpected(id, error))
      .finally(() => this.running.delete(id))
    this.running.set(id, task)
    return task
  }

  /** A check, download or sign-in failed where it didn't catch it: shown, never thrown. */
  private unexpected(id: AgentId, error: unknown) {
    console.error(`[gui] setting up ${id} failed`, error)
    try {
      this.countUnavailable(id, agentUnavailable(error))
      const { message, detail } = describeError(error)
      this.set(id, { status: 'error', message, detail, progress: null, models: null })
    } catch (again) {
      console.error(`[gui] ${id} could not show that it failed`, again)
    }
  }

  private async signInInTerminal(id: AgentId) {
    const agent = this.health.get(id)
    const login = this.terminalSignIns.get(id)
    // Pressed twice: Terminal already has it, until the user is back in Gui.
    if (!agent || !login || this.awaitingTerminal.has(id)) return
    await runInTerminal(login.command, `Signing in to ${agent.name}. ${login.hint}`)
    this.awaitingTerminal.add(id)
    this.set(id, {
      status: 'signing-in',
      message: 'Continue in Terminal to sign in, then come back to Gui.',
      detail: null,
    })
  }

  /** Runs the agent's own update in the user's terminal, or copies it where Gui can't open one. */
  private async update(id: AgentId) {
    const agent = this.health.get(id)
    if (!agent?.update) return
    const { command, inTerminal } = agent.update
    if (!inTerminal) return clipboard.writeText(command)
    await runInTerminal(command, `Updating ${agent.name}.`)
    if (this.health.get(id)?.status !== 'too-old') return
    this.set(id, {
      status: 'updating',
      message: 'Updating in Terminal. Come back to Gui when it’s done.',
    })
  }

  /**
   * Terminal sign-in an agent offers over ACP: the adapter's `--cli <args>` hands the
   * arguments to its CLI, so run that CLI directly. It opens the browser and exits 0
   * once the user has signed in.
   */
  private async runSignIn(id: PinnedAgentId, args: string[]) {
    const binary = await requireAgentBinary(id)
    const env = await getShellEnv()
    if (this.disposed) return
    const child = spawnProcess(binary.path, args[0] === '--cli' ? args.slice(1) : args, {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    })
    this.signIns.set(id, { since: this.now(), end: () => killGroup(child) })
    let output = ''
    const collect = (chunk: Buffer) => {
      output = (output + chunk.toString('utf8')).slice(-2000)
    }
    child.stdout?.on('data', collect)
    child.stderr?.on('data', collect)
    try {
      await withTimeout(
        new Promise<void>((resolve, reject) => {
          child.once('error', reject)
          child.once('exit', (code) => {
            const detail = output.trim().split('\n').at(-1)
            if (code === 0) resolve()
            else reject(new Error(detail ? `Sign-in didn’t finish: ${detail}` : 'Sign-in failed.'))
          })
        }),
        SIGN_IN_TIMEOUT_MS,
        'Sign-in timed out.',
      )
    } finally {
      this.signIns.delete(id)
      killGroup(child)
    }
  }

  private async scan() {
    const { agents, customError } = await listAgents()
    const next = new Map<AgentId, AgentHealth>()
    for (const { installed, terminalSignIn, ...agent } of agents) {
      if (terminalSignIn) this.terminalSignIns.set(agent.id, terminalSignIn)
      else this.terminalSignIns.delete(agent.id)
      const current = this.health.get(agent.id)
      // npm takes the old one away before the new one is there: still updating, not gone.
      const there = installed || current?.status === 'updating'
      // The next launch doesn't offer it while it looks.
      if (!there && onlyIfInstalled(agent.id)) this.modelCache.delete(agent.id)
      // A pinned agent whose CLI is missing stays as its last check left it (with Install).
      const keep =
        current && there && (current.status !== 'not-installed' || current.install !== null)
      next.set(
        agent.id,
        keep
          ? { ...current, ...agent, enabled: isAgentEnabled(agent.id) }
          : unchecked(agent, installed),
      )
    }
    const changed =
      !this.scanned ||
      customError !== this.customError ||
      JSON.stringify([...next.values()]) !== JSON.stringify(this.list())
    this.known = next
    this.scanned = true
    this.customError = customError
    if (changed) this.emit('change', this.list())
  }

  /** Applies Settings' on/off switches; a newly enabled agent gets checked right away. */
  private syncEnabled() {
    let changed = false
    for (const [id, agent] of this.health) {
      const enabled = isAgentEnabled(id)
      if (agent.enabled === enabled) continue
      changed = true
      this.health.set(id, { ...agent, enabled })
      if (enabled && agent.status === 'unknown') void this.check(id)
    }
    if (changed) this.emit('change', this.list())
  }

  /** `quietly`: shows nothing, and changes nothing unless the agent is ready and this still holds. */
  private async probe(id: AgentId, authenticate: string | undefined, quietly?: () => boolean) {
    const pinned = pinnedAgent(id)
    /** It wasn't usable before this check: installing, or signing in. */
    const connecting = NOT_CONNECTED.has(this.health.get(id)?.status ?? 'unknown')
    if (!pinned && this.health.get(id)?.status === 'not-installed') return
    if (!quietly) {
      this.set(id, {
        status: authenticate ? 'signing-in' : 'checking',
        message: authenticate ? 'Continue in your browser to sign in…' : null,
        detail: null,
        inWsl: false,
        update: null,
      })
    }
    if (pinned && !quietly) {
      try {
        const binary = await agentBinary(pinned)
        if (binary.kind === 'missing') {
          // The user's own CLI is too old for Gui: it can't be used until Gui's copy is set up.
          if (binary.mismatch === 'older') this.countUnavailable(id, 'too_old')
          this.methods.delete(id)
          this.set(id, {
            status: 'not-installed',
            message: missingMessage(pinned, binary),
            install: binary.found ? 'update' : 'install',
            signIn: null,
            binary: null,
            models: null,
          })
          return
        }
        this.set(id, {
          install: null,
          binary: { source: binary.binary.source, version: binary.binary.version },
        })
      } catch (error) {
        this.countUnavailable(id, agentUnavailable(error))
        const { message, detail } = describeError(error)
        this.set(id, { status: 'error', message, detail, models: null })
        return
      }
    }

    let session: AgentSession | null = null
    try {
      // In the check: a folder the system won't make (Windows has said ENOENT) is its error.
      const dir = join(app.getPath('userData'), 'agent-check')
      await mkdir(dir, { recursive: true, mode: 0o700 })
      if (this.disposed || (quietly && !quietly())) return
      session = new AgentSession(id, dir, noopHandlers)
      this.sessions.add(session)
      if (quietly) this.asking.set(id, session)
      const signingIn = session
      if (authenticate) {
        this.signIns.set(id, { since: this.now(), end: () => signingIn.dispose() })
      }
      const info = await withTimeout(
        session.start({ mcpServers: [], authenticate }),
        authenticate ? SIGN_IN_TIMEOUT_MS : CHECK_TIMEOUT_MS,
        authenticate ? 'Sign-in timed out.' : 'The agent didn’t respond. Try again.',
      )
      // Claude Code starts a session signed out all the same: without this, the user's first
      // message would be what finds out.
      const signIn = await session.signInRequired(AUTH_REPORT_MS)
      if (signIn) throw signIn
      await this.listSavedProvider(session, info.models)
      await this.learnFastMode(session, info.models)
      if (quietly && !quietly()) return
      this.methods.delete(id)
      this.foundSignedOut.delete(id)
      // So the chat can offer the agent's models before its own session starts.
      this.set(id, {
        status: 'ready',
        message: null,
        detail: null,
        signIn: null,
        models: info.models,
      })
      if (connecting) track('agent_connected', { agent: usageAgent(id) })
    } catch (error) {
      if (quietly || this.startingOver.has(id)) return
      if (!(error instanceof AgentMissingError)) this.countUnavailable(id, agentUnavailable(error))
      if (error instanceof AgentAuthError) {
        this.foundSignedOut.add(id)
        this.signedOut(id, error)
      } else if (error instanceof AgentMissingError && !pinned) {
        // Gone since Gui found it: Not installed, with its install page, not an error to retry.
        this.set(id, { status: 'not-installed', message: null, detail: null, models: null })
      } else if (error instanceof AgentTooOldError) {
        const { message, version, command } = error
        this.set(id, {
          status: 'too-old',
          message,
          update: { version, command, inTerminal: this.opensTerminal },
          signIn: null,
          models: null,
        })
      } else {
        const { message, detail } = describeError(error)
        this.set(id, {
          status: 'error',
          message,
          detail,
          inWsl: error instanceof AgentInWslError,
          signIn: this.health.get(id)?.signIn ?? null,
          models: null,
        })
      }
    } finally {
      if (authenticate) this.signIns.delete(id)
      if (session) {
        this.sessions.delete(session)
        session.dispose()
        if (this.asking.get(id) === session) this.asking.delete(id)
      }
    }
  }

  /**
   * Switches the check's session to the provider the user picked for this agent, when it
   * isn't on it, so a chat that hasn't started its own session can list that provider's
   * models (reportedModels). The check's models stay the agent's own; a refusal changes nothing.
   */
  private async listSavedProvider(session: AgentSession, models: ModelSettings | null) {
    const provider = models?.provider
    if (!provider) return
    const all = savedAgentSettings(session.agentId)
    const saved = Object.hasOwn(all, provider.id) ? all[provider.id] : provider.value
    if (saved === provider.value || !provider.options.some(({ value }) => value === saved)) return
    await withTimeout(
      session.setConfigOption(provider.id, saved),
      PROVIDER_TIMEOUT_MS,
      'The agent didn’t switch providers.',
    ).catch(() => undefined)
  }

  /**
   * For an agent with Fast mode, moves the check's session to the model the user picked, so
   * the picker knows whether that model has it (reportedFastMode) before a chat's own session
   * starts. As in `listSavedProvider`, the check's models stay the agent's own.
   */
  private async learnFastMode(session: AgentSession, models: ModelSettings | null) {
    const all = savedAgentSettings(session.agentId)
    if (!models || !(models.fast || Object.hasOwn(all, FAST_MODE.id))) return
    const { id, value, options } = models.model
    const saved = Object.hasOwn(all, id) ? all[id] : value
    if (saved === value || !options.some((option) => option.value === saved)) return
    await withTimeout(
      session.setConfigOption(id, saved),
      PROVIDER_TIMEOUT_MS,
      'The agent didn’t switch models.',
    ).catch(() => undefined)
  }

  /**
   * The agent needs the user to sign in: found by a check, or by a chat whose login expired
   * mid-session. Remembers how to sign in, so `signIn` can run it.
   */
  signedOut(id: AgentId, error: AgentAuthError) {
    const method =
      error.methods.find((m) => SIGN_IN_METHODS.includes(m.id.toLowerCase())) ??
      error.methods.find((m) => !/api.?key/i.test(m.id))
    if (method) this.methods.set(id, method)
    else this.methods.delete(id)
    const signIn = method
      ? { methodId: method.id, label: `Sign in with ${method.name}` }
      : this.terminalSignIns.has(id)
        ? { methodId: TERMINAL_SIGN_IN, label: 'Sign in' }
        : null
    this.set(id, {
      status: 'signed-out',
      message: error.message,
      detail: null,
      signIn,
      models: null,
    })
  }

  /**
   * An installed agent's check failed: counted once per agent and reason each launch, with
   * whether it was the agent in use. Counted once more if it first failed while merely
   * installed and fails the same way once it's the agent in use, since only that blocks anyone.
   */
  private countUnavailable(id: AgentId, reason: AgentUnavailable) {
    const agent = usageAgent(id)
    const current = this.inUse(id) ? 'yes' : 'no'
    const key = `${agent}:${reason}`
    if (this.unavailable.has(`${key}:yes`) || this.unavailable.has(`${key}:${current}`)) return
    this.unavailable.add(`${key}:${current}`)
    track('agent_unavailable', { agent, reason, current })
  }

  private setProgress(id: AgentId, progress: InstallProgress) {
    const now = Date.now()
    const done = progress.total !== null && progress.received >= progress.total
    if (!done && now - (this.lastProgress.get(id) ?? 0) < PROGRESS_INTERVAL_MS) return
    this.lastProgress.set(id, now)
    this.set(id, { progress })
  }

  private set(id: AgentId, patch: Partial<AgentHealth>) {
    if (this.disposed) return
    const current = this.health.get(id)
    if (!current) return
    this.health.set(id, { ...current, ...patch })
    if (patch.models) this.modelCache.set(id, patch.models, this.now())
    // Ready with none: it has no models to list any more.
    else if (patch.status === 'ready' && patch.models === null) this.modelCache.delete(id)
    // Not signed in, or none to list: starting it again tomorrow is soon enough, unless the
    // user asks.
    if ((patch.status === 'ready' && patch.models === null) || patch.status === 'signed-out') {
      this.modelCache.checkedWithout(id, this.now())
    }
    this.emit('change', this.list())
  }
}

export const agentHealth = new AgentHealthStore()
