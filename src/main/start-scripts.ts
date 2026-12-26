import { createHash } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { dirname, join, relative, sep } from 'node:path'
import type { ConsentLine, PackageManager, ProjectInfo } from '../shared/types'
import { exists, hasPackageJson, type PackageManagerFallback, readPackageJson } from './project'
import { fileStamp, installTargets } from './setup'
import { MAX_START_COMMAND } from './start-commands'
import { promptName, scriptLines, type TrustedScripts } from './trust'
import { inBatches, type WorkspacePackages, workspacePackages } from './workspace-packages'

const EVERYWHERE = ['preinstall', 'install', 'postinstall']
const PREPARE = ['preprepare', 'prepare', 'postprepare']
/** An install compiles a package that has one and no install script of its own. */
const GYP = 'binding.gyp'

/**
 * The scripts an install runs, as each package manager was seen to (npm 8 to 11, pnpm 8 to 12,
 * Bun 1.4, Yarn 1 and 4): in the folder it installs in, and in the workspace's other packages.
 * For Yarn, what either version runs: which one it is can't be told without running it.
 */
const INSTALL_SCRIPTS: Record<PackageManager, { root: string[]; packages: string[] }> = {
  npm: {
    root: [
      ...EVERYWHERE,
      GYP,
      'prepublish',
      ...PREPARE,
      'predependencies',
      'dependencies',
      'postdependencies',
    ],
    packages: [...EVERYWHERE, GYP, 'prepare'],
  },
  pnpm: {
    root: ['pnpm:devPreinstall', ...EVERYWHERE, GYP, ...PREPARE],
    packages: [...EVERYWHERE, GYP, ...PREPARE],
  },
  bun: { root: [...EVERYWHERE, GYP, ...PREPARE], packages: [...EVERYWHERE, 'prepare'] },
  yarn: {
    root: [...EVERYWHERE, GYP, 'prepublish', 'prepare'],
    packages: [...EVERYWHERE, GYP],
  },
}
/** The key for what Gui couldn't look at, in place of a script's name */
const MISSED = '…'
/** Script text past this isn't kept: only a project made to be a burden has so much. */
const MAX_SCRIPT_TEXT = 1024 * 1024

/** What starting the project runs, as one string: the command, its folder, and its script. */
export const startKey = (project: ProjectInfo) =>
  [project.devCommand ?? '', project.appDir ?? '', project.devScript ?? ''].join('\n')

/** The folder a key of `CurrentScripts.installs` is about, '' for the root, and the script's name. */
function keyParts(key: string): [folder: string, name: string] {
  const at = key.lastIndexOf(': ')
  return at < 0 ? ['', key] : [key.slice(0, at), key.slice(at + 2)]
}

/**
 * The scripts an install of the project runs, by "name" for the root's and "folder: name" for a
 * package's. Installing in a workspace runs every package's, not only the app's. `folders`: only
 * what an install in one of these runs.
 */
async function installScriptsOf(
  project: ProjectInfo,
  fallback: PackageManagerFallback,
  folders?: string[],
): Promise<Record<string, string>> {
  const { root } = project
  const found: Record<string, string> = {}
  const missed = new Set<string>()
  const targets = (await installTargets(project, fallback))
    .filter(({ dir }) => folders?.includes(dir) ?? true)
    .map(({ dir, packageManager }) => ({ dir, packageManager }))
  // pnpm 10 installs all of the workspace above a folder, in it or not (12 doesn't).
  const above = targets.some((target) => target.dir && target.packageManager === 'pnpm')
  if (above && !targets.some((target) => !target.dir)) {
    if (await exists(join(root, 'pnpm-workspace.yaml')))
      targets.push({ dir: '', packageManager: 'pnpm' })
  }
  const listed = await Promise.all(targets.map(({ dir }) => realFolder(join(root, dir))))
  let size = 0
  for (const [i, { dir, packageManager }] of targets.entries()) {
    const workspace = await workspacePackages(root, dir, packageManager)
    const { scripts, unread } = await workspaceScripts(root, dir, packageManager, workspace)
    const above = await unlistedAbove(listed[i] ?? '', packageManager, listed)
    for (const each of [...workspace.missed, ...unread, ...above]) missed.add(each)
    for (const [key, body] of scripts) {
      size += body.length
      if (size > MAX_SCRIPT_TEXT) missed.add('scripts')
      else found[key] = body
    }
  }
  if (missed.size > 0) {
    found[MISSED] = createHash('sha256')
      .update([...missed].sort().join('\n'))
      .digest('hex')
  }
  return found
}

/**
 * The scripts an install in `dir` runs there and in the packages of its workspace, by key, and
 * those Gui can't read.
 */
async function workspaceScripts(
  root: string,
  dir: string,
  packageManager: PackageManager,
  { dirs }: WorkspacePackages,
) {
  const names = INSTALL_SCRIPTS[packageManager]
  const packages = await inBatches([dir, ...dirs], async (each) => {
    const own = each === dir ? names.root : names.packages
    return { each, found: await scriptsIn(join(root, each), own, packageManager) }
  })
  const scripts: [key: string, body: string][] = []
  const unread: string[] = []
  for (const { each, found } of packages) {
    if (typeof found === 'string') unread.push(`${each} ${found}`)
    else for (const [name, body] of found) scripts.push([each ? `${each}: ${name}` : name, body])
  }
  return { scripts, unread }
}

/**
 * What an install in `dir` runs that isn't in any of the `listed` folders: package managers look
 * for a workspace that it's part of in every folder above, also outside the project, and install
 * that. The card says there's more; what this gives changes when those scripts do.
 */
async function unlistedAbove(dir: string, packageManager: PackageManager, listed: string[]) {
  const pnpm = packageManager === 'pnpm'
  // pnpm goes by the nearest of these, whether it lists the folder or not.
  const isPnpmWorkspace = (at: string) => exists(join(at, 'pnpm-workspace.yaml'))
  const unlisted: string[] = []
  if (pnpm && (await isPnpmWorkspace(dir))) return unlisted
  for (let below = dir, at = dirname(dir); at !== below; below = at, at = dirname(at)) {
    if (pnpm ? !(await isPnpmWorkspace(at)) : !(await hasPackageJson(at))) continue
    if (!pnpm && !(await readPackageJson(at))) {
      unlisted.push(await fileStamp(join(at, 'package.json')))
      continue
    }
    const path = relative(at, dir).split(sep).join('/')
    const workspace = await workspacePackages(at, '', packageManager)
    if (!pnpm && workspace.missed.length === 0 && !workspace.dirs.includes(path)) continue
    if (listed.includes(at)) break
    const { scripts, unread } = await workspaceScripts(at, '', packageManager, workspace)
    const others = scripts.filter(([key]) => keyParts(key)[0] !== path)
    const all = [...workspace.missed, ...unread, ...others.flat()]
    if (all.length > 0) unlisted.push(JSON.stringify(all))
    break
  }
  return unlisted
}

const realFolder = (path: string) => realpath(path).catch(() => path)

/** The scripts of `names` in a folder's package.json; a stamp of one Gui can't read. */
async function scriptsIn(dir: string, names: string[], packageManager: PackageManager) {
  const pkg = await readPackageJson(dir)
  if (!pkg) {
    const files = ['package.json', ...(packageManager === 'pnpm' ? PNPM_MANIFESTS : [])]
    const stamps = await Promise.all(files.map((file) => fileStamp(join(dir, file))))
    return stamps.find(Boolean) ?? []
  }
  const scripts = names.flatMap((name): [name: string, body: string][] => {
    const body = pkg.scripts?.[name]
    return typeof body === 'string' && body.trim() ? [[name, body]] : []
  })
  const compiles = !scripts.some(([name]) => name === 'install' || name === 'preinstall')
  if (compiles && names.includes(GYP) && (await exists(join(dir, GYP))))
    scripts.push([GYP, 'node-gyp rebuild'])
  return scripts
}

/** What pnpm reads where there's no package.json */
const PNPM_MANIFESTS = ['package.json5', 'package.yaml']

/**
 * The scripts a package manager runs before and after the one that starts an app ("predev",
 * "postdev"), by name. `command` is one Gui found: `npm run dev`, or `bunx turbo run dev …`, which
 * has the package manager run it. (Yarn 2 and later runs neither.)
 */
async function hooksOf(root: string, appDir: string, command: string) {
  const name = / run (\S+)/.exec(command)?.[1]
  const hooks: Record<string, string> = {}
  if (!name) return hooks
  const scripts = (await readPackageJson(join(root, appDir)))?.scripts
  for (const hook of [`pre${name}`, `post${name}`]) {
    const body = scripts?.[hook]
    if (typeof body === 'string' && body.trim()) hooks[hook] = body
  }
  return hooks
}

/** What starting the project runs now, as the trust record compares it. */
export interface CurrentScripts {
  /** The app's folder ('.' for the root), its key in `TrustedScripts.starts` */
  app: string
  start: string
  /** The scripts that run before and after it, by name */
  hooks: Record<string, string>
  /** Null when Gui didn't look: nothing installs, and what's kept says all it needs to */
  installs: Record<string, string> | null
}

export async function scriptsOf(
  project: ProjectInfo,
  installing: boolean,
  fallback: PackageManagerFallback = 'npm',
): Promise<CurrentScripts> {
  const { root, appDir, custom, devCommand } = project
  return {
    app: appDir ?? '.',
    start: startKey(project),
    hooks: custom ? {} : await hooksOf(root, appDir ?? '', devCommand ?? ''),
    installs: installing ? await installScriptsOf(project, fallback) : null,
  }
}

/** The install scripts Gui looked at before alpha.56, in the root and the app's folder only */
const EARLIER_SCRIPTS = [...EVERYWHERE, 'prepare']

/**
 * A record from before alpha.56, brought up to date. That Gui ran the scripts it didn't look at
 * (around the app's own, in a workspace's other packages) without a word, so the record can't say
 * whether they were there: they're taken as agreed to as they are now, once, rather than have
 * everyone asked about scripts that have run all along. From then on a change to one asks. What it
 * did look at, and the user hasn't agreed to, still does. So does an install in a folder that only
 * the start command goes into (`cd client && npm run dev`): it never did those. `saved` is null for
 * a project trusted before Gui kept anything: what it runs now is taken as agreed to.
 */
export async function broughtUpToDate(
  project: ProjectInfo,
  now: CurrentScripts,
  saved: TrustedScripts | null,
  fallback: PackageManagerFallback = 'npm',
): Promise<TrustedScripts> {
  const ran = () => installScriptsOf(project, fallback, ['', project.appDir ?? ''])
  if (!saved) return { ...agreedScripts(now, false, null), installs: await ran() }
  const hooks: Record<string, string> = {}
  for (const [app, start] of Object.entries(saved.starts)) {
    const [command = '', appDir = ''] = start.split('\n')
    hooks[app] = JSON.stringify(await hooksOf(project.root, appDir, command))
  }
  // Null: Gui never installed here, so it didn't run them either.
  if (!saved.installs) return { ...saved, hooks }
  const unseen = Object.entries(await ran()).filter(([key]) => {
    const [folder, name] = keyParts(key)
    const looked = folder === '' || folder === project.appDir
    return !looked || !EARLIER_SCRIPTS.includes(name)
  })
  return { ...saved, hooks, installs: { ...Object.fromEntries(unseen), ...saved.installs } }
}

/**
 * Whether the user explicitly picked `appDir` on `root` itself (never inherited from a main
 * worktree): only a pick made on this checkout counts as consent to run a never-started app.
 */
export function isOwnAppPick(
  apps: Record<string, string>,
  root: string,
  appDir: string | null,
): boolean {
  return !!appDir && apps[root] === appDir
}

/**
 * Whether starting now runs something the user hasn't agreed to: the app's script, or one that
 * runs before or after it, changed since they did, or (for an app never started before) Gui
 * chose it rather than the user. A start command set in Gui was the user's, or approved by them.
 */
export function startChanged(
  project: ProjectInfo,
  now: CurrentScripts,
  saved: TrustedScripts,
  picked: boolean,
): boolean {
  if (project.custom) return false
  const agreed = saved.starts[now.app]
  if (agreed === undefined) return !picked
  return agreed !== now.start || saved.hooks?.[now.app] !== JSON.stringify(now.hooks)
}

/** The record to keep once the user has agreed: install scripts only once they've seen them. */
export function agreedScripts(
  now: CurrentScripts,
  installing: boolean,
  saved: TrustedScripts | null,
): TrustedScripts {
  return {
    starts: { ...saved?.starts, [now.app]: now.start },
    hooks: { ...saved?.hooks, [now.app]: JSON.stringify(now.hooks) },
    installs: installing ? now.installs : (saved?.installs ?? null),
  }
}

/** The install scripts in `now` that the user hasn't agreed to: new, or changed since. */
export function changedInstalls(
  saved: TrustedScripts['installs'],
  now: CurrentScripts['installs'],
): string[] {
  return Object.keys(now ?? {}).filter((key) => saved?.[key] !== now?.[key])
}

/** The package.json a script is in, as the trust prompt names it. */
const packageFile = (dir: string | null) =>
  dir ? `${promptName(dir)}/package.json` : 'package.json'

/**
 * What starting the project runs, for the trust prompt: cut short past the limit, with the
 * package.json that has all of it named, and under its name when others run before or after it.
 * A start command set in Gui is in no file to read, so it is shown whole, as it was when it was set.
 */
export function startLines(project: ProjectInfo, { hooks }: CurrentScripts): ConsentLine[] {
  const text = project.devScript ?? project.devCommand ?? ''
  if (project.custom) return scriptLines(text, { max: MAX_START_COMMAND })
  const file = packageFile(project.appDir)
  const around = Object.entries(hooks)
  if (around.length === 0) return scriptLines(text, { file })
  const before = around.filter(([name]) => name.startsWith('pre'))
  const after = around.filter(([name]) => !name.startsWith('pre'))
  const name = around[0]?.[0].replace(/^(?:pre|post)/, '') ?? ''
  return [...before, [name, text] as const, ...after].flatMap(([label, body]) =>
    scriptLines(body, { label: `${promptName(label)}: `, file }),
  )
}

/** Scripts of other packages than the app and the root that the trust prompt shows */
const MAX_SHOWN = 5

/**
 * The install scripts under `keys`, for the trust prompt: "postinstall: patch-package". The
 * root's and the app's come first, each of them. The rest of a workspace may be many packages:
 * those with the same script share a line, and past a few lines it says how many aren't shown.
 */
export function installLines(
  project: ProjectInfo,
  installs: CurrentScripts['installs'],
  keys: string[],
): ConsentLine[] {
  const own: ConsentLine[] = []
  const others = new Map<string, { name: string; body: string; folders: string[] }>()
  for (const key of keys.filter((each) => each !== MISSED)) {
    const [folder, name] = keyParts(key)
    const body = installs?.[key] ?? ''
    if (folder === '' || folder === project.appDir) {
      own.push(...scriptLines(body, { label: `${promptName(key)}: `, file: packageFile(folder) }))
      continue
    }
    const same = others.get(`${name}\n${body}`)
    if (same) same.folders.push(folder)
    else others.set(`${name}\n${body}`, { name, body, folders: [folder] })
  }
  const groups = [...others.values()]
  const shown = groups.length > MAX_SHOWN + 1 ? groups.slice(0, MAX_SHOWN) : groups
  const left = groups.slice(shown.length).reduce((sum, { folders }) => sum + folders.length, 0)
  const lines = shown.flatMap(({ name, body, folders: [first = '', ...more] }) => {
    const where =
      more.length > 0 ? `${promptName(first)} and ${more.length} more` : promptName(first)
    return scriptLines(body, { label: `${where}: ${name}: `, file: packageFile(first) })
  })
  if (left > 0) {
    lines.push({
      text: `${left.toLocaleString('en-US')} more install scripts are not shown. Read them in the other packages’ package.json files before you start it.`,
    })
  }
  if (keys.includes(MISSED)) {
    lines.push({
      text: 'Gui couldn’t look through all of its packages, so more install scripts may run.',
    })
  }
  return [...own, ...lines]
}
