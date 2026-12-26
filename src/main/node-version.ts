import { join } from 'node:path'
import semver from 'semver'
import { IS_WINDOWS } from '../shared/platform'
import type { ProjectInfo } from '../shared/types'
import { findExecutable } from './executables'
import { type CommandLaunch, loginShell } from './os'
import { execFile } from './process'
import { appRoot, dependencyRange, readPackageJson, readProjectFile } from './project'
import { loginShellPath } from './shell-env'
import { modulesFolders, packageOf, startPrograms } from './start-programs'

/** A login shell with a slow profile still answers in this long; a start would wait as long. */
const PROBE_TIMEOUT_MS = 20_000

/** Real ranges are a few words; semver takes ever longer over one a project made to be long. */
const MAX_RANGE = 256

const validRange = (range: unknown): string | null =>
  typeof range === 'string' && range.length <= MAX_RANGE && semver.validRange(range)
    ? range.trim()
    : null

/** What a project needs of Node.js, as version ranges. */
export interface NodeNeeds {
  /** What it says itself: `engines.node`, and the version its .nvmrc or .node-version picks */
  stated: string[]
  /** What the framework it starts with refuses to run without */
  framework: string[]
}

export async function nodeNeeds(project: ProjectInfo): Promise<NodeNeeds> {
  const [engines, picked, framework] = await Promise.all([
    nodeRanges(project.root, project.appDir),
    pickedVersion(project),
    frameworkRanges(project),
  ])
  return { stated: picked ? [...engines, picked] : engines, framework }
}

/**
 * The Node.js versions a project says it needs: `engines.node` in its app's package.json and,
 * in a monorepo, the root's. Missing, unreadable and invalid ranges say nothing.
 */
export async function nodeRanges(root: string, appDir: string | null): Promise<string[]> {
  const dirs = appDir ? [join(root, appDir), root] : [root]
  const ranges: string[] = []
  for (const dir of dirs) {
    const range = await engineRange(dir)
    if (range && !ranges.includes(range)) ranges.push(range)
  }
  return ranges
}

async function engineRange(dir: string) {
  const pkg = (await readPackageJson(dir)) as { engines?: { node?: unknown } | null } | null
  return validRange(pkg?.engines?.node)
}

/** The names nvm takes for the lines still in use */
const LTS_NAMES: Record<string, number> = { hydrogen: 18, iron: 20, jod: 22, krypton: 24 }
/** An app from before this one's days often breaks on a newer Node.js: it's left alone. */
const OLDEST_PICKED = 18

/**
 * The version a version manager's file picks, as the oldest that will do: "22.11.0" in .nvmrc
 * means the app is made on 22, and a newer one runs it too. "lts/*" and the like say nothing.
 */
async function pickedVersion({ root, appDir }: ProjectInfo): Promise<string | null> {
  for (const dir of appDir ? [join(root, appDir), root] : [root]) {
    for (const file of ['.nvmrc', '.node-version']) {
      const text = await readProjectFile(join(dir, file)).catch(() => null)
      const line = text?.split(/\r?\n/).find((each) => each.trim() && !each.startsWith('#'))
      if (line === undefined) continue
      const [, name = '', digits] =
        /^\s*(?:lts\/([a-z]+)|v?(\d{1,3})(?:\.[\dx.]{1,20})?)\s*(?:#.*)?$/i.exec(line) ?? []
      const major = digits ? Number(digits) : LTS_NAMES[name.toLowerCase()]
      return major && major >= OLDEST_PICKED ? `>=${major}` : null
    }
  }
  return null
}

const VITE = '^20.19.0 || >=22.12.0'
/**
 * What each major version of a framework that needs a recent Node.js takes, from its first
 * release (a later one may ask for more). For before it's installed: then its own package says.
 */
const FRAMEWORK_NODE: Record<string, Record<number, string>> = {
  next: { 14: '>=18.17.0', 15: '>=18.18.0', 16: '>=20.9.0' },
  vite: { 5: '^18.0.0 || >=20.0.0', 6: '^18.0.0 || ^20.0.0 || >=22.0.0', 7: VITE, 8: VITE },
  astro: { 4: '>=18.14.1', 5: '^18.17.1 || ^20.3.0 || >=22.0.0', 6: VITE, 7: '>=22.12.0' },
  nuxt: { 4: VITE },
  '@react-router/dev': { 7: '>=20.0.0', 8: '>=22.22.0' },
  '@remix-run/dev': { 2: '>=18.0.0' },
  '@sveltejs/kit': { 2: '>=18.13', 3: '>=22.17' },
  '@solidjs/start': { 2: '>=24' },
  '@angular/cli': {
    19: '^18.19.1 || ^20.11.1 || >=22.0.0',
    20: '^20.19.0 || ^22.12.0 || >=24.0.0',
    21: '^20.19.0 || ^22.12.0 || >=24.0.0',
    22: '^22.22.3 || ^24.15.0 || >=26.0.0',
  },
  '@docusaurus/core': { 3: '>=18.0' },
  gatsby: { 5: '>=18.0.0' },
  'webpack-dev-server': { 5: '>=18.12.0', 6: '>=22.15.0' },
  expo: { 58: '^22.13.0 || ^24.3.0 || >=26.0.0' },
}
/** These have no program of their own: `vite` starts them. */
const ON_VITE = ['@sveltejs/kit', '@solidjs/start']

/** What the frameworks among the start command's programs need: as installed, or as asked for. */
async function frameworkRanges(project: ProjectInfo): Promise<string[]> {
  const ranges = new Set<string>()
  for (const { dir, bin } of await startPrograms(project)) {
    const folder = join(project.root, dir)
    for (const name of bin === 'vite' ? ['vite', ...ON_VITE] : [packageOf(bin)]) {
      const floors = Object.hasOwn(FRAMEWORK_NODE, name) ? FRAMEWORK_NODE[name] : null
      const asked = floors && (await dependencyRange(name, [folder, project.root]))
      if (!asked) continue
      const range = (await installedNeeds(folder, name)) ?? floors[majorOf(asked) ?? 0]
      if (range) ranges.add(range)
    }
  }
  return [...ranges]
}

/** The oldest major version `range` allows: npm installs one no older. */
const majorOf = (range: string) =>
  validRange(range) ? (semver.minVersion(range)?.major ?? null) : null

async function installedNeeds(folder: string, name: string) {
  for (const modules of modulesFolders(folder)) {
    if (await readPackageJson(join(modules, name))) return engineRange(join(modules, name))
  }
  return null
}

const meets = (version: string, ranges: string[]) =>
  ranges.every((range) => semver.satisfies(version, range, { includePrerelease: true }))

/**
 * Whether a project should run on Gui's own Node.js rather than the user's: only when it
 * states what it needs, the user's (`version`, as `node --version` printed it) is known and
 * doesn't meet that, and Gui's does. Anything unknown keeps the user's.
 */
export function wantsGuiNode(ranges: string[], version: string | null, guiVersion: string) {
  if (ranges.length === 0 || version === null) return false
  return !meets(version, ranges) && meets(guiVersion, ranges)
}

/**
 * The needs that take Gui's own Node.js to meet; null to stay on the user's. A framework that
 * refuses to start on the user's older one decides, whatever the project's own range says.
 */
export function unmetNeeds(needs: NodeNeeds, version: string | null, guiVersion: string) {
  if (wantsGuiNode(needs.stated, version, guiVersion)) {
    return [...new Set([...needs.stated, ...needs.framework])]
  }
  const older = version !== null && semver.lt(version, guiVersion)
  return older && wantsGuiNode(needs.framework, version, guiVersion) ? needs.framework : null
}

/** The oldest version every range allows, to name on a card ("20.19.0"); null if none is. */
export function oldestAllowed(ranges: string[]) {
  let oldest: string | null = null
  for (const range of ranges) {
    const min = semver.minVersion(range)?.version
    if (!min) return null
    if (!oldest || semver.gt(min, oldest)) oldest = min
  }
  return oldest && meets(oldest, ranges) ? oldest : null
}

/** The version in `node --version` output, after anything a shell profile printed first. */
export function parseNodeVersion(output: string) {
  const matches = [...output.matchAll(/\bv(\d+\.\d+\.\d+(?:-[\w.]+)?)\b/g)]
  return matches.at(-1)?.[1] ?? null
}

/**
 * Whether the `node` on the PATH, asked without a login shell (tens of milliseconds, not the
 * shell profile's time), already is all a project needs that says nothing about it itself.
 */
export async function nodeIsEnough(needs: NodeNeeds, cwd: string, env: NodeJS.ProcessEnv) {
  if (needs.stated.length > 0) return false
  if (needs.framework.length === 0) return true
  const node = await findExecutable('node', env.PATH)
  const version =
    node && (await versionFrom({ file: node, args: ['--version'], env: {} }, cwd, env))
  return !!version && meets(version, needs.framework)
}

/**
 * What takes Gui's own Node.js to run `project`, and the version the user has: null when theirs
 * is good enough, can't be told, or Gui's wouldn't do either.
 */
export async function olderNode(
  project: ProjectInfo,
  env: NodeJS.ProcessEnv,
  guiVersion: string,
): Promise<{ ranges: string[]; has: string } | null> {
  const cwd = appRoot(project)
  const needs = await nodeNeeds(project)
  if (await nodeIsEnough(needs, cwd, env)) return null
  const has = await nodeVersionIn(cwd, env)
  const ranges = unmetNeeds(needs, has, guiVersion)
  return has !== null && ranges ? { ranges, has } : null
}

/**
 * The version of the `node` the project's commands would run: asked of a login shell in its
 * folder, with the PATH the dev server starts with (version managers that pick by folder
 * answer for it). Null when it can't tell (no `node`, a shell that didn't answer in time).
 */
export async function nodeVersionIn(cwd: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  let launch: CommandLaunch<string[]>
  if (IS_WINDOWS) {
    const node = await findExecutable('node', env.PATH)
    if (!node) return null
    launch = { file: node, args: ['--version'], env: {} }
  } else {
    launch = loginShell(env, 'node --version', { path: loginShellPath(env) })
  }
  return versionFrom(launch, cwd, env)
}

function versionFrom(launch: CommandLaunch<string[]>, cwd: string, env: NodeJS.ProcessEnv) {
  return new Promise<string | null>((resolve) => {
    execFile(
      launch.file,
      launch.args,
      { cwd, env: { ...env, ...launch.env }, timeout: PROBE_TIMEOUT_MS, maxBuffer: 1024 * 1024 },
      (error, stdout) => resolve(error ? null : parseNodeVersion(String(stdout))),
    )
  })
}
