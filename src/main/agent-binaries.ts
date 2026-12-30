import { createHash, randomBytes } from 'node:crypto'
import { constants, createReadStream } from 'node:fs'
import {
  access,
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  statfs,
  writeFile,
} from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, join, resolve as resolvePath, sep } from 'node:path'
import { app } from 'electron'
import type { AgentBinaries, AgentBinary } from '../../scripts/agent-binaries'
import { IS_WINDOWS, THIS_COMPUTER } from '../shared/platform'
import { type AgentBinarySource, type AgentId, agentName } from '../shared/types'
import { replaceFile } from './atomic-file'
import { askForTheRest, type DownloadProgress, download, downloading } from './download'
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
  /** Gui installed it before it was updated itself: the pinned one isn't in yet (`fetchNewer`) */
  earlier?: true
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
      /** Gui installed a copy before it was updated itself, and that's too old for it now */
      outdated: boolean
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
/** How the folder of a copy that's being removed begins */
const ASIDE = '.old-'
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
    void removeEarlier(id, spec)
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
  const earlier = await findEarlier(id, spec)
  if (earlier && compatible(id, earlier.version, spec)) {
    ranEarlier.add(id)
    return { kind: 'ready', binary: { ...earlier, source: 'gui', earlier: true } }
  }
  return {
    kind: 'missing',
    found,
    mismatch: found ? mismatch(found.version, spec) : null,
    needed: spec.minCliVersion,
    outdated: earlier !== null && mismatch(earlier.version, spec) === 'older',
  }
}

/**
 * The newest copy Gui installed before it was updated itself: it keeps the agent working until the
 * pinned one is in, also offline, by the same rule as a CLI of the user's own. Each is asked for
 * its version, so a damaged one is passed over. When Gui can run none of them, the newest.
 */
async function findEarlier(id: PinnedAgentId, spec: AgentBinary) {
  const env = await getShellEnv()
  const copies = (await earlierCopies(id, spec))
    // Not the x64 Gui's on Windows for ARM (`folderFor`).
    .filter((folder) => parseVersion(folder) && folderFor(folder) === folder)
    .sort((a, b) => (meetsVersion(a, b) ? -1 : 1))
  let first: { path: string; version: string } | null = null
  for (const folder of copies) {
    const path = join(agentsDir(), id, folder, 'package', spec.bin)
    if (!(await isExecutable(path))) continue
    // On Windows, a file that isn't a program throws rather than fails.
    const version = await cliVersion(path, env).catch(() => null)
    if (!version) continue
    if (compatible(id, version, spec)) return { path, version }
    first ??= { path, version }
  }
  return first
}

/** The folders of the copies Gui installed other than the pinned one */
async function earlierCopies(id: PinnedAgentId, spec: AgentBinary) {
  const entries = await readdir(join(agentsDir(), id)).catch(() => [])
  return entries.filter((entry) => !entry.startsWith('.') && entry !== folderFor(spec.version))
}

/** Agents Gui ran on an earlier copy since it was opened: a session may still be using it. */
const ranEarlier = new Set<PinnedAgentId>()

/**
 * Once the pinned copy is in, those before it go, but never from under a session: Claude Code
 * starts itself again for some of its work, and Windows won't delete a program that's running.
 * After one was used, that's the next time Gui is opened.
 */
async function removeEarlier(id: PinnedAgentId, spec: AgentBinary) {
  if (ranEarlier.has(id)) return
  const root = join(agentsDir(), id)
  for (const folder of await earlierCopies(id, spec)) {
    // Out of the way first: half a copy, left by quitting here, must not pass for a whole one.
    const aside = join(root, `${ASIDE}${randomBytes(6).toString('hex')}`)
    await replaceFile(join(root, folder), aside).catch(() => undefined)
  }
  for (const entry of await readdir(root).catch(() => [])) {
    if (entry.startsWith(ASIDE)) await removeLeftover(join(root, entry))
  }
}

/** What can't be deleted now (on Windows, something has it open) is tried again another time. */
const removeLeftover = (path: string) =>
  rm(path, { recursive: true, force: true }).catch(() => undefined)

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
  if (status.outdated) return `This version of Gui needs a newer ${name}. Install it to keep going.`
  if (!status.found) return `${name} isn’t installed yet. Gui can set it up for you.`
  const yours = status.found.version
  if (status.mismatch === 'newer') {
    return `Gui needs its own copy of ${name}: yours (${yours}) is newer than it supports. Yours stays as it is.`
  }
  // Two lines on the chat's setup card. A third pushes Send out of a floating chat.
  return `${name} ${yours} is too old for Gui. Update it to ${status.needed}, or let Gui install its own copy.`
}

export type InstallProgress = DownloadProgress

/** All of it came, and it's no copy Gui can use: another download would bring the same. */
class UselessCopy extends Error {}

interface Install {
  done: Promise<void>
  progress: InstallProgress | null
  /** Who's told how far it is */
  told: Set<(progress: InstallProgress) => void>
}
const installs = new Map<PinnedAgentId, Install>()

/**
 * Downloads the exact CLI Gui's adapter was built against from npm, checks it against
 * the hash pinned from bun.lock, and unpacks it into Gui's data folder. Nothing outside
 * that folder changes; a user's own install is left alone. Asked for again while it runs, it's
 * the same download, which the first one's `signal` stops. `tried`: it has to start, too.
 */
export function installAgentBinary(
  id: PinnedAgentId,
  onProgress: (progress: InstallProgress) => void,
  signal: AbortSignal,
  tried = false,
): Promise<void> {
  const running = installs.get(id)
  if (running) {
    running.told.add(onProgress)
    if (running.progress) onProgress(running.progress)
    return running.done
  }
  const told = new Set([onProgress])
  const tell = (progress: InstallProgress) => {
    install.progress = progress
    for (const each of told) each(progress)
  }
  const done = installPinned(id, tell, signal, tried).finally(() => {
    installs.delete(id)
    forgetBinaries(id)
  })
  const install: Install = { done, progress: null, told }
  installs.set(id, install)
  return done
}

async function installPinned(
  id: PinnedAgentId,
  onProgress: (progress: InstallProgress) => void,
  signal: AbortSignal,
  tried: boolean,
) {
  const spec = await pinned(id)
  const root = join(agentsDir(), id)
  await mkdir(root, { recursive: true })
  const archive = join(root, `.download-${folderFor(spec.version)}.tgz`)
  // Leftovers from an install interrupted by a quit or crash. What came of this one is gone on with.
  for (const entry of await readdir(root)) {
    if (entry.startsWith('.') && entry !== basename(archive))
      await removeLeftover(join(root, entry))
  }
  const staging = join(root, `.unpack-${randomBytes(6).toString('hex')}`)
  try {
    if ((await integrityOf(archive)) !== spec.integrity) {
      const name = spec.package.split('/').at(-1) ?? spec.package
      const url = `${registry()}/${spec.package}/-/${name}-${spec.version}.tgz`
      const digest = await download(url, archive, {
        what: agentName(id),
        algorithm: 'sha512',
        encoding: 'base64',
        ask: askForTheRest(),
        resume: true,
        onProgress,
        signal,
      })
      if (`sha512-${digest}` !== spec.integrity) {
        throw new UselessCopy(
          `The ${agentName(id)} download didn’t match its expected checksum, so Gui didn’t install it.`,
        )
      }
    }

    await mkdir(staging)
    await unpack(archive, staging, agentName(id), ['-xzf'])
    const program = join(staging, 'package', spec.bin)
    if (!(await isExecutable(program))) {
      throw new UselessCopy(`The ${agentName(id)} package doesn’t contain ${spec.bin}.`)
    }
    if (tried && !(await cliVersion(program, await getShellEnv()).catch(() => null))) {
      throw new UselessCopy(`${agentName(id)} ${spec.cliVersion} doesn’t start on this computer.`)
    }
    const target = installDir(id, spec)
    await rm(target, { recursive: true, force: true })
    await replaceFile(staging, target)
    await rm(archive, { force: true })
    await removeEarlier(id, spec)
  } catch (error) {
    // What came so far stays, for the next time, unless it's no good or the disk is full.
    const { code } = error as NodeJS.ErrnoException
    if (error instanceof UselessCopy || code === 'ENOSPC' || code === 'EDQUOT')
      await rm(archive, { force: true })
    throw error
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

/** The hash of `file` as bun.lock writes it, or null when there's none. */
async function integrityOf(file: string) {
  const hash = createHash('sha512')
  try {
    for await (const chunk of createReadStream(file)) hash.update(chunk)
  } catch {
    return null
  }
  return `sha512-${hash.digest('base64')}`
}

/** The archive and what's in it take half a gigabyte; the user keeps at least one more. */
const ROOM_BYTES = 1.5e9
/** How long Gui doesn't fetch a copy by itself again that came whole and was no good */
const USELESS_MS = 7 * 24 * 60 * 60_000

/**
 * After an update of Gui: downloads the pinned copy for whoever runs on one that Gui installed
 * before, and goes on with that meanwhile. For nobody else: not beside a CLI of the user's own,
 * and never as a first install. The new one has to start on this computer, or the one that works
 * stays. Says whether it's in, or whether to try `again` later; null when there's nothing to do.
 */
export async function fetchNewer(
  id: PinnedAgentId,
  signal: AbortSignal,
): Promise<'fetched' | 'again' | null> {
  const status = await agentBinary(id).catch(() => null)
  if (status?.kind !== 'ready' || !status.binary.earlier) return null
  const { version } = await pinned(id)
  const root = join(agentsDir(), id)
  const useless = join(root, `.useless-${version}`)
  const since = await stat(useless).then(
    ({ mtimeMs }) => Math.abs(Date.now() - mtimeMs),
    () => Number.POSITIVE_INFINITY,
  )
  if (since < USELESS_MS) return null
  if (downloading() || (await freeBytes(root)) < ROOM_BYTES) return 'again'
  try {
    await installAgentBinary(id, () => undefined, signal, true)
    return 'fetched'
  } catch (error) {
    if (!(error instanceof UselessCopy)) return 'again'
    await writeFile(useless, '').catch(() => undefined)
    return null
  }
}

/** What's free on the disk `folder` is on; no limit when the system doesn't say. */
const freeBytes = (folder: string) =>
  statfs(folder).then(
    ({ bavail, bsize }) => bavail * bsize,
    () => Number.POSITIVE_INFINITY,
  )
