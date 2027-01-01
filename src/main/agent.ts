import { realpath, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { pathToFileURL } from 'node:url'
import * as acp from '@agentclientprotocol/sdk'
import { z } from 'zod'
import { parseCommands } from '../shared/commands'
import { IS_WINDOWS } from '../shared/platform'
import {
  type AgentCommand,
  type AgentId,
  type AgentSetting,
  agentName,
  type ModelSettings,
  type Retrying,
} from '../shared/types'
import {
  AgentMissingError,
  ampProgram,
  cliVersion,
  isNewer,
  meetsVersion,
  pinnedAgent,
  readCliVersion,
  requireAgentBinary,
} from './agent-binaries'
import {
  agentFailure,
  brokenSettings,
  displayedModes,
  errorDetail,
  formQuestions,
  mcpServersFor,
  messageInBody,
  type PermissionRequest,
  parseModelSettings,
  questionRequest,
  refusesWindowsFolder,
  resumeMethods,
  selectSetting,
} from './agent-protocol'
import { claudeRetry, claudeSubagentRetry, codexRetry } from './agent-retry'
import {
  type AgentDefinition,
  type PermissionControls,
  type PermissionPolicy,
  resolveAgent,
} from './agents'
import { BrokenAnswer } from './broken-answer'
import {
  AgentError,
  AgentInWslError,
  AgentTooOldError,
  DetailedError,
  TimeoutError,
} from './errors'
import { type CommandFallback, findAgentCommand } from './executables'
import {
  type DeclaredControls,
  type OfferedControls,
  ownPermissions,
  permissionChanges,
} from './permission-modes'
import {
  type ChildProcess,
  killLeftoverProcesses,
  killProcessGroup,
  registerLiveGroup,
  spawnProcess,
  unregisterLiveGroup,
} from './process'
import { sessionMeta } from './session-meta'
import { getShellEnv } from './shell-env'
import { SubagentRouter } from './subagents'

const require = createRequire(import.meta.url)

const cursorPlan = z.object({
  toolCallId: z.string(),
  name: z.string().optional(),
  plan: z.string(),
})

interface SpawnSpec {
  command: string
  args: string[]
  env: Record<string, string>
  /** The version of the Claude Code or Codex it runs on, which Gui picked; null for any other */
  cliVersion: string | null
}

function packageDir(name: string) {
  return dirname(require.resolve(`${name}/package.json`)).replace('app.asar', 'app.asar.unpacked')
}

/**
 * Claude Code and Codex aren't shipped with Gui: each adapter reads where its CLI is
 * (the user's own install, or the copy Gui downloaded) from the environment.
 */
const CLI_PATH_ENV = { claude: 'CLAUDE_CODE_EXECUTABLE', codex: 'CODEX_PATH' } as const

/**
 * Bundled adapters are Node programs; run them on Electron's bundled Node runtime.
 * The bootstrap drops ELECTRON_RUN_AS_NODE once Node is up, so it doesn't leak into
 * commands the agent runs (it would break any Electron binary they start).
 * Every other agent is a CLI the user installed, resolved on their login-shell PATH.
 */
async function requireExecutable(
  agent: AgentDefinition,
  command: string,
  env: NodeJS.ProcessEnv,
  fallback?: CommandFallback,
) {
  const path = (await findAgentCommand(command, fallback, env.PATH))?.path
  if (!path) {
    throw new AgentMissingError(
      `${agent.name} isn’t installed.`,
      `\`${command}\` wasn’t found on your login shell’s PATH.`,
    )
  }
  return path
}

/** OpenCode's and Antigravity's own programs are over 200 MB; a shim that starts one is a few MB. */
const PROGRAM_BYTES = 50 * 1024 * 1024

/**
 * Names the exact program at `path`, so that any change to it is another name (nothing can set
 * its ctime back). Null for one that may be a launcher, whose program can become an older one
 * while the launcher stays as it is: a script (npm's, Muse's own) or a small shim, or a version
 * manager's link to itself (mise, Volta), which goes by another name.
 */
async function programIdentity(path: string) {
  // There a version manager's shim can be a copy of, or a hard link to, its own large .exe.
  if (IS_WINDOWS) return null
  try {
    const real = await realpath(path)
    const file = await stat(real, { bigint: true })
    if (basename(real) !== basename(path) || file.size < PROGRAM_BYTES) return null
    return [real, file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join(' ')
  } catch {
    return null
  }
}

/** The programs `requireVersion` found new enough since Gui started, and for which version. */
const newEnough = new Set<string>()

/** Reads every agent's version again at its next start: the user asked Gui to look again. */
export function forgetVersions() {
  newEnough.clear()
}

/**
 * Refuses a CLI older than `minVersion` before it's started: an older one may not have the
 * command Gui runs, and take its arguments as something else (an older `muse` reads `acp` as a
 * prompt). A version Gui couldn't read isn't one that's too old: the check failed, and trying
 * again reads it again. Reading it starts the whole program, so one found new enough isn't
 * read again until its file changes.
 */
export async function requireVersion(
  agent: Pick<AgentDefinition, 'name'>,
  path: string,
  minVersion: { version: string; update: string },
  env: NodeJS.ProcessEnv,
) {
  const program = await programIdentity(path)
  const known = `${minVersion.version} ${program}`
  if (program && newEnough.has(known)) return
  const read = await readCliVersion(path, env)
  if (read.version === null) {
    const message = `Gui couldn’t read ${agent.name}’s version, so it didn’t start it. It may still be setting itself up. Try again in a moment.`
    throw read.timedOut
      ? new TimeoutError(message, read.detail)
      : new DetailedError(message, read.detail)
  }
  if (meetsVersion(read.version, minVersion.version)) {
    // Replaced meanwhile (agy updates itself as it runs), the version may be the other file's.
    if (program && program === (await programIdentity(path))) newEnough.add(known)
    return
  }
  throw tooOld(agent, read.version, minVersion)
}

const tooOld = (
  { name }: Pick<AgentDefinition, 'name'>,
  version: string,
  minVersion: { version: string; update: string },
) =>
  new AgentTooOldError(
    `Gui needs ${name} ${minVersion.version} or newer. You have ${version}.`,
    version,
    minVersion.update,
  )

/** Why an agent that failed to start did: it's older than Gui runs (`minVersion.onFailure`). */
async function failedAsTooOld(agent: AgentDefinition, path: string, env: NodeJS.ProcessEnv) {
  const minVersion = agent.launch.kind === 'command' ? agent.launch.minVersion : undefined
  if (!minVersion?.onFailure) return null
  const version = await cliVersion(path, env)
  if (version === null || meetsVersion(version, minVersion.version)) return null
  return tooOld(agent, version, minVersion)
}

/** The version of the agent CLI the user installed, read afresh; null when Gui couldn't. */
export async function installedVersion(id: AgentId) {
  const [{ launch }, env] = await Promise.all([resolveAgent(id), getShellEnv()])
  if (launch.kind !== 'command') return null
  const found = await findAgentCommand(launch.command, launch.fallback, env.PATH)
  return found && cliVersion(found.path, env)
}

async function spawnSpec(agent: AgentDefinition, env: NodeJS.ProcessEnv): Promise<SpawnSpec> {
  const { launch } = agent
  if (launch.kind === 'command') {
    const command = await requireExecutable(agent, launch.command, env, launch.fallback)
    const { minVersion } = launch
    if (minVersion && !minVersion.onFailure) await requireVersion(agent, command, minVersion, env)
    return { command, args: launch.args, env: launch.env, cliVersion: null }
  }
  const cliPath = launch.requires ? await requireExecutable(agent, launch.requires, env) : null
  const entry = pathToFileURL(join(packageDir(launch.package), 'dist/index.js')).href
  const bootstrap = `delete process.env.ELECTRON_RUN_AS_NODE; import(${JSON.stringify(entry)}).catch((error) => { console.error(error); process.exit(1) })`
  const adapterEnv: Record<string, string> = { ELECTRON_RUN_AS_NODE: '1', ...launch.env?.() }
  if (cliPath && launch.cliPathEnv) adapterEnv[launch.cliPathEnv] = await ampProgram(cliPath)
  const pinned = pinnedAgent(agent.id)
  const cli = pinned && (await requireAgentBinary(pinned))
  if (cli) adapterEnv[CLI_PATH_ENV[pinned]] = cli.path
  return {
    command: process.execPath,
    args: ['-e', bootstrap],
    env: adapterEnv,
    cliVersion: cli?.version ?? null,
  }
}

export type PermissionResolver = (optionId: string | null) => void

/**
 * `from` is the subagent an update or request comes from (its session id; see subagents.ts),
 * or null for the agent's own session.
 */
export interface AgentHandlers {
  onUpdate(update: acp.SessionNotification['update'], from: string | null): void
  /** What the agent said in this message goes: it broke off, and is written again (BrokenAnswer) */
  onBroken?(messageId: string): void
  onPermission(request: PermissionRequest, resolve: PermissionResolver, from: string | null): void
  onExit(error: DetailedError): void
  /** The agent asks its model: it works on something, also between messages (`AgentSession.working`) */
  onAsking?(): void
  /** Its model's server failed, and it asks again by itself; null once it goes on without showing it */
  onRetry?(retry: Retrying | null, from: string | null): void
  /**
   * Claude refused something because the safety check its Auto needs doesn't run here (`NO_CHECK`).
   * True when the chat asks from now on and says why, so that Claude's own warning isn't shown.
   */
  onNoCheck?(): boolean
}

export interface AgentInfo {
  sessionId: string
  /** True when an earlier session was resumed, so the agent remembers prior turns */
  resumed: boolean
  supportsImages: boolean
  /** It takes a message into a running turn (`steer`) */
  supportsSteering: boolean
  /** Gui's preview tools were offered (the agent takes HTTP MCP servers) */
  previewTools: boolean
  modeName: string | null
  /** The session's model and effort choices, when the agent offers them */
  models: ModelSettings | null
  /** The slash commands the agent offers; null until it reports them (usually just after start) */
  commands: AgentCommand[] | null
}

export interface StartOptions {
  mcpServers: acp.McpServer[]
  /** Session to resume (session/resume, else session/load) when the agent supports it */
  resumeSessionId?: string | null
  /** ACP auth method to run before creating the session (e.g. a browser sign-in) */
  authenticate?: string
  /**
   * The project's Ask or Auto, for agents that only take it as a session starts
   * (PermissionControls.sessionMeta). Health checks, which never prompt, leave it out.
   */
  permissions?: PermissionPolicy
  /** Claude's own safety check is known to be missing here (auto-approve.ts `lacksCheck`) */
  withoutCheck?: boolean
  /** Claude was planning, and goes on planning */
  planning?: boolean
}

/** One session start: the MCP servers Gui had for the agent, and those it passed on. */
export interface McpOffer {
  agentId: AgentId
  offered: string[]
  sent: string[]
}

/** Sees what each session start passed on; only dev builds set one (dev-flags.ts). */
let offerObserver: ((offer: McpOffer) => void) | null = null

/** Reports which of Gui's MCP servers each agent session is given, from now on. */
export function observeMcpOffers(observe: (offer: McpOffer) => void) {
  offerObserver = observe
}

export interface AuthMethod {
  id: string
  name: string
  description: string | null
  /**
   * Set for terminal sign-in: arguments for the agent's own program, which the client
   * runs itself (ACP forbids passing these methods to `authenticate`).
   */
  terminalArgs: string[] | null
}

/** The agent is installed but needs the user to sign in. */
export class AgentAuthError extends Error {
  /** Its name for usage data (analytics-queue.ts) */
  readonly failure = 'signed_out'

  constructor(
    message: string,
    readonly methods: AuthMethod[],
  ) {
    super(message)
  }
}

/**
 * Phrases agents use for a missing or expired login, or a first-run setup not done yet
 * (jcode: "please run setup first"). Whole words only: a bare "auth" substring also
 * matches unrelated errors (e.g. "author", "OAuth").
 */
const AUTH_ERROR =
  /\b(?:auth(?:entication)? (?:is )?required|authenticat(?:e|ion)\b|unauthori[sz]ed|not (?:logged|signed) in|(?:log ?in|sign ?in) (?:is )?required|please (?:log|sign) ?in|(?:invalid|missing|expired) (?:api key|credentials?|token)|no credentials|run [\w-]+(?: auth)? login\b|run setup first\b|401\b)/i

function isAuthError(error: unknown) {
  const code = (error as { code?: unknown } | null)?.code
  const message = errorDetail(error)
  // -32000 is ACP's auth_required.
  return code === -32000 || AUTH_ERROR.test(message)
}

/**
 * The agent's own reason (when it says more than "auth required") plus how to sign in, unless
 * Gui can run the sign-in itself (`inApp`, or in Terminal), when its Sign in button is the how.
 */
function signInMessage(agent: AgentDefinition, error: unknown, inApp: boolean) {
  const detail = errorDetail(error)
    .replace(/^Authentication required:?\s*/i, '')
    .trim()
  const lead = detail ? detail.replace(/[.\s]*$/, '.') : `${agent.name} is not signed in.`
  return agent.signIn && !inApp && !agent.terminalSignIn ? `${lead} ${agent.signIn}` : lead
}

/**
 * A failure Gui knows (agent-protocol.ts `agentFailure`), named for usage data: in plain
 * words with the agent's own under them, or the agent's own words when they say more.
 */
function knownFailure(error: unknown): AgentError | null {
  const known = agentFailure(error)
  if (!known) return null
  const detail = errorDetail(error)
  return known.message
    ? new AgentError(known.message, detail, known.failure)
    : new AgentError(detail, null, known.failure)
}

/** The models each agent's sessions last reported, by agent and then by provider. */
const reported = new Map<AgentId, Map<string, ModelSettings>>()

/**
 * The model list `agentId` last reported for `provider`, from any of its sessions (a chat's
 * or a health check's) since Gui started; null when none has used that provider yet.
 */
export function reportedModels(agentId: AgentId, provider: string): ModelSettings | null {
  return reported.get(agentId)?.get(provider) ?? null
}

/** Fast mode as each agent's sessions last reported it, by agent and then by model. */
const reportedFast = new Map<AgentId, Map<string, AgentSetting | null>>()

/**
 * Fast mode as `agentId` last reported it on `model`, from any of its sessions since Gui
 * started: null when that model has none, undefined when no session has been on it yet.
 */
export function reportedFastMode(agentId: AgentId, model: string) {
  return reportedFast.get(agentId)?.get(model)
}

function reportModels(agentId: AgentId, models: ModelSettings | null) {
  if (!models) return
  const byModel = reportedFast.get(agentId) ?? new Map<string, AgentSetting | null>()
  byModel.set(models.model.value, models.fast)
  reportedFast.set(agentId, byModel)
  if (!models.provider) return
  const byProvider = reported.get(agentId) ?? new Map<string, ModelSettings>()
  byProvider.set(models.provider.value, models)
  reported.set(agentId, byProvider)
}

/**
 * The banner pi's adapter sends as an agent message just after session/new (its version,
 * commands, and any update notice). The chat starts the session inside the first turn, so
 * it would open that turn's reply; the adapter reports its exact text in `_meta`. Gui's copy of
 * the adapter sends none, since writing it held up the session (patches/pi-acp@0.0.34.patch).
 */
function sessionGreeting(meta: Record<string, unknown> | null | undefined) {
  const piAcp = meta?.piAcp
  const text = isRecord(piAcp) ? piAcp.startupInfo : null
  return typeof text === 'string' && text ? text : null
}

/** ACP's extension for a message into the running turn; agents say they take it at initialize. */
const STEER_METHOD = '_session/steering'

/**
 * claude-agent-acp's report of the login its CLI runs on (its `authStatus` extension, which
 * it names in its capabilities' `_meta`): `{ authStatus: { kind } }`, where `none` means it
 * knows it isn't signed in. It starts a session signed out all the same, and only the first
 * prompt fails, so this is how a check that starts one tells.
 */
const AUTH_STATUS_METHOD = '_auth/status_update'

/** claude-agent-acp's extension passing on the messages of Claude Code's own that Gui asks for. */
const CLAUDE_MESSAGE_METHOD = '_claude/sdkMessage'
const SESSION_GONE = acp.RequestError.resourceNotFound().code
/** How long `cancel` waits for the agent to take the message */
const CANCEL_SENT_MS = 500

function reportsAuthStatus(capabilities: acp.AgentCapabilities | null | undefined) {
  const meta = capabilities?._meta
  return isRecord(meta) && isRecord(meta.authStatus)
}

/** Signed in or not, from an AUTH_STATUS_METHOD report; null when it doesn't say. */
function signedInFrom(params: unknown): boolean | null {
  const status = isRecord(params) ? params.authStatus : null
  const kind = isRecord(status) ? status.kind : null
  return typeof kind === 'string' ? kind !== 'none' : null
}

/** A message of Claude Code's own (session-meta.ts), or null when it has none. */
function claudeMessage(params: unknown) {
  return isRecord(params) && isRecord(params.message) ? params.message : null
}

/**
 * Claude Code's code for an action its Auto refused because its own safety check doesn't run in
 * this session (behind a gateway, say, that drops the check's verdict), and for the refusal that
 * then ends the turn. Another mode can run it. A "no" of the check, a rule or an outage has another
 * code or none.
 */
const NO_CHECK = /^auto_mode_(stop_)?no_check_in_session$/

/**
 * Claude Code's mark on the warning it gives once, right before the first such refusal. It says
 * that nobody can be asked, which is wrong as soon as the chat asks.
 */
const NO_CHECK_WARNING = 'auto_mode_no_server_check'

/** By version of Claude Code, whether it says when it's idle, once Gui knows (`stopIgnored`). */
const saysIdle = new Map<string, boolean>()

/** What claude-agent-acp answers once Claude Code is gone; it stays there itself, and says nothing. */
function isSessionGone(error: unknown) {
  if (!(error instanceof acp.RequestError)) return false
  return error.code === SESSION_GONE || error.message.includes('session has ended')
}

function advertisesSteering(meta: Record<string, unknown> | null | undefined) {
  const steering = meta?.steering
  return isRecord(steering) && steering.supported === true
}

const settingValues = (setting: AgentSetting) => setting.options.map(({ value }) => value)

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** One ACP agent process with a single session rooted at the project. */
export class AgentSession {
  private child: ChildProcess | null = null
  private connection: acp.ClientConnection | null = null
  private sessionId: string | null = null
  private stderr = ''
  private disposed = false
  /** Rejects with the agent's own error output if the process dies. */
  private exited: Promise<never> = new Promise(() => {})
  /** How Ask and Auto set this agent's own permission controls, from its definition */
  private controls: PermissionControls | undefined
  /** What the definition says about those controls, for `ownPermissions` */
  private declared: DeclaredControls = {}
  /** The Ask or Auto the session started with (see StartOptions.permissions) */
  private startedWith: PermissionPolicy | undefined
  private withoutCheck = false
  /** It didn't take the mode Auto wants: some accounts have no auto mode, though the adapter offers it */
  refusedAuto = false
  /**
   * Claude's warning that its safety check doesn't run here (`NO_CHECK_WARNING`), and what the chat
   * would show of it: held back until the refusal that follows says whether it's wanted.
   */
  private warning: { text: string; held?: acp.SessionUpdate; unwanted?: boolean } | null = null
  private answer = new BrokenAnswer()
  /** The subagent that asks its model again, and the call Claude started it with */
  private retried: { call: string; subagent: string } | null = null
  /** A greeting the agent sends unprompted once the session starts (see sessionGreeting) */
  private greeting: string | null = null
  /** The session's settings and modes, as the agent last reported them */
  private configOptions: acp.SessionConfigOption[] = []
  private modes: acp.SessionModeState | null = null
  /** The slash commands the agent last reported; null until it does */
  private commands: AgentCommand[] | null = null
  /** Builds the sign-in error for a login that expires mid-session (see prompt) */
  private signInError: ((error: unknown) => AgentAuthError) | null = null
  /** The session's subagents, which updates and requests may come from */
  private subagents = new SubagentRouter()
  /** The agent reports whether it's signed in (AUTH_STATUS_METHOD) */
  private reportsAuth = false
  /** Its latest report; null until it sends one */
  private signedIn: boolean | null = null
  /** Settles at the agent's first report */
  private firstAuthReport: Promise<void>
  private authReported: () => void = () => undefined
  /**
   * Whether the agent is working, as it last said. Only Claude Code says (session-meta.ts): it
   * also works between the user's messages, and can go on after it has answered one. False for
   * any other.
   */
  working = false
  /** Which Claude Code it is, once that has said so */
  private version = ''
  /** It has answered a message here, and not because it was told to stop */
  private answered = false
  /** Called each time `working` ends */
  private rested = new Set<() => void>()
  /** Ends the session as the process's exit does */
  private quit: (error: DetailedError) => void = () => undefined
  /** `quitIfGone` is waiting for its answer */
  private checking = false
  /** The message to stop, until the agent has taken it */
  private cancelling: Promise<void> | null = null

  constructor(
    readonly agentId: AgentId,
    private readonly cwd: string,
    private readonly handlers: AgentHandlers,
  ) {
    this.firstAuthReport = new Promise((resolve) => {
      this.authReported = resolve
    })
  }

  async start({
    mcpServers,
    resumeSessionId,
    authenticate,
    permissions,
    withoutCheck = false,
    planning = false,
  }: StartOptions): Promise<AgentInfo> {
    // Looked up at start, so edits to agents.json apply to the next session.
    const [definition, shellEnv] = await Promise.all([resolveAgent(this.agentId), getShellEnv()])
    if (this.disposed) throw new Error('Agent was stopped')
    this.controls = definition.permissions
    this.declared = {
      permissions: definition.permissions,
      ownPermissions: definition.ownPermissions,
    }
    this.startedWith = permissions
    this.withoutCheck = withoutCheck
    const spec = await spawnSpec(definition, shellEnv)
    const meta = sessionMeta(definition, permissions, spec.cliVersion)
    if (this.disposed) throw new Error('Agent was stopped')
    // The user sees the app in Gui's preview, so dev servers and tools the agent starts
    // (`vite --open`, Create React App, Python's webbrowser) shouldn't open their browser.
    // Sign-in still needs it. Own process group, so dispose() can stop the agent and
    // everything it started.
    const child = spawnProcess(spec.command, spec.args, {
      cwd: this.cwd,
      env: shellEnv,
      extra: spec.env,
      browser: authenticate ? false : 'none',
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    })
    this.child = child
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      this.stderr = (this.stderr + chunk).slice(-4000)
    })
    this.exited = new Promise<never>((_resolve, reject) => {
      this.quit = (error) => {
        reject(error)
        if (!this.disposed) this.handlers.onExit(error)
      }
    })
    this.exited.catch(() => undefined)
    child.once('exit', (code, signal) => this.quit(this.exitError(code, signal)))
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve)
      child.once('error', reject)
    })

    if (!child.stdin || !child.stdout) throw new Error('Agent process has no stdio')
    const stream = acp.ndJsonStream(
      Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    )

    const app = acp
      .client({ name: 'gui' })
      // First of all, as messages that arrive together pass these handlers side by side: what came
      // right after `running` mustn't get ahead of it.
      .onNotification(CLAUDE_MESSAGE_METHOD, claudeMessage, ({ params: message }) => {
        if (message && this.sessionId !== null) this.hearClaude(message)
      })
      .onNotification(acp.methods.client.session.update, (ctx) => {
        const { update } = ctx.params
        const retry = codexRetry(update)
        const asks = this.subagents.owner(ctx.params.sessionId)
        if (retry && asks !== undefined) this.handlers.onRetry?.(retry, asks)
        // Agents send their commands just after answering session/new or session/load,
        // which can beat sessionId being set; `start` reports what arrived by then.
        if (update.sessionUpdate === 'available_commands_update' && this.sessionId === null) {
          this.commands = parseCommands(update.availableCommands)
          return
        }
        // A session that's loading replays its history; Gui keeps its own transcript.
        const live = this.sessionId !== null
        for (const { update: shown, from } of this.subagents.route(
          ctx.params.sessionId,
          update,
          live,
        )) {
          if (from === null && shown.sessionUpdate === 'config_option_update') {
            this.remember(shown.configOptions)
          }
          if (from === null && shown.sessionUpdate === 'current_mode_update') {
            this.rememberMode(shown.currentModeId)
          }
          if (this.isGreeting(shown) || this.holdsBack(shown)) continue
          if (from === null) {
            this.showWarning()
            const broken = this.answer.before(shown)
            if (broken !== null) this.handlers.onBroken?.(broken)
          }
          this.handlers.onUpdate(shown, from)
        }
      })
      .onRequest(acp.methods.client.session.requestPermission, (ctx) => {
        this.showWarning()
        return new Promise<acp.RequestPermissionResponse>((resolve) => {
          this.handlers.onPermission(
            ctx.params,
            (optionId) =>
              resolve({
                outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' },
              }),
            this.subagents.owner(ctx.params.sessionId) ?? null,
          )
        })
      })
      .onRequest(acp.methods.client.elicitation.create, (ctx) => this.answerForm(ctx.params))
      .onNotification(AUTH_STATUS_METHOD, signedInFrom, ({ params: signedIn }) => {
        if (signedIn === null) return
        this.signedIn = signedIn
        this.authReported()
      })
    if (definition.id === 'cursor') {
      app.onRequest('cursor/ask_question', z.unknown().parse, () => ({
        outcome: { outcome: 'skipped', reason: 'Ask the user in normal chat instead.' },
      }))
      app.onRequest('cursor/create_plan', cursorPlan.parse, ({ params }) => {
        const sessionId = this.sessionId
        if (sessionId === null || this.disposed) return { outcome: { outcome: 'cancelled' } }
        this.handlers.onUpdate(
          {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: `\n\n${params.plan}\n\n` },
          },
          null,
        )
        return new Promise<{ outcome: { outcome: string } }>((resolve) => {
          this.handlers.onPermission(
            {
              sessionId,
              toolCall: {
                toolCallId: params.toolCallId,
                title: params.name ? `Approve plan: ${params.name}` : 'Approve plan',
                kind: 'switch_mode',
              },
              options: [
                { optionId: 'reject', name: 'Reject plan', kind: 'reject_once' },
                { optionId: 'accept', name: 'Approve plan', kind: 'allow_once' },
              ],
            },
            (optionId) =>
              resolve({
                outcome: {
                  outcome:
                    optionId === 'accept'
                      ? 'accepted'
                      : optionId === 'reject'
                        ? 'rejected'
                        : 'cancelled',
                },
              }),
            null,
          )
        })
      })
    }
    this.connection = app.connect(stream)
    const agent = this.connection.agent

    const init = await this.untilExit(
      agent.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          // Gui runs terminal sign-in itself (agent-status.ts); Claude only offers it then.
          auth: { terminal: true },
          // Muse fails the turn when it has a question for a client that can't take forms.
          elicitation: { form: {} },
          // Each subagent comes as a session of its own, so the chat can show whose steps
          // are whose (subagents.ts). Agents without them ignore it.
          subagents: {},
        },
        clientInfo: { name: 'gui', version: '0.1.0' },
      }),
    ).catch(async (error: unknown) => {
      // Some agents (fx) refuse to start at all without a login.
      if (isAuthError(error)) throw new AgentAuthError(signInMessage(definition, error, false), [])
      throw (await failedAsTooOld(definition, spec.command, shellEnv)) ?? error
    })

    // Only offer sign-in flows Gui knows open a browser; others are run in a terminal.
    const methods = definition.inAppSignIn
      ? (init.authMethods ?? []).map(
          (method): AuthMethod => ({
            id: method.id,
            name: method.name,
            description: method.description ?? null,
            terminalArgs:
              'type' in method && method.type === 'terminal' ? (method.args ?? []) : null,
          }),
        )
      : []
    this.signInError = (error) =>
      new AgentAuthError(signInMessage(definition, error, methods.length > 0), methods)
    this.reportsAuth = reportsAuthStatus(init.agentCapabilities)

    const servers = mcpServersFor(init.agentCapabilities, mcpServers)
    offerObserver?.({
      agentId: this.agentId,
      offered: mcpServers.map((server) => server.name),
      sent: servers.map((server) => server.name),
    })

    if (authenticate) {
      await this.untilExit(
        agent.request(acp.methods.agent.authenticate, { methodId: authenticate }),
      )
    }

    // Gui keeps its own transcript. sessionId stays null while resuming, so a replay of
    // the old one (session/load sends it) isn't mistaken for a new turn's updates.
    let session: {
      sessionId: string
      modes?: acp.SessionModeState | null
      configOptions?: acp.SessionConfigOption[] | null
      _meta?: Record<string, unknown> | null
    } | null = null
    let resumed = false
    if (resumeSessionId) {
      // Its replay announces the subagents it had, which can be handed more work later.
      this.subagents.setRoot(resumeSessionId)
      const params = { sessionId: resumeSessionId, cwd: this.cwd, mcpServers: servers, _meta: meta }
      for (const how of resumeMethods(init.agentCapabilities)) {
        const request: Promise<acp.ResumeSessionResponse | acp.LoadSessionResponse> =
          how === 'resume'
            ? agent.request(acp.methods.agent.session.resume, params)
            : agent.request(acp.methods.agent.session.load, params)
        const picked = await this.untilExit(request).catch(() => null)
        if (!picked) continue
        session = {
          sessionId: resumeSessionId,
          modes: picked.modes,
          configOptions: picked.configOptions,
        }
        resumed = true
        break
      }
    }
    session ??= await this.untilExit(
      agent.request(acp.methods.agent.session.new, {
        cwd: this.cwd,
        mcpServers: servers,
        _meta: meta,
      }),
    ).catch((error: unknown) => {
      // First: the others go by words, which a file's path may have.
      const broken = brokenSettings(error, homedir())
      if (broken) throw new DetailedError(broken.message, broken.detail)
      if (isAuthError(error)) throw this.signInError?.(error) ?? error
      if (refusesWindowsFolder(error, this.cwd)) {
        throw new AgentInWslError(definition.name, errorDetail(error))
      }
      // Agents reach their servers here (Codex reads its account) and find their models
      // (OpenCode): a known failure, such as being offline, reads as it does in a turn.
      throw knownFailure(error) ?? new Error(errorDetail(error))
    })
    // The session starts in the mode the user's own agent config picks. Gui then sets the
    // agent's own controls to the project's Ask or Auto (`applyPermissions`; Grok's went in
    // `_meta` above) for agents it knows them for (AgentDefinition.permissions); others
    // keep their mode. Gui's rules (ChatController.onPermission) answer what still asks.
    this.modes = session.modes ?? null
    this.remember(session.configOptions)
    this.greeting = resumed ? null : sessionGreeting(session._meta)
    this.subagents.setRoot(session.sessionId)
    this.sessionId = session.sessionId
    const mode = selectSetting(this.configOptions, 'mode')
    if (planning && mode && mode.value !== 'plan') await this.setConfigOption(mode.id, 'plan')

    return {
      sessionId: session.sessionId,
      resumed,
      supportsImages: init.agentCapabilities?.promptCapabilities?.image === true,
      supportsSteering: advertisesSteering(init._meta),
      previewTools: servers.length > 0,
      modeName: this.modeName,
      models: this.models,
      commands: this.commands,
    }
  }

  /**
   * After `start`: the error the first prompt would fail with when the agent reports it isn't
   * signed in (AUTH_STATUS_METHOD), so a check can ask the user to sign in before they send
   * anything. Waits up to `ms` for the agent's first report; null when it reports a login,
   * reports nothing by then, or doesn't report at all.
   */
  async signInRequired(ms: number): Promise<AgentAuthError | null> {
    if (!this.reportsAuth || !this.signInError) return null
    if (this.signedIn === null) {
      let timer: NodeJS.Timeout | undefined
      const waited = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms)
      })
      await Promise.race([this.firstAuthReport, waited, this.exited.catch(() => undefined)])
      clearTimeout(timer)
    }
    return this.signedIn === false && !this.disposed ? this.signInError(new Error('')) : null
  }

  /**
   * Whether the session's mode goes without saying: one Gui sets for Ask or Auto, or the
   * first the agent lists, its default (OpenCode's Build). The header names any other, like Plan.
   */
  get modeIsUsual(): boolean {
    const option = selectSetting(this.configOptions, 'mode')
    const modes = displayedModes(this.modes, this.configOptions)
    const current = option ? option.value : modes?.currentModeId
    if (current === undefined) return false
    const listed = option
      ? settingValues(option)
      : Array.isArray(modes?.availableModes)
        ? modes.availableModes.map((mode) => mode.id)
        : []
    if (listed[0] === current) return true
    const wanted = this.controls?.mode
    return wanted !== undefined && [...wanted.ask, ...wanted.auto].includes(current)
  }

  /** The session's mode, by name: its `mode` config option's, else its ACP session mode's. */
  get modeName(): string | null {
    const option = selectSetting(this.configOptions, 'mode')
    if (option) {
      const current = option.options.find(({ value }) => value === option.value)
      return current?.name ?? option.value
    }
    const modes = displayedModes(this.modes, this.configOptions)
    if (!modes) return null
    const listed = Array.isArray(modes.availableModes) ? modes.availableModes : []
    return listed.find((mode) => mode.id === modes.currentModeId)?.name ?? modes.currentModeId
  }

  /** The session's model and effort settings, as the agent last reported them. */
  get models(): ModelSettings | null {
    return parseModelSettings(this.configOptions)
  }

  /** What the session offers for Gui's permission controls (see permission-modes.ts). */
  private get offered(): OfferedControls {
    const modes = this.modes
    return {
      modeOption: selectSetting(this.configOptions, 'mode'),
      modes:
        modes && Array.isArray(modes.availableModes)
          ? { current: modes.currentModeId, offered: modes.availableModes.map((mode) => mode.id) }
          : null,
    }
  }

  /**
   * The agent's own settings decide what it asks: Gui can't make this session ask first
   * (see `ownPermissions`). The Ask or Auto control says so.
   */
  get ownPermissions(): boolean {
    return ownPermissions(this.declared, this.offered)
  }

  get planning(): boolean {
    return selectSetting(this.configOptions, 'mode')?.value === 'plan'
  }

  /** Claude plans in a session where it asks then, for want of its safety check (sessionMeta). */
  get plansWithoutCheck(): boolean {
    return this.withoutCheck && this.planning
  }

  /**
   * Ask or Auto changed for an agent that only takes it as a session starts (Grok), so
   * the session has to be started again (resumed) to follow it. Claude takes only whether it
   * asks while it plans that way (sessionMeta), which isn't worth ending what it left running:
   * it's started again only while `unused`, or while it plans and is refused everything, its
   * safety check having turned out to be missing (`lacksCheck`).
   */
  restartsFor(policy: PermissionPolicy, lacksCheck: boolean, unused: boolean) {
    if (this.startedWith === policy) return false
    if (this.controls?.sessionMeta) return true
    return this.agentId === 'claude' && (unused || (lacksCheck && this.planning))
  }

  /**
   * Sets the agent's own permission controls for Ask or Auto (see `permissionChanges`).
   * Every change is tried; returns why each one that's missing or refused failed. Nothing
   * to do when the agent's own settings decide (`ownPermissions`).
   */
  async applyPermissions(policy: PermissionPolicy, keepPlan = false): Promise<string[]> {
    const { connection, sessionId } = this
    if (!connection || !sessionId) throw new Error('Agent is not running')
    if (this.ownPermissions) return []
    const { changes, missing } = permissionChanges(this.controls, policy, this.offered, keepPlan)
    const failures = [...missing]
    for (const change of changes) {
      try {
        if (change.kind === 'mode') {
          await this.untilExit(
            connection.agent.request(acp.methods.agent.session.setMode, {
              sessionId,
              modeId: change.modeId,
            }),
          )
          this.rememberMode(change.modeId)
        } else {
          const response = await this.untilExit(
            connection.agent.request(acp.methods.agent.session.setConfigOption, {
              sessionId,
              configId: change.configId,
              value: change.value,
            }),
          )
          this.remember(response.configOptions)
        }
      } catch (error) {
        failures.push(errorDetail(error))
      }
    }
    if (policy === 'auto') this.refusedAuto = failures.length > 0
    return failures
  }

  async prompt(blocks: acp.ContentBlock[]): Promise<acp.PromptResponse> {
    const { connection, sessionId } = this
    if (!connection || !sessionId) throw new Error('Agent is not running')
    const response = await this.untilExit(
      connection.agent
        .request(acp.methods.agent.session.prompt, { sessionId, prompt: blocks })
        .finally(() => this.showWarning()),
    ).catch((error: unknown) => {
      // A login can expire mid-session (an OAuth refresh that fails): say so, with how to
      // sign in, rather than the agent's bare "Authentication required".
      if (isAuthError(error) && this.signInError) throw this.signInError(error)
      // Agents may put the reason behind a bare "Internal error" (see errorDetail). A known
      // failure (busy servers, a rate limit) reads in plain words, the agent's own under them.
      const known = error instanceof DetailedError ? null : knownFailure(error)
      if (known) throw known
      if (!(error instanceof acp.RequestError)) throw error
      const detail = errorDetail(error)
      const said = messageInBody(detail)
      throw said ? new DetailedError(said, detail) : new Error(detail)
    })
    if (response.stopReason !== 'cancelled') this.answered = true
    return response
  }

  /**
   * Adds `blocks` to the turn under way, as the user's words read between its steps
   * (`_session/steering`, which Claude's and Codex's adapters offer). 'promptRequired' when
   * no turn was under way to take them: nothing was sent, and they're still the caller's.
   */
  async steer(blocks: acp.ContentBlock[]): Promise<'injected' | 'promptRequired'> {
    const { connection, sessionId } = this
    if (!connection || !sessionId) throw new Error('Agent is not running')
    const response = await this.untilExit(
      connection.agent.request<{ outcome?: unknown }>(STEER_METHOD, {
        sessionId,
        prompt: blocks,
        // Without it an idle session starts a turn of its own, which Gui wouldn't follow.
        _meta: { steering: { idleBehavior: 'promptRequired' } },
      }),
    )
    if (response?.outcome === 'injected') return 'injected'
    if (response?.outcome === 'promptRequired') return 'promptRequired'
    throw new Error(`Unexpected steering outcome: ${String(response?.outcome)}`)
  }

  /** Changes one of the session's settings; returns its model settings as they now stand. */
  async setConfigOption(configId: string, value: string): Promise<ModelSettings | null> {
    const { connection, sessionId } = this
    if (!connection || !sessionId) throw new Error('Agent is not running')
    const response = await this.untilExit(
      connection.agent.request(acp.methods.agent.session.setConfigOption, {
        sessionId,
        configId,
        value,
      }),
    )
    this.remember(response.configOptions)
    return this.models
  }

  /**
   * Asks the agent to stop what it's doing. One that no longer reads, with a message (a picture,
   * say) still half in its pipe, never takes that: it stays on its way, once, and the caller goes
   * on to its own limit, which ends the agent.
   */
  async cancel() {
    const { connection, sessionId } = this
    if (!connection || !sessionId) return
    this.cancelling ??= connection.agent
      .notify(acp.methods.agent.session.cancel, { sessionId })
      .finally(() => {
        this.cancelling = null
      })
    let timer: NodeJS.Timeout | undefined
    const late = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, CANCEL_SENT_MS)
    })
    await Promise.race([this.cancelling, late]).finally(() => clearTimeout(timer))
  }

  /** Stops one subagent's current work; the agent and its other subagents go on. */
  async cancelSubagent(subagent: string) {
    const { connection } = this
    if (!connection || !this.sessionId || !this.subagents.isChild(subagent)) return
    await connection.agent.notify(acp.methods.agent.session.cancel, { sessionId: subagent })
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    this.connection?.close()
    this.connection = null
    const child = this.child
    this.child = null
    if (!child?.pid) return
    const pid = child.pid
    // Even once the adapter itself has exited, what it started (the CLI, its MCP servers,
    // commands it ran) can still be in its group.
    const leaderAlive = child.exitCode === null && child.signalCode === null
    killProcessGroup(pid, 'SIGTERM', leaderAlive)
    registerLiveGroup(pid)
    setTimeout(() => {
      unregisterLiveGroup(pid)
      killProcessGroup(pid, 'SIGKILL', child.exitCode === null && child.signalCode === null)
    }, 2000).unref()
  }

  /**
   * Asks a form's questions one at a time on Gui's permission card, each with its choices
   * as the buttons (`formQuestions`). A form Gui can't ask is declined: the agent carries on
   * without the answer, and can ask in chat instead.
   */
  private async answerForm(
    request: acp.CreateElicitationRequest,
  ): Promise<acp.CreateElicitationResponse> {
    const sessionId = this.sessionId
    if (request.mode !== 'form') return { action: 'decline' }
    if (sessionId === null || this.disposed) return { action: 'cancel' }
    // A subagent's question says it's that subagent's.
    const asking = 'sessionId' in request ? request.sessionId : null
    const from = this.subagents.isChild(asking) ? asking : null
    const questions = formQuestions(
      (request as acp.CreateElicitationRequest & { requestedSchema?: unknown }).requestedSchema,
    )
    if (!questions) return { action: 'decline' }
    const content: Record<string, string> = {}
    for (const question of questions) {
      const answer = await new Promise<string | null>((resolve) =>
        this.handlers.onPermission(
          questionRequest(sessionId, question, request.message, questions.length > 1),
          resolve,
          from,
        ),
      )
      if (answer === null) return { action: 'cancel' }
      const choice = question.choices[Number(answer)]
      if (answer === 'skip' || !choice) return { action: 'decline' }
      content[question.id] = choice.value
    }
    return { action: 'accept', content }
  }

  /** Whether `update` is Claude's warning (`warning`), which isn't shown now, if at all. */
  private holdsBack(update: acp.SessionUpdate) {
    const { warning } = this
    if (!warning || update.sessionUpdate !== 'agent_message_chunk') return false
    if (update.content.type !== 'text' || !update.content.text.includes(warning.text)) return false
    this.warning = warning.unwanted ? null : { ...warning, held: update }
    return true
  }

  /** Shows the warning held back, in its place: before whatever comes next. */
  private showWarning() {
    const held = this.warning?.held
    if (!held) return
    this.warning = null
    this.handlers.onUpdate(held, null)
  }

  private hearClaude(message: Record<string, unknown>) {
    const { subtype, state, status, claude_code_version, decision_reason_code } = message
    this.answer.hear(message)
    const retry = claudeRetry(message)
    if (retry || subtype === 'thinking_tokens') this.handlers.onRetry?.(retry, null)
    const below = claudeSubagentRetry(message)
    if (below?.retry && this.subagents.isChild(below.subagent)) {
      this.retried = { call: below.call, subagent: below.subagent }
      this.handlers.onRetry?.(below.retry, below.subagent)
    } else if (below && below.call === this.retried?.call) {
      this.handlers.onRetry?.(null, this.retried.subagent)
      this.retried = null
    }
    if (subtype === 'init') this.version = String(claude_code_version)
    if (subtype === 'informational' && message.tag === NO_CHECK_WARNING)
      this.warning = { text: String(message.content) }
    if (subtype === 'permission_denied' && NO_CHECK.test(String(decision_reason_code))) {
      const unwanted = this.handlers.onNoCheck?.() ?? false
      if (!unwanted) this.showWarning()
      // It can still be on its way here (see the first handler in `start`).
      else if (this.warning) this.warning = this.warning.held ? null : { ...this.warning, unwanted }
    }
    if (subtype === 'session_state_changed') {
      // Only what's known to be work counts, so another word for idle holds nothing up.
      const working = state === 'running' || state === 'requires_action'
      if (!working) saysIdle.set(this.version, true)
      this.setWorking(working)
    }
    if (saysIdle.get(this.version) === false) this.setWorking(false)
    if (status === 'requesting' && this.working && !this.disposed) this.handlers.onAsking?.()
  }

  private setWorking(working: boolean) {
    if (working === this.working) return
    this.working = working
    if (!working) for (const rest of [...this.rested]) rest()
  }

  /**
   * Told to stop, it still says it's working. A Claude Code newer than Gui's own may no longer say
   * when it's idle: unless it has, it isn't waited for from here on. One that never got to an
   * answer hangs, which tells nothing of its version.
   */
  stopIgnored() {
    if (!this.answered) return
    if (!this.version || saysIdle.has(this.version) || !isNewer('claude', this.version)) return
    saysIdle.set(this.version, false)
  }

  /**
   * Claude Code can end, in a crash say, while its adapter lives on and tells only a message still
   * waiting for its answer. Asked for a setting that doesn't exist, the adapter refuses that at once
   * and by itself while Claude is there, and otherwise says that the session is gone.
   */
  async quitIfGone() {
    const { connection, sessionId } = this
    if (!connection || !sessionId || this.checking) return
    this.checking = true
    try {
      const nothing = { sessionId, configId: 'gui-is-it-there', value: '' }
      await connection.agent.request(acp.methods.agent.session.setConfigOption, nothing)
    } catch (error) {
      if (isSessionGone(error)) this.quit(this.exitError())
    } finally {
      this.checking = false
    }
  }

  /** Resolves once the agent isn't `working`; rejects when it quits first. */
  async atRest() {
    if (!this.working) return
    let rest = () => {}
    const resting = new Promise<void>((resolve) => {
      rest = resolve
    })
    this.rested.add(rest)
    await this.untilExit(resting).finally(() => this.rested.delete(rest))
  }

  /** `promise`, or why the agent quit when it does before that settles. */
  untilExit<T>(promise: Promise<T>) {
    return Promise.race([promise, this.exited])
  }

  /**
   * Keeps the settings the agent reported. Agents that offer the mode both ways should
   * keep the two in step, but may report a change through only one of them.
   */
  private remember(configOptions: acp.SessionConfigOption[] | null | undefined) {
    this.configOptions = Array.isArray(configOptions) ? configOptions : []
    reportModels(this.agentId, this.models)
    const mode = selectSetting(this.configOptions, 'mode')
    if (mode && this.modes) this.modes = { ...this.modes, currentModeId: mode.value }
  }

  /** The greeting the agent sends unprompted (see sessionGreeting), which never reaches the chat. */
  private isGreeting(update: acp.SessionNotification['update']) {
    if (
      this.greeting === null ||
      update.sessionUpdate !== 'agent_message_chunk' ||
      update.content.type !== 'text' ||
      update.content.text !== this.greeting
    ) {
      return false
    }
    this.greeting = null
    return true
  }

  private rememberMode(modeId: string) {
    const listed = this.modes?.availableModes
    this.modes = { availableModes: Array.isArray(listed) ? listed : [], currentModeId: modeId }
    this.configOptions = this.configOptions.map((option) =>
      option.category === 'mode' && option.type === 'select'
        ? { ...option, currentValue: modeId }
        : option,
    )
  }

  /** That it stopped, and how if it's the adapter that did. */
  exitError(code: number | null = null, signal: NodeJS.Signals | null = null) {
    const output = this.stderr.trim().split('\n').slice(-3).join('\n')
    const how = signal
      ? `Exited on ${signal}`
      : code === null
        ? 'Exited'
        : `Exited with code ${code}`
    return new AgentError(
      `${agentName(this.agentId)} stopped unexpectedly.`,
      output ? `${how}:\n${output}` : how,
      'agent_quit',
    )
  }
}

/** Gui is quitting: agents told to stop get to end their commands, and are killed if they don't go. */
export function killStoppedAgents() {
  killLeftoverProcesses()
}
