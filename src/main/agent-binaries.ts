import { randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { access, mkdir, readdir, readFile, realpath, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, join, resolve as resolvePath, sep } from 'node:path'
import { app } from 'electron'
import type { AgentBinaries, AgentBinary } from '../../scripts/agent-binaries'
import { IS_WINDOWS, THIS_COMPUTER } from '../shared/platform'
import { type AgentBinarySource, type AgentId, agentName } from '../shared/types'
import { replaceFile } from './atomic-file'
import { askForTheRest, type DownloadProgress, download } from './download'
import { DetailedError } from './errors'
import { folderFor } from './node-paths'
import { folders, isExecutableFile } from './path-folders'
import { execFile, readLimit } from './process'
import { getShellEnv } from './shell-env'
import { unpack } from './unpack'

declare const __GUI_AGENT_BINARIES__: AgentBinaries

const REGISTRY = 'https://registry.npmjs.org'
/**
 * A first `--version` can be slow: Muse's launcher downloads its binary on a first run, agy and
 * muse update themselves when run, and macOS scans a new binary before it first runs.
 */
export const VERSION_TIMEOUT_MS = 30_000
/** Where installers put the CLIs, for when the login shell's PATH doesn't cover them. */
const COMMON_BIN_DIRS = ['.local/bin', '.claude/local', '.npm-global/bin', '.bun/bin']
const SYSTEM_BIN_DIRS = IS_WINDOWS ? [] : ['/opt/homebrew/bin', '/usr/local/bin']
const COMMANDS = { claude: 'claude', codex: 'codex' } as const
/** The npm package each CLI comes in, and the file of it that npm's launcher starts */
const PACKAGES = {
  claude: ['@anthropic-ai/claude-code', '@anthropic-ai/claude-code/bin/claude.exe'],
  codex: ['@openai/codex', '@openai/codex/bin/codex.js'],
} as const
/** Amp comes in the second package, which the first brings along; `amp` is either's. */
const AMP_PACKAGES = ['@sourcegraph/amp', '@ampcode/cli']
const AMP_PROGRAM = '@ampcode/cli/bin/amp.exe'
/**
 * How the user updates their own CLI. `codex update` finds how Codex was installed (npm, bun,
 * Homebrew or the standalone installer) and runs that one's update.
 */
const UPDATE_COMMANDS = { claude: 'claude update', codex: 'codex update' } as const

/** The agents whose CLI Gui pins (and can download); other agents bring their own. */
export type PinnedAgentId = keyof typeof COMMANDS

export function pinnedAgent(id: AgentId): PinnedAgentId | null {
  return id === 'claude' || id === 'codex' ? id : null
}

/** An agent CLI Gui can run, and where it came from. */
export interface ResolvedBinary {
  path: string
  version: string
  source: AgentBinarySource
}

export type BinaryStatus =
  | { kind: 'ready'; binary: ResolvedBinary }
  /** `found` is the user's own CLI when it's too old (or too new) for Gui's adapter. */
  | {
      kind: 'missing'
      found: { path: string; version: string } | null
      /** Whether `found` is older or newer than the versions Gui's adapter supports */
      mismatch: 'older' | 'newer' | null
      /** The oldest version Gui accepts */
      needed: string
    }

/** The agent's CLI isn't on this Mac (any longer): it reads as Not installed, never as an error. */
export class AgentMissingError extends DetailedError {
  /** Its name for usage data (analytics-queue.ts) */
  readonly failure = 'not_installed'

  constructor(message: string, detail: string | null = null) {
    super(message, detail)
  }
}

/**
 * The pinned CLI for this Mac. Unpackaged builds (dev, e2e) may swap the manifest via
 * GUI_AGENT_MANIFEST to install from a local registry; packaged builds never do.
 */
async function pinned(id: PinnedAgentId): Promise<AgentBinary> {
  let binaries = __GUI_AGENT_BINARIES__
  const override = !app.isPackaged ? process.env.GUI_AGENT_MANIFEST : undefined
  if (override) binaries = JSON.parse(await readFile(override, 'utf8')) as AgentBinaries
  const spec = binaries[id][`${process.platform}-${process.arch}`]
  if (!spec) throw new Error(`${agentName(id)} isn’t available for ${THIS_COMPUTER}.`)
  return spec
}

function registry() {
  return (!app.isPackaged && process.env.GUI_AGENT_REGISTRY) || REGISTRY
}

const agentsDir = () => join(app.getPath('userData'), 'agents')
const installDir = (id: PinnedAgentId, spec: AgentBinary) =>
  join(agentsDir(), id, folderFor(spec.version))

function parseVersion(text: string) {
  const match = text.match(/(\d+)\.(\d+)\.(\d+)/)
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null
}

/** Whether `version` (a CLI's `--version` output) is `floor` or later; false when it has none. */
export function meetsVersion(version: string, floor: string) {
  const have = parseVersion(version)
  const min = parseVersion(floor)
  if (!have || !min) return false
  for (let i = 0; i < 3; i++) {
    if (have[i] !== min[i]) return (have[i] ?? 0) > (min[i] ?? 0)
  }
  return true
}

/** Whether `version` is newer than the CLI Gui comes with, or none Gui can read. */
export function isNewer(id: PinnedAgentId, version: string) {
  const spec = __GUI_AGENT_BINARIES__[id][`${process.platform}-${process.arch}`]
  return spec !== undefined && !meetsVersion(spec.cliVersion, version)
}

/**
 * Whether Gui may run the user's own CLI: at or above the floor set by hand in
 * scripts/agent-binaries.ts. Codex has no ceiling; the agent health check verifies it starts.
 * Claude Code must also be on the SDK's major.minor line (2.1): a newer line reads as too new.
 */
export function compatible(id: PinnedAgentId, version: string, spec: AgentBinary) {
  if (id === 'codex') return meetsVersion(version, spec.minCliVersion)
  const have = parseVersion(version)
  const min = parseVersion(spec.minCliVersion)
  const line = parseVersion(spec.cliVersion)
  if (!have || !min || !line) return false
  return have[0] === line[0] && have[1] === line[1] && have[2] >= min[2]
}

export function mismatch(version: string, spec: AgentBinary): 'older' | 'newer' {
  const have = parseVersion(version) ?? [0, 0, 0]
  const min = parseVersion(spec.minCliVersion) ?? [0, 0, 0]
  for (let i = 0; i < 3; i++) {
    if (have[i] !== min[i]) return (have[i] ?? 0) < (min[i] ?? 0) ? 'older' : 'newer'
  }
  return 'newer'
}

async function isExecutable(path: string) {
  try {
    await access(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** What a CLI's `--version` gave: its version as `x.y.z`, or why Gui couldn't read one. */
export type VersionRead = { version: string } | { version: null; timedOut: boolean; detail: string }

/**
 * Runs a CLI's `--version`. A version it prints counts even when it then exits with an error
 * (one that also checks for updates, say); `timedOut` when it didn't finish in time.
 */
export function readCliVersion(
  path: string,
  env: NodeJS.ProcessEnv,
  timeoutMs = VERSION_TIMEOUT_MS,
): Promise<VersionRead> {
  return new Promise((resolve) => {
    execFile(path, ['--version'], { ...readLimit(timeoutMs), env }, (error, stdout) => {
      const version = parseVersion(String(stdout ?? ''))
      if (version) return resolve({ version: version.join('.') })
      const command = `\`${path} --version\``
      if (error?.killed) {
        const seconds = Math.round(timeoutMs / 1000)
        return resolve({
          version: null,
          timedOut: true,
          detail: `${command} didn’t finish within ${seconds} seconds.`,
        })
      }
      const code = typeof error?.code === 'number' ? ` (it exited with code ${error.code})` : ''
      resolve({
        version: null,
        timedOut: false,
        detail: `${command} didn’t print a version${code}.`,
      })
    })
  })
}

/** The version a CLI's `--version` prints, as `x.y.z`; null when Gui couldn't read one. */
export async function cliVersion(path: string, env: NodeJS.ProcessEnv) {
  return (await readCliVersion(path, env)).version
}

/** What a launcher starts with the arguments it got: from its own folder, or a whole path */
const LAUNCHED = /"(?:%~dp0\\|%dp0%\\)?([^"%\r\n]+\.(?:exe|js|cmd))"\s+%\*/gi
/** Volta's launchers name no path: it keeps each package in a folder of its own beside them. */
const VOLTA = /^volta run %~n0 %\*/im
/** Sets a variable that no package manager's launcher does: somebody's own, with a purpose. */
const OWN_SETTING = /\bset\s+(?:\/\w\s+)?"?(?!(?:dp0|_prog|PATHEXT|NODE_PATH|PATH)=)\w+=/i

/**
 * Windows: the program in the CLI's own npm package behind `<command>.cmd` in `dir`, the batch
 * file npm, pnpm, Yarn and Volta put on the PATH. It's only read, never run: the adapters can't
 * start a batch file. Null when there's none, or it starts anything else.
 */
export async function behindLauncher(
  dir: string,
  id: PinnedAgentId,
  spec: AgentBinary,
): Promise<string | null> {
  const [pkg, starts] = PACKAGES[id]
  try {
    const file = await launchedFile(dir, `${COMMANDS[id]}.cmd`, starts, [pkg])
    return file && (await packagedProgram(file, spec))
  } catch {
    // Gone or unreadable: nothing Gui can run.
    return null
  }
}

/**
 * Amp's own program for its adapter, which can't start a batch file either: `cliPath`, or on
 * Windows, where that's npm's `amp.cmd`, the program behind it. An Amp from before it came as a
 * program has none.
 */
export async function ampProgram(cliPath: string): Promise<string> {
  if (!IS_WINDOWS || !/\.(cmd|bat)$/i.test(cliPath)) return cliPath
  const file = await launchedFile(dirname(cliPath), 'amp.cmd', AMP_PROGRAM, AMP_PACKAGES).catch(
    () => null,
  )
  if (file && (await isExecutableFile(file))) return file
  throw new DetailedError(
    'Gui can’t start this copy of Amp. Install Amp again from ampcode.com, then try again.',
    `\`${cliPath}\` doesn’t start Amp’s own program.`,
  )
}

/** The file of a package, `<package>/<path in it>`, that the batch file `name` in `dir` starts. */
async function launchedFile(dir: string, name: string, starts: string, packages: string[]) {
  const packaged = join('node_modules', starts).toLowerCase()
  let launcher = await folders.find(dir, [name])
  // Yarn's and Volta's lead to another one, beside the package.
  for (let hop = 0; launcher && hop < 2; hop++) {
    const text = await readFile(launcher, 'utf8')
    if (OWN_SETTING.test(text)) return null
    const folder = dirname(launcher)
    const named = [...text.matchAll(LAUNCHED)].map(([, path = '']) =>
      resolvePath(folder, path.replaceAll('\\', sep)),
    )
    const file = named.find((path) => path.toLowerCase().endsWith(packaged))
    if (file) return file
    launcher = named.find((path) => basename(path).toLowerCase() === name) ?? null
    if (!VOLTA.test(text)) continue
    for (const pkg of packages) {
      launcher ??= await folders.find(join(folder, '..', 'tools', 'image', 'packages', pkg), [name])
    }
  }
  return null
}

/**
 * What `file` of an npm package comes down to: itself, or, for Codex's script, the program for
 * this computer, which npm puts in the package's own node_modules or beside the package.
 */
async function packagedProgram(file: string, spec: AgentBinary) {
  if (!file.endsWith('.js')) return (await isExecutableFile(file)) ? file : null
  const root = await realpath(dirname(dirname(file)))
  for (const modules of [join(root, 'node_modules'), join(root, '..', '..')]) {
    const program = join(modules, spec.devDir, spec.bin)
    if (await isExecutableFile(program)) return program
  }
  return null
}

/**
 * The user's own install: first on their login-shell PATH, then where installers put it. One
 * Gui can run wins over one before it that it can't: an old copy can linger ahead of the one
 * the user runs (a global npm install left behind by Claude Code's own installer, whose
 * `claude` is often a shell alias to ~/.claude/local). Else the first, to say why it can't.
 */
async function findInstalled(id: PinnedAgentId, spec: AgentBinary) {
  const env = await getShellEnv()
  const home = homedir()
  const dirs = [
    ...new Set([
      ...(env.PATH ?? '').split(delimiter).filter(Boolean),
      ...COMMON_BIN_DIRS.map((dir) => join(home, dir)),
      ...SYSTEM_BIN_DIRS,
    ]),
  ]
  type Found = { path: string; version: string } | null
  const runs = (found: Found) => found !== null && compatible(id, found.version, spec)
  const look = async (find: (dir: string) => Promise<string | null>) => {
    let first: Found = null
    for (const dir of dirs) {
      const path = await find(dir)
      // On Windows, a file that isn't a program (npm 12 leaves one unless told to run the
      // package's script) throws rather than fails.
      const version = path && (await cliVersion(path, env).catch(() => null))
      if (!version) continue
      if (compatible(id, version, spec)) return { path, version }
      first ??= { path, version }
    }
    return first
  }
  const name = IS_WINDOWS ? `${COMMANDS[id]}.exe` : COMMANDS[id]
  const program = (dir: string) => folders.find(dir, [name])
  let found = await look(program)
  // None, or none it can run: it may be on a slow disk that hasn't answered yet.
  if (!runs(found) && (await folders.read(dirs))) found = await look(program)
  if (!IS_WINDOWS || runs(found)) return found
  const behind = await look((dir) => behindLauncher(dir, id, spec))
  return runs(behind) ? behind : (found ?? behind)
}

async function resolve(id: PinnedAgentId): Promise<BinaryStatus> {
  const spec = await pinned(id)
  // An exact copy Gui installed always matches its adapter.
  const own = join(installDir(id, spec), 'package', spec.bin)
  if (await isExecutable(own)) {
    return { kind: 'ready', binary: { path: own, version: spec.cliVersion, source: 'gui' } }
  }
  const found = await findInstalled(id, spec)
  if (found && compatible(id, found.version, spec)) {
    return { kind: 'ready', binary: { ...found, source: 'yours' } }
  }
  if (!app.isPackaged) {
    const dev = join(app.getAppPath(), 'node_modules', spec.devDir, spec.bin)
    if (await isExecutable(dev)) {
      return { kind: 'ready', binary: { path: dev, version: spec.cliVersion, source: 'bundled' } }
    }
  }
  return {
    kind: 'missing',
    found,
    mismatch: found ? mismatch(found.version, spec) : null,
    needed: spec.minCliVersion,
  }
}

const resolutions = new Map<PinnedAgentId, Promise<BinaryStatus>>()

/** Which CLI an agent would run with. Cached; `forgetBinaries` re-checks. */
export function agentBinary(id: PinnedAgentId): Promise<BinaryStatus> {
  let resolution = resolutions.get(id)
  if (!resolution) {
    resolution = resolve(id)
    resolutions.set(id, resolution)
    resolution.catch(() => resolutions.delete(id))
  }
  return resolution
}

export function forgetBinaries(id?: PinnedAgentId) {
  if (id) resolutions.delete(id)
  else resolutions.clear()
}

/** The CLI to run, or an error saying what's needed when there's none. */
export async function requireAgentBinary(id: PinnedAgentId): Promise<ResolvedBinary> {
  let status = await agentBinary(id)
  // Not there any more: pnpm keeps each version in a folder of its own, gone after an update.
  if (status.kind === 'ready' && !(await isExecutable(status.binary.path))) {
    forgetBinaries(id)
    status = await agentBinary(id)
  }
  if (status.kind === 'ready') return status.binary
  throw new AgentMissingError(missingMessage(id, status))
}

export function missingMessage(
  id: PinnedAgentId,
  status: Extract<BinaryStatus, { kind: 'missing' }>,
) {
  const name = agentName(id)
  if (!status.found) return `${name} isn’t installed yet. Gui can set it up for you.`
  const yours = status.found.version
  if (status.mismatch === 'newer') {
    return `Gui needs its own copy of ${name}: yours (${yours}) is newer than it supports. Yours stays as it is.`
  }
  return `Gui needs ${name} ${status.needed} or newer (yours is ${yours}). Run \`${UPDATE_COMMANDS[id]}\` in a terminal, then check again, or let Gui install its own copy.`
}

export type InstallProgress = DownloadProgress

/**
 * Downloads the exact CLI Gui's adapter was built against from npm, checks it against
 * the hash pinned from bun.lock, and unpacks it into Gui's data folder. Nothing outside
 * that folder changes; a user's own install is left alone.
 */
export async function installAgentBinary(
  id: PinnedAgentId,
  onProgress: (progress: InstallProgress) => void,
  signal: AbortSignal,
) {
  const spec = await pinned(id)
  const root = join(agentsDir(), id)
  await mkdir(root, { recursive: true })
  // Leftovers from an install interrupted by a quit or crash.
  for (const entry of await readdir(root)) {
    if (entry.startsWith('.')) await rm(join(root, entry), { recursive: true, force: true })
  }
  const tag = randomBytes(6).toString('hex')
  const archive = join(root, `.download-${tag}.tgz`)
  const staging = join(root, `.unpack-${tag}`)
  try {
    const name = spec.package.split('/').at(-1) ?? spec.package
    const url = `${registry()}/${spec.package}/-/${name}-${spec.version}.tgz`
    const digest = await download(url, archive, {
      what: agentName(id),
      algorithm: 'sha512',
      encoding: 'base64',
      ask: askForTheRest(),
      onProgress,
      signal,
    })
    if (`sha512-${digest}` !== spec.integrity) {
      throw new Error(
        `The ${agentName(id)} download didn’t match its expected checksum, so Gui didn’t install it.`,
      )
    }

    await mkdir(staging)
    await unpack(archive, staging, agentName(id), ['-xzf'])
    if (!(await isExecutable(join(staging, 'package', spec.bin)))) {
      throw new Error(`The ${agentName(id)} package doesn’t contain ${spec.bin}.`)
    }
    const target = installDir(id, spec)
    await rm(target, { recursive: true, force: true })
    await replaceFile(staging, target)
    // Older versions Gui installed are no longer used.
    for (const entry of await readdir(root)) {
      if (entry !== basename(target) && !entry.startsWith('.')) {
        await rm(join(root, entry), { recursive: true, force: true })
      }
    }
  } finally {
    await rm(archive, { force: true })
    await rm(staging, { recursive: true, force: true })
    forgetBinaries(id)
  }
}
