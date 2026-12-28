import { createHash } from 'node:crypto'
import { lstat, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname, join, posix } from 'node:path'
import { THIS_COMPUTER } from '../shared/platform'
import type { PackageManager, ProjectInfo, ProjectSetup, WorkspaceApp } from '../shared/types'
import { findExecutable } from './executables'
import { installedStamps, recordInstall } from './install-state'
import { hasPackages, hasProgram } from './installed-packages'
import { hasArmNode } from './node-paths'
import {
  detectPackageManager,
  exists,
  expandPatterns,
  LOCKFILES,
  type PackageJson,
  type PackageManagerFallback,
  packageFields,
  readPackageJson,
  realRelative,
  workspacePatterns,
} from './project'
import { packageOf, startPrograms } from './start-programs'
import { runsInWsl, startInWsl, wslFolder } from './wsl'

export const ENV_EXAMPLES = ['.env.example', '.env.sample', '.env.template']
/** Any of these means the env is already set up. */
const ENV_LOCALS = ['.env', '.env.local', '.env.development.local']
/** Next.js and Vite both load it, and their templates gitignore `*.local`. */
const ENV_TARGET = '.env.local'

const MISSING_TOOL: Record<PackageManager, string> = {
  bun: `bun isn’t installed on ${THIS_COMPUTER}. Install it from bun.sh, then try again.`,
  pnpm: `pnpm isn’t installed on ${THIS_COMPUTER}. Install it from pnpm.io (or run \`corepack enable pnpm\`), then try again.`,
  yarn: `Yarn isn’t installed on ${THIS_COMPUTER}. Install it from yarnpkg.com (or run \`corepack enable yarn\`), then try again.`,
  npm: `Node.js isn’t set up on ${THIS_COMPUTER} yet. Set it up from the card above, then try again.`,
}

export const installCommand = (pm: PackageManager) => `${pm} install`

/** Package manager bins and the package manager each needs (`npx` is npm's). */
const TOOL_OF: Record<string, PackageManager> = {
  bun: 'bun',
  bunx: 'bun',
  pnpm: 'pnpm',
  pnpx: 'pnpm',
  yarn: 'yarn',
  npm: 'npm',
  npx: 'npm',
}

/** The executable after any leading environment assignments. */
export function firstCommandWord(command: string): string {
  const words = command.trim().split(/\s+/)
  while (words[0] && /^\w+=/.test(words[0])) words.shift()
  return words[0] ?? ''
}

/** The package manager a start command runs with (`pnpm run dev`), or null for anything else. */
export function packageManagerOf(command: string): PackageManager | null {
  return TOOL_OF[firstCommandWord(command)] ?? null
}

/** What the project needs before its preview can run; null when nothing. */
export async function detectSetup(
  project: ProjectInfo,
  apps: WorkspaceApp[] | null,
  fallback: PackageManagerFallback = 'npm',
): Promise<ProjectSetup | null> {
  const inWsl = wslFolder(project.root) !== null
  const [installs, wsl, env] = await Promise.all([
    apps || inWsl ? [] : installsNeeded(project, fallback),
    apps ? null : wslStart(project, fallback),
    detectEnv(project.root, project.appDir),
  ])
  return settleSetup({ apps, dependencies: installs.length ? 'missing' : 'ok', wsl, env })
}

/**
 * How to start a project inside WSL, which Gui can't; null for any other, or with nothing to
 * start. A start command that runs in WSL by itself is Gui's to run, like any project's.
 */
export async function wslStart(
  project: ProjectInfo,
  fallback: PackageManagerFallback = 'npm',
): Promise<ProjectSetup['wsl']> {
  const folder = wslFolder(project.root)
  if (!folder || !project.devCommand || runsInWsl(project.devCommand)) return null
  const installs = (await installsNeeded(project, fallback)).map(({ dir, packageManager }) => ({
    dir,
    command: installCommand(packageManager),
  }))
  return { distro: folder.distro, command: startInWsl(folder.path, project, installs) }
}

/** Null once there's nothing left to do or show. */
export function settleSetup(setup: ProjectSetup): ProjectSetup | null {
  const { apps, dependencies, env, node, consent, wsl } = setup
  return apps || dependencies !== 'ok' || env || node || consent || wsl ? setup : null
}

function declaresDependencies(pkg: PackageJson) {
  const has = (value: unknown) =>
    !!value && typeof value === 'object' && Object.keys(value).length > 0
  return has(pkg.dependencies) || has(pkg.devDependencies) || pkg.workspaces !== undefined
}

/** A folder Gui installs dependencies in: the (workspace) root, or another with its own. */
export interface InstallTarget {
  /** Relative to the project root, POSIX; '' for the root */
  dir: string
  packageManager: PackageManager
  /** Its package.json dependencies and lockfile as they are now (`dependencyStamp`) */
  stamp: string
  /** What its package.json, and its workspaces', ask for: what an install itself doesn't change */
  asks: string
}

/** What else decides what an install puts in node_modules (pnpm's catalogs, Yarn's settings). */
const INSTALL_CONFIG = ['pnpm-workspace.yaml', '.yarnrc.yml', '.npmrc']
/** The package.json fields an install reads; editing a script doesn't need a new install. */
const DEPENDENCY_FIELDS = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
  'bundledDependencies',
  'overrides',
  'resolutions',
  'pnpm',
  'workspaces',
  'packageManager',
] as const
/** Lockfiles past this are hashed by their size and time, not read. */
const MAX_HASHED_FILE = 64 * 1024 * 1024
/** Bounded cache of lockfile/config content hashes, validated by stat metadata on each call. */
const FILE_STAMP_CACHE_MAX = 256
/**
 * Never trust a stat-only cache hit on a file touched within this window: on Windows NTFS
 * (~15.6 ms clock tick) and coarse filesystems, an in-place same-length overwrite can keep
 * identical size, inode, mtimeNs, and ctimeNs.
 */
const FILE_STAMP_RACY_NS = 2_000_000_000n
const fileStampCache = new Map<
  string,
  { size: bigint; mtimeNs: bigint; ctimeNs: bigint; ino: bigint; stamp: string }
>()

/**
 * Where the project installs: its root when that declares dependencies, and the folder its
 * app runs in when that has a package.json of its own outside the root's workspaces (an
 * app in `web/` next to a backend), as well as those its start command goes into
 * (`cd client && npm run dev`). Each comes with its stamp.
 */
export async function installTargets(
  project: ProjectInfo,
  fallback: PackageManagerFallback = 'npm',
): Promise<InstallTarget[]> {
  const { root, appDir } = project
  const rootPkg = await readPackageJson(root)
  const targets: InstallTarget[] = []
  const workspaces = await expandPatterns(root, await workspacePatterns(root, rootPkg))
  if (rootPkg && declaresDependencies(rootPkg)) {
    const [packageManager, stamp, asks] = await Promise.all([
      detectPackageManager(root, rootPkg, fallback),
      dependencyStamp(root, rootPkg, workspaces),
      dependenciesAsked(root, rootPkg, workspaces),
    ])
    targets.push({ dir: '', packageManager, stamp, asks })
  }
  const started = (await startPrograms(project)).map((program) => program.dir)
  for (const inside of new Set([appDir, ...started])) {
    if (!inside || workspaces.includes(inside)) continue
    const dir = join(root, inside)
    if (!(await realRelative(root, dir))) continue
    const pkg = await readPackageJson(dir)
    if (!pkg || !declaresDependencies(pkg)) continue
    const [packageManager, stamp, asks] = await Promise.all([
      detectPackageManager(dir, pkg, fallback),
      dependencyStamp(dir, pkg, []),
      dependenciesAsked(dir, pkg, []),
    ])
    targets.push({ dir: inside, packageManager, stamp, asks })
  }
  return targets
}

/**
 * After the stamp of an install that didn't bring the program the app starts with (one that
 * leaves out devDependencies, say): another like it won't either.
 */
const NO_PROGRAM = ' without the program'

/**
 * The targets whose install brings a program the app starts with (`vite`) that isn't there: a
 * node_modules with only a cache in it, one from Windows, or an install that was cut short.
 */
async function withoutProgram(project: ProjectInfo, targets: InstallTarget[]) {
  const without = new Set<InstallTarget>()
  for (const { dir, bin } of await startPrograms(project)) {
    const name = packageOf(bin)
    for (const from of new Set([dir, ''])) {
      const pkg = await readPackageJson(join(project.root, from))
      if (!pkg?.dependencies?.[name] && !pkg?.devDependencies?.[name]) continue
      // One of the root's workspaces is installed with it.
      const target = targets.find((t) => t.dir === from) ?? targets.find((t) => t.dir === '')
      if (target && !(await hasProgram(join(project.root, dir), bin))) without.add(target)
      break
    }
  }
  return without
}

/** Whether each package asked for is there, by the target itself and what starts within it. */
async function packagesThere(project: ProjectInfo, target: InstallTarget, all: InstallTarget[]) {
  const within = [project.appDir ?? '', ...(await startPrograms(project)).map((p) => p.dir)]
  const others = all.map((t) => t.dir).filter((dir) => dir !== target.dir)
  const dirs = target.dir ? [target.dir] : ['', ...within.filter((dir) => !others.includes(dir))]
  for (const dir of new Set(dirs)) {
    const pkg = await readPackageJson(join(project.root, dir))
    if (pkg && !(await hasPackages(join(project.root, dir), pkg))) return false
  }
  return true
}

/** Yarn's own way to install, without a node_modules. */
const isPlugAndPlay = (project: ProjectInfo, target: InstallTarget) =>
  exists(join(project.root, target.dir, '.pnp.cjs'))

/**
 * The install folders that need an install before the app starts: one with no node_modules
 * (a fresh clone) or without the program the app starts with, or whose dependencies or lockfile
 * changed since Gui last installed them (a `git pull`, the agent adding a package). One Gui
 * never installed is taken as installed when every package is there, and its stamp recorded from
 * then on. In WSL Gui never installs, so only what's there counts.
 */
export async function installsNeeded(
  project: ProjectInfo,
  fallback: PackageManagerFallback = 'npm',
): Promise<InstallTarget[]> {
  const inWsl = wslFolder(project.root) !== null
  const [targets, recorded] = await Promise.all([
    installTargets(project, fallback),
    inWsl ? ({} as Record<string, string>) : installedStamps(project.root),
  ])
  const without = await withoutProgram(project, targets)
  const needed: InstallTarget[] = []
  for (const target of targets) {
    const saved = recorded[target.dir]
    const same = saved === target.stamp || saved === target.stamp + NO_PROGRAM
    let installed = await isPlugAndPlay(project, target)
    if (!installed && (await exists(join(project.root, target.dir, 'node_modules')))) {
      installed = !without.has(target) || saved === target.stamp + NO_PROGRAM
      if (saved === undefined) installed &&= await packagesThere(project, target, targets)
    }
    if (!installed || (saved !== undefined && !same)) needed.push(target)
    else if (saved === undefined && !inWsl) {
      await recordInstall(project.root, target.dir, target.stamp).catch(() => undefined)
    }
  }
  return needed
}

/**
 * What to install again after the app failed to start: the folders whose packages aren't all
 * there, or all of them when a package said it's installed for another system.
 */
export async function installsToRepair(
  project: ProjectInfo,
  otherSystem: boolean,
  fallback: PackageManagerFallback = 'npm',
): Promise<InstallTarget[]> {
  const targets = await installTargets(project, fallback)
  const broken: InstallTarget[] = []
  for (const target of targets) {
    if (await isPlugAndPlay(project, target)) continue
    if (otherSystem || !(await packagesThere(project, target, targets))) broken.push(target)
  }
  return broken
}

/**
 * After an install succeeds: what it installed from (lockfiles change as it runs). Nothing when
 * package.json asks for something else than `asks`, from before the install: that may not be
 * there, so the next start installs again.
 */
export async function recordInstalled(
  project: ProjectInfo,
  { dir, asks }: Pick<InstallTarget, 'dir' | 'asks'>,
  fallback: PackageManager = 'npm',
) {
  const targets = await installTargets(project, fallback)
  const target = targets.find((t) => t.dir === dir)
  if (!target || target.asks !== asks) return
  const without = (await withoutProgram(project, targets)).has(target)
  const usable = !without || (await isPlugAndPlay(project, target))
  await recordInstall(project.root, dir, usable ? target.stamp : target.stamp + NO_PROGRAM)
}

/** The dependency fields of package.json in `dir` and its workspaces, but for what Corepack adds. */
async function dependenciesAsked(dir: string, pkg: PackageJson, workspaces: string[]) {
  const pkgs = await Promise.all(workspaces.map((name) => readPackageJson(join(dir, name))))
  const fields = DEPENDENCY_FIELDS.filter((field) => field !== 'packageManager')
  return packageFields([pkg, ...pkgs], fields)
}

/**
 * A hash of what an install in `dir` reads: package.json's dependency fields (and its
 * workspaces' too), the lockfile, and package manager settings that change the result. Also
 * whether Gui's Node.js for ARM is there (Windows on ARM): packages like esbuild bring a program
 * for one processor, and don't start with a Node.js for another, so they're installed again then.
 */
export async function dependencyStamp(
  dir: string,
  pkg: PackageJson,
  workspaces: string[],
): Promise<string> {
  const hash = createHash('sha256')
  const fields = (p: PackageJson | null) =>
    JSON.stringify(DEPENDENCY_FIELDS.map((field) => [field, p?.[field as keyof PackageJson]]))
  hash.update(fields(pkg))
  const files = [...LOCKFILES.map(([name]) => name), ...INSTALL_CONFIG]
  const [workspacePkgs, fileStamps] = await Promise.all([
    Promise.all(workspaces.map((workspace) => readPackageJson(join(dir, workspace)))),
    Promise.all(files.map((name) => fileStamp(join(dir, name)))),
  ])
  for (let i = 0; i < workspaces.length; i++) {
    hash.update(`\0${workspaces[i]}\0${fields(workspacePkgs[i])}`)
  }
  for (let i = 0; i < files.length; i++) {
    hash.update(`\0${files[i]}\0${fileStamps[i]}`)
  }
  if (hasArmNode()) hash.update('\0node\0arm64')
  return hash.digest('hex')
}

/** A regular file's contents (its size and time when huge); '' when there's none. */
export async function fileStamp(path: string): Promise<string> {
  try {
    const info = await stat(path, { bigint: true })
    if (!info.isFile()) {
      fileStampCache.delete(path)
      return ''
    }
    if (info.size > BigInt(MAX_HASHED_FILE)) {
      fileStampCache.delete(path)
      return `${info.size}:${info.mtimeMs}`
    }
    const nowNs = BigInt(Date.now()) * 1_000_000n
    const settled =
      nowNs - info.mtimeNs >= FILE_STAMP_RACY_NS && nowNs - info.ctimeNs >= FILE_STAMP_RACY_NS
    const cached = fileStampCache.get(path)
    if (
      settled &&
      cached &&
      cached.size === info.size &&
      cached.mtimeNs === info.mtimeNs &&
      cached.ctimeNs === info.ctimeNs &&
      cached.ino === info.ino
    ) {
      fileStampCache.delete(path)
      fileStampCache.set(path, cached)
      return cached.stamp
    }
    const stamp = createHash('sha256')
      .update(await readFile(path))
      .digest('hex')
    fileStampCache.delete(path)
    if (settled) {
      fileStampCache.set(path, {
        size: info.size,
        mtimeNs: info.mtimeNs,
        ctimeNs: info.ctimeNs,
        ino: info.ino,
        stamp,
      })
      if (fileStampCache.size > FILE_STAMP_CACHE_MAX) {
        const oldest = fileStampCache.keys().next().value
        if (oldest !== undefined) fileStampCache.delete(oldest)
      }
    }
    return stamp
  } catch {
    fileStampCache.delete(path)
    return ''
  }
}

async function firstFile(dir: string, names: string[]) {
  for (const name of names) if (await exists(join(dir, name))) return name
  return null
}

/**
 * An env example with no local env file next to it, in the app's folder or else the
 * root. Paths are relative to the root.
 */
export async function detectEnv(root: string, appDir: string | null): Promise<ProjectSetup['env']> {
  for (const dir of appDir ? [appDir, ''] : ['']) {
    const example = await firstFile(join(root, dir), ENV_EXAMPLES)
    if (!example) continue
    if (await firstFile(join(root, dir), ENV_LOCALS)) return null
    return {
      example: posix.join(dir, example),
      target: posix.join(dir, ENV_TARGET),
      created: false,
    }
  }
  return null
}

/**
 * An env file's path, once its folder is known to really be in the project: a symlinked
 * folder on the way (`apps -> ..`) would read, write or open a file outside it.
 */
async function envPath(root: string, file: string) {
  const path = join(root, file)
  if ((await realRelative(root, dirname(path))) === null) {
    throw new Error(`${file} is outside the project`)
  }
  return path
}

/** Copies the example into place, readable only by the user since it will hold secrets. */
export async function createEnvFile(root: string, env: { example: string; target: string }) {
  const [example, target] = await Promise.all([
    envPath(root, env.example),
    envPath(root, env.target),
  ])
  // A symlinked example could copy any file the user can read into the project.
  if (!(await lstat(example)).isFile()) throw new Error(`${env.example} is not a regular file`)
  try {
    // `wx` never overwrites, not even through a symlink planted at the target.
    await writeFile(target, await readFile(example), { mode: 0o600, flag: 'wx' })
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error
    // Created meanwhile (by the user or another window): open what's there, if it's a file.
    await envFile(root, env.target)
  }
}

/**
 * The env file to open, refusing anything but a regular file in the project: a symlink
 * planted there could point Gui at any file or app on the Mac.
 */
export async function envFile(root: string, target: string) {
  const path = await envPath(root, target)
  if (!(await lstat(path)).isFile()) throw new Error(`${target} is not a regular file`)
  return path
}

/** Why the package manager can't run (it isn't on the user's PATH), or null when it can. */
export async function missingPackageManager(pm: PackageManager, env: NodeJS.ProcessEnv) {
  return (await findExecutable(pm, env.PATH)) ? null : MISSING_TOOL[pm]
}
