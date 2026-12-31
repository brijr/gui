import {
  type ChildProcess,
  type ExecFileException,
  type ExecFileOptions,
  type ExecFileSyncOptions,
  execFile as nodeExecFile,
  execFileSync as nodeExecFileSync,
  spawn as nodeSpawn,
  type SpawnOptions,
} from 'node:child_process'
import { createRequire } from 'node:module'
import { pipeline, Readable } from 'node:stream'
import type { Worker } from 'node:worker_threads'
import type { UtilityProcess } from 'electron'
import { type IPty, type IPtyForkOptions, spawn as nodeSpawnPty } from 'node-pty'
import { IS_WINDOWS } from '../shared/platform'
import { batchCommandLine, comSpec, isBatchFile } from './windows-cmd'

// Windows: keep libuv and cmd.exe from searching cwd before PATH for bare commands.
if (IS_WINDOWS) process.env.NoDefaultCurrentDirectoryInExePath = '1'

export type {
  ChildProcess,
  ExecFileException,
  ExecFileOptions,
  ExecFileSyncOptions,
  SpawnOptions,
  UtilityProcess,
}

/**
 * What an agent's terminal marks its commands with. Gui started from one inherits them, and
 * tools that detect agents act on them in everything Gui starts: Astro 7's `astro dev`
 * detaches into the background, leaving a server Gui can't stop or show the output of.
 */
const AGENT_MARKERS = new Set([
  'AGENT',
  'AI_AGENT',
  'AMP_CURRENT_THREAD_ID',
  'ANTIGRAVITY_AGENT',
  'AUGMENT_AGENT',
  'CLAUDECODE',
  'CLAUDE_PID',
  'CODEX_THREAD_ID',
  'CRUSH',
  'GEMINI_CLI',
  'OPENCODE',
  'QWEN_CODE',
])
/** What only something an agent started has, whatever kind it is: a command, a hook, a tool server */
const AGENT_ABOVE = new Set([
  ...AGENT_MARKERS,
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_SESSION_ID',
  'CODEX_CI',
  'CODEX_SANDBOX',
])
/**
 * Claude Code's and Codex's own variables: a parent agent's session (ids, ports, sockets), or
 * settings. Those in a shell profile come back with the login shell's env and aren't stripped.
 */
const AGENT_MARKER_PREFIXES = ['CLAUDE_CODE_', 'CODEX_']
/**
 * The ones that say how the user signs in. Set for the whole computer (Windows' environment
 * variables, launchctl, environment.d), no shell profile brings them back, so they're kept,
 * unless there's an agent above Gui: then they may be that agent's. No CODEX_API_KEY: only
 * `codex exec` reads it, not the Codex that Gui runs.
 */
const SIGN_INS = new Set([
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_USE_ANTHROPIC_AWS',
  'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_USE_MANTLE',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_SKIP_ANTHROPIC_AWS_AUTH',
  'CLAUDE_CODE_SKIP_ANTHROPIC_GOOGLE_CLOUD_AUTH',
  'CLAUDE_CODE_SKIP_BEDROCK_AUTH',
  'CLAUDE_CODE_SKIP_FOUNDRY_AUTH',
  'CLAUDE_CODE_SKIP_MANTLE_AUTH',
  'CLAUDE_CODE_SKIP_VERTEX_AUTH',
  'CLAUDE_CODE_CLIENT_CERT',
  'CLAUDE_CODE_CLIENT_KEY',
  'CLAUDE_CODE_CLIENT_KEY_PASSPHRASE',
  'CODEX_ACCESS_TOKEN',
  'CODEX_CA_CERTIFICATE',
  'CODEX_HOME',
])

/** Windows matches variable names without regard to case (`Path` is `PATH`); Unix doesn't. */
const envName = (key: string, windows = IS_WINDOWS) => (windows ? key.toUpperCase() : key)

/** Whether a variable Gui itself was started with stays out of what it starts (`agentAbove`: see SIGN_INS). */
const isInheritedAgentMarker = (name: string, agentAbove: boolean) =>
  AGENT_MARKERS.has(name) ||
  (AGENT_MARKER_PREFIXES.some((prefix) => name.startsWith(prefix)) &&
    (agentAbove || !SIGN_INS.has(name)))

/**
 * What the AppImage runtime exports for Gui itself. zsh runs every command with an exported
 * ARGV0 as its argv[0], so tools that dispatch on it (mise, rustup proxies) see "Gui.AppImage".
 */
const APPIMAGE_VARS = ['APPDIR', 'APPIMAGE', 'ARGV0', 'OWD']
/** Lists electron-builder's AppRun puts the AppImage's mount (APPDIR) in front of. */
const APPIMAGE_PATH_LISTS = ['PATH', 'LD_LIBRARY_PATH', 'XDG_DATA_DIRS', 'GSETTINGS_SCHEMA_DIR']

/**
 * Removes, in place, what running from an AppImage added to `env`: the runtime's variables and
 * the mount's entries in path lists. A list left with nothing is dropped.
 */
function scrubAppImage(env: NodeJS.ProcessEnv) {
  const mount = env.APPDIR?.replace(/\/+$/, '')
  for (const key of APPIMAGE_VARS) delete env[key]
  if (!mount?.startsWith('/')) return
  for (const key of APPIMAGE_PATH_LISTS) {
    const value = env[key]
    if (value === undefined) continue
    const entries = value.split(':')
    const kept = entries.filter((p) => {
      const dir = p.replace(/\/+$/, '')
      return dir !== mount && !dir.startsWith(`${mount}/`)
    })
    if (kept.length === entries.length) continue
    if (kept.some(Boolean)) env[key] = kept.join(':')
    else delete env[key]
  }
}

/** What a project's install reads, not Electron itself: where to get it, and where it's kept. */
const ELECTRON_INSTALL_VARS = new Set([
  'ELECTRON_MIRROR',
  'ELECTRON_NIGHTLY_MIRROR',
  'ELECTRON_CUSTOM_DIR',
  'ELECTRON_CUSTOM_FILENAME',
  'ELECTRON_CACHE',
  'ELECTRON_GET_USE_PROXY',
  'ELECTRON_SKIP_BINARY_DOWNLOAD',
  'ELECTRON_BUILDER_BINARIES_MIRROR',
  'ELECTRON_BUILDER_CACHE',
])

/** A flag for a running Electron (ELECTRON_RUN_AS_NODE), which would reach the user's own. */
export const isElectronFlag = (key: string, windows = IS_WINDOWS) => {
  const name = envName(key, windows)
  return name.startsWith('ELECTRON_') && !ELECTRON_INSTALL_VARS.has(name)
}

/**
 * Questions tools ask before they do anything, switched off for what Gui runs in its log, where
 * no one can type an answer: Nuxt's and Angular's about usage data (off, as nobody said yes),
 * and Corepack's before it downloads the package manager the project names.
 */
const NO_QUESTIONS = {
  NUXT_TELEMETRY_DISABLED: '1',
  NG_CLI_ANALYTICS: 'false',
  COREPACK_ENABLE_DOWNLOAD_PROMPT: '0',
}

/**
 * Drops leftover session markers, Electron flags, and the AppImage's runtime env from `env`.
 * NODE_OPTIONS stays when the user's profile set it (their project may need its memory limit),
 * but not Gui's own, nor for a Node that is Electron: that one ends at once on an option it
 * doesn't have (`--openssl-legacy-provider`). Keys in `extra` are applied after, so an adapter
 * can set CODEX_PATH / CLAUDE_CODE_EXECUTABLE. `questions: 'none'` never replaces an answer the
 * user has set.
 */
export function childEnv(
  base: NodeJS.ProcessEnv,
  extra: Record<string, string | undefined> = {},
  options: { browser?: 'none' | false; questions?: 'none'; windows?: boolean } = {},
): NodeJS.ProcessEnv {
  const { windows = IS_WINDOWS } = options
  const nodeOptions = base !== process.env && !extra.ELECTRON_RUN_AS_NODE
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined) continue
    const name = envName(key, windows)
    if (AGENT_MARKERS.has(name) || isElectronFlag(key, windows)) continue
    if (name === 'NODE_OPTIONS' && !nodeOptions) continue
    env[key] = value
  }
  scrubAppImage(env)
  const set = (key: string, value: string | undefined) => {
    // On Windows, `PATH` replaces `Path`: a child given both gets one of them, unpredictably.
    if (windows) {
      for (const other of Object.keys(env)) {
        if (other !== key && other.toUpperCase() === key.toUpperCase()) delete env[other]
      }
    }
    if (value === undefined) delete env[key]
    else env[key] = value
  }
  for (const [key, value] of Object.entries(extra)) set(key, value)
  if (options.browser === 'none') set('BROWSER', 'none')
  if (options.questions === 'none') {
    const answered = new Set(Object.keys(env).map((key) => envName(key, windows)))
    for (const [key, value] of Object.entries(NO_QUESTIONS)) {
      if (!answered.has(key)) set(key, value)
    }
  }
  // Windows: keep cmd.exe and libuv from resolving bare commands out of the project's cwd.
  if (windows) set('NoDefaultCurrentDirectoryInExePath', '1')
  return env
}

/**
 * Inherited process.env before the login shell runs: parent-agent session vars, the
 * AppImage's runtime env and the NODE_OPTIONS Gui was started with don't leak in, nor into what
 * the shell env falls back to. On Windows no shell runs, and NODE_OPTIONS is the user's own.
 */
export function scrubInheritedEnv(env: NodeJS.ProcessEnv, windows = IS_WINDOWS): NodeJS.ProcessEnv {
  const next = { ...env }
  const agentAbove = Object.keys(next).some((key) => AGENT_ABOVE.has(envName(key, windows)))
  for (const key of Object.keys(next)) {
    if (isInheritedAgentMarker(envName(key, windows), agentAbove)) delete next[key]
  }
  if (!windows) delete next.NODE_OPTIONS
  scrubAppImage(next)
  return next
}

/** Children still running, which a restart would end; a child Gui stops waiting for (`unref`) leaves. */
const running = new Set<object>()

/** How many processes Gui started are still running (see `running`). */
export function runningChildren() {
  return running.size
}

/**
 * Counts `child` as running until it exits, or until Gui lets it go with `unref`. One that
 * never started (no pid) isn't counted. No 'error' listener: that would hide the error from
 * a caller that has none.
 */
function track(child: ChildProcess): ChildProcess {
  if (child.pid === undefined) return child
  running.add(child)
  const done = () => running.delete(child)
  child.once('exit', done)
  const unref = child.unref.bind(child)
  child.unref = () => {
    done()
    unref()
  }
  return child
}

/**
 * How `file` starts on Windows. A batch file (`npm.cmd`) runs through cmd.exe with its
 * arguments escaped (windows-cmd.ts); Node won't start one directly. No console window
 * opens for the child. `detached` is dropped: on Windows it starts the child with no console
 * at all, so every console program it runs in turn (git, node) opens a window of its own.
 * Process trees are stopped with taskkill (killProcessGroup), which needs no group.
 */
function windowsLaunch<T extends { env?: NodeJS.ProcessEnv }>(
  file: string,
  args: readonly string[],
  options: T,
): { file: string; args: readonly string[]; options: T } {
  const launch = { ...options, windowsHide: true, detached: false }
  if (!isBatchFile(file)) return { file, args, options: launch }
  return {
    file: comSpec(options.env ?? process.env),
    args: batchCommandLine(file, args),
    options: { ...launch, windowsVerbatimArguments: true },
  }
}

export interface SpawnProcessOptions extends SpawnOptions {
  extra?: Record<string, string | undefined>
  browser?: 'none' | false
}

/**
 * Starts a child with a scrubbed env. Detached processes get their own group so dispose can
 * stop them and everything they started.
 */
export function spawnProcess(
  command: string,
  args: readonly string[],
  options: SpawnProcessOptions = {},
): ChildProcess {
  const { extra = {}, browser, env, ...rest } = options
  const spawnOptions = { ...rest, env: childEnv(env ?? process.env, extra, { browser }) }
  if (IS_WINDOWS) {
    const launch = windowsLaunch(command, args, spawnOptions)
    return track(nodeSpawn(launch.file, launch.args, launch.options))
  }
  return track(nodeSpawn(command, args, spawnOptions))
}

export interface SpawnPtyOptions extends IPtyForkOptions {
  extra?: Record<string, string | undefined>
  browser?: 'none' | false
  questions?: 'none'
}

/**
 * Runs `start` and keeps the worker threads it makes, and no others: Node tells of each new one
 * in a tick queued as it's made, which comes between the two queued here.
 */
function withWorkers<T>(start: () => T): { made: T; workers: Worker[] } {
  const workers: Worker[] = []
  const keep = (worker: Worker) => {
    workers.push(worker)
  }
  process.nextTick(() => process.on('worker', keep))
  try {
    return { made: start(), workers }
  } finally {
    process.nextTick(() => process.off('worker', keep))
  }
}

/** Starts `file` on a fresh PTY (terminals, dev servers) with the same env scrub as spawn. */
export function spawnPty(file: string, args: string[] | string, options: SpawnPtyOptions): IPty {
  const { extra = {}, browser, questions, env, ...rest } = options
  const start = () =>
    nodeSpawnPty(file, args, {
      ...rest,
      env: childEnv(env ?? process.env, extra, { browser, questions }),
    })
  const { made: pty, workers } = IS_WINDOWS ? withWorkers(start) : { made: start(), workers: [] }
  running.add(pty)
  pty.onExit(() => {
    running.delete(pty)
    // Windows: node-pty reads a PTY in a thread of its own, which it leaves running, 10 MB and
    // more, until Gui quits (microsoft/node-pty#1025). By now nothing reads what it reads. Not
    // with `kill`: seconds later that ends whatever has the exited shell's pid by then.
    for (const worker of workers) void worker.terminate()
  })
  return pty
}

/** Utility processes still running, killed at quit (killLeftoverProcesses). */
const utilities = new Set<UtilityProcess>()

/**
 * Runs the script at `path` in an Electron utility process named `serviceName`, with the same
 * env scrub as spawn: for native code that mustn't be able to take Gui down with it.
 */
export function forkUtility(path: string, args: string[], serviceName: string): UtilityProcess {
  // Loaded here: everything else in this module works without Electron (the tests' scripts).
  const { utilityProcess } = createRequire(import.meta.url)('electron') as typeof import('electron')
  const child = utilityProcess.fork(path, args, {
    serviceName,
    stdio: 'ignore',
    env: childEnv(process.env) as Record<string, string>,
  })
  running.add(child)
  utilities.add(child)
  child.once('exit', () => {
    running.delete(child)
    utilities.delete(child)
  })
  return child
}

/** Ends a utility process at once, whatever its native code is doing. */
export function killUtility(child: UtilityProcess) {
  if (!utilities.has(child)) return
  // Still starting, it has no pid, and Electron's own kill does nothing.
  if (child.pid === undefined) child.once('spawn', () => killUtility(child))
  else endOwnProcess(child.pid)
}

/** Ends one of Gui's own helper processes at once: a utility's, or a page's (its renderer). */
export function endOwnProcess(pid: number) {
  // 0 is Gui's whole process group.
  if (pid <= 0 || pid === process.pid) return
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    // already gone
  }
}

/** `timeout` for a program that may take as long as it likes. Say why where it's used. */
export const NO_LIMIT = 0
/** `timeout` for unpacking a download of a few hundred megabytes, on a slow disk too. */
export const UNPACK_MS = 5 * 60_000

/**
 * One-shot `execFile`, with the same env scrub as spawn when `env` is omitted or passed. It must
 * be told how long to wait: a program that hangs (a disk that's gone, a question nobody sees)
 * otherwise holds whatever asked for it until Gui quits.
 */
export const execFile = (
  file: string,
  args: readonly string[],
  options: ExecFileOptions & { timeout: number; encoding?: BufferEncoding },
  callback: (error: ExecFileException | null, stdout: string, stderr: string) => void,
): ChildProcess => {
  const launch = execLaunch(file, args, options)
  return track(nodeExecFile(launch.file, launch.args, launch.options, callback))
}

/**
 * `execFile`'s limit for a program that only reads something: it's killed outright, as one that
 * ignores the usual polite signal would hold Gui for as long as it likes. Whatever it started
 * can't: at the limit Node stops reading, whoever still has the output open. Never for one that
 * writes (git's own cleanup, for one, runs on the polite signal). On Windows every signal ends a
 * program outright.
 */
export const readLimit = (timeout: number) => ({ timeout, killSignal: 'SIGKILL' }) as const

export const execFileSync: typeof nodeExecFileSync = ((
  file: string,
  argsOrOptions?: unknown,
  options?: unknown,
) => {
  const launch = Array.isArray(argsOrOptions)
    ? execLaunch(file, argsOrOptions, (options as ExecFileSyncOptions | undefined) ?? {})
    : execLaunch(file, [], (argsOrOptions as ExecFileSyncOptions | undefined) ?? {})
  return nodeExecFileSync(launch.file, launch.args, launch.options)
}) as typeof nodeExecFileSync

/**
 * `GIT_ALLOW_PROTOCOL` for git to contact no remote: no way to reach one can have this name. Not
 * an empty value, which on Windows can pass for none at all, and then git allows every one.
 */
export const NO_PROTOCOL = '-'

/**
 * Writes a child's whole stdin and closes it. A child that exits without reading it (git
 * failing on its arguments, a missing repo) closes the pipe, and the write's EPIPE would be
 * an uncaught error in main; the child's own exit already says it failed. Input in pieces is
 * asked for as the child reads it.
 */
export function endInput(child: ChildProcess, input: string | AsyncIterable<Buffer> = '') {
  if (!child.stdin) return
  if (typeof input !== 'string') {
    pipeline(Readable.from(input, { highWaterMark: 1 }), child.stdin, () => undefined)
    return
  }
  child.stdin.on('error', () => undefined)
  child.stdin.end(input)
}

/**
 * Writes `chunk` to a child's stdin while it runs and reads it as it comes (Voice mode's
 * audio, main/voice.ts), without waiting; one that exits early isn't an uncaught EPIPE.
 * False, and nothing written, once its stdin has ended or closed.
 */
export function writeInput(child: ChildProcess, chunk: Uint8Array): boolean {
  const { stdin } = child
  if (!stdin || stdin.destroyed || stdin.writableEnded) return false
  if (stdin.listenerCount('error') === 0) stdin.on('error', () => undefined)
  stdin.write(chunk)
  return true
}

function execLaunch<T extends { env?: NodeJS.ProcessEnv }>(
  file: string,
  args: readonly string[],
  options: T,
) {
  const scrubbed = { ...options, env: childEnv(options.env ?? process.env) }
  return IS_WINDOWS ? windowsLaunch(file, args, scrubbed) : { file, args, options: scrubbed }
}

/** Agent process groups sent SIGTERM and not yet past their SIGKILL grace period. */
const liveGroups = new Set<number>()

/** Whether an agent's processes are still being stopped. */
export function stoppingAgents() {
  return liveGroups.size > 0
}

export function registerLiveGroup(pid: number) {
  liveGroups.add(pid)
}

export function unregisterLiveGroup(pid: number) {
  liveGroups.delete(pid)
}

/**
 * Signals the process group. Only while the leader is alive is its own pid a fallback:
 * once it has exited, the pid may belong to some other process.
 */
export function killProcessGroup(pid: number, signal: NodeJS.Signals, leaderAlive: boolean) {
  if (IS_WINDOWS) {
    // No groups and no signals: the tree is ended at once, whatever `signal` asks. Only
    // from a live leader, which taskkill finds the tree by; a dead one's pid may be reused.
    if (leaderAlive) void killProcessTree(pid)
    return
  }
  try {
    process.kill(-pid, signal)
  } catch {
    if (!leaderAlive) return
    try {
      process.kill(pid, signal)
    } catch {
      // already gone
    }
  }
}

const taskkill = () => `${process.env.SystemRoot ?? 'C:\\Windows'}\\System32\\taskkill.exe`

/**
 * Windows: ends `pid` and every process descended from it (`taskkill /T /F`, which finds
 * them by parent pid). Resolves once taskkill is done, with the processes it ended; null when
 * `pid` wasn't running, or one of them couldn't be ended.
 */
export function killProcessTree(pid: number): Promise<number[] | null> {
  return new Promise((resolve) => {
    nodeExecFile(
      taskkill(),
      ['/PID', String(pid), '/T', '/F'],
      { windowsHide: true, timeout: 10_000 },
      (error, stdout) => resolve(error ? null : endedPids(stdout)),
    )
  })
}

/**
 * The pids taskkill names: in every language, each process it ended is a line with that
 * process's pid and its parent's. Gui is the parent of the first.
 */
export function endedPids(stdout: string, self = process.pid): number[] {
  const pids = new Set((stdout.match(/\d+/g) ?? []).map(Number))
  pids.delete(self)
  return [...pids]
}

/** `killProcessTree`, blocking: for quitting, when nothing runs after. */
export function killProcessTreeSync(pid: number) {
  try {
    nodeExecFileSync(taskkill(), ['/PID', String(pid), '/T', '/F'], {
      windowsHide: true,
      timeout: 10_000,
      stdio: 'ignore',
    })
  } catch {
    // Not running any more.
  }
}

/**
 * How long a stopped agent has once Gui has quit. Claude Code needs 1.5 s for a command that
 * ignores the first signal, and Codex takes 2 s to go; the rest is for a slow computer.
 */
const LAST_GRACE_MS = 5000
const LOOK_EVERY_MS = 200

/**
 * Kills the process groups it's given once their time is up. One that's gone is dropped at the
 * next look, before its number can belong to anything else.
 */
const KILL_LATER = `
looks=${LAST_GRACE_MS / LOOK_EVERY_MS}
while [ $looks -gt 0 ]; do
  left=
  for group in "$@"; do kill -s 0 -- "-$group" && left="$left $group"; done
  [ -n "$left" ] || exit 0
  set -- $left
  sleep ${LOOK_EVERY_MS / 1000}
  looks=$((looks - 1))
done
for group in "$@"; do kill -s KILL -- "-$group"; done
`

/** Has a shell that outlives Gui run KILL_LATER; false when it can't be started. */
function killLater(groups: number[]) {
  try {
    const args = ['-c', KILL_LATER, 'gui-quit', ...groups.map(String)]
    const shell = spawnProcess('/bin/sh', args, { cwd: '/', detached: true, stdio: 'ignore' })
    shell.on('error', () => undefined)
    return shell.pid !== undefined
  } catch {
    return false
  }
}

/**
 * Quitting: sees to every agent told to stop and still there, and ends utility processes.
 * An agent runs its commands in process groups of their own, so only the agent can end them, and
 * it needs a moment for it. Killed at once it would leave them running for good. Quitting doesn't
 * wait for it, and a timer dies with Gui, so a shell kills what doesn't go by itself.
 */
export function killLeftoverProcesses() {
  const groups = [...liveGroups]
  liveGroups.clear()
  // Windows: stopping an agent ended its commands with it (killProcessTree).
  if (!IS_WINDOWS && groups.length > 0 && !killLater(groups)) {
    for (const pid of groups) killProcessGroup(pid, 'SIGKILL', false)
  }
  for (const child of utilities) killUtility(child)
}
