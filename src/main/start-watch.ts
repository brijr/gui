import { createHash } from 'node:crypto'
import { type FSWatcher, watch } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { ProjectInfo } from '../shared/types'
import {
  appRoot,
  dependencyNames,
  hasPackageJson,
  LOCKFILES,
  type PackageJson,
  packageFields,
  readPackageJson,
} from './project'
import { ENV_EXAMPLES, fileStamp } from './setup'

/** Changes come in bursts (an install, a save that writes twice): one restart after them. */
const DEBOUNCE_MS = 1000

/** At most this many automatic restarts in RESTART_WINDOW_MS, so a loop can't run on. */
const MAX_RESTARTS = 3
const RESTART_WINDOW_MS = 60_000

/** Config files a dev server reads once, at its start. */
const CONFIG =
  /^(?:vite|next|astro|nuxt|svelte|remix|react-router|webpack|vue|craco|gatsby-config|gatsby-node|rsbuild|rspack|metro)\.config\.[cm]?[jt]s$|^angular\.json$/
/**
 * Dev servers that restart themselves when their config or env files change (Vite and what
 * runs on it, Next.js): Gui restarting them too would only do it twice.
 */
const SELF_RELOADING = new Set([
  'next',
  'vite',
  'astro',
  'nuxt',
  '@sveltejs/kit',
  '@remix-run/dev',
  '@react-router/dev',
  'vitepress',
  '@solidjs/start',
  '@tanstack/react-start',
])
/** The package.json fields that change how the app starts or what it can import. */
const START_FIELDS = [
  'scripts',
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'workspaces',
] as const
/** The folders whose files decide how the app starts: the project root and the app's own. */
export function startDirs(project: ProjectInfo): string[] {
  const app = appRoot(project)
  return app === project.root ? [project.root] : [project.root, app]
}

function isSelfReloading(pkg: PackageJson | null): boolean {
  const deps = [pkg?.dependencies, pkg?.devDependencies].flatMap(dependencyNames)
  return deps.some((name) => SELF_RELOADING.has(name))
}

/** Whether the app's dev server picks up its own config and env changes. */
export async function reloadsItself(project: ProjectInfo): Promise<boolean> {
  return isSelfReloading(await readPackageJson(appRoot(project)))
}

/** Whether a change to the file `name` can need the app restarted. */
export function isStartFile(name: string, selfReloading: boolean): boolean {
  if (name === 'package.json' || LOCKFILES.some(([file]) => file === name)) return true
  if (selfReloading) return false
  const env = name === '.env' || (name.startsWith('.env.') && !ENV_EXAMPLES.includes(name))
  return env || CONFIG.test(name)
}

/**
 * What package.json says about how the app starts, in each folder it starts from. Not its
 * packageManager: Corepack writes that itself, during an install.
 */
export async function startPackages(project: ProjectInfo): Promise<string> {
  return packageFields(await Promise.all(startDirs(project).map(readPackageJson)), START_FIELDS)
}

/**
 * What the app starts from. `signature` is one hash of package.json's scripts and dependencies,
 * the lockfiles, and (for a dev server that doesn't reload them itself) env and config files:
 * a change event whose files still hash the same (a save with no change, an install that rewrote
 * the lockfile as it was) doesn't restart anything. `broken` is whether a package.json couldn't be
 * read: half an edit, a merge conflict. Both come from the same read, or a file mended between two
 * would look changed but whole.
 *
 * `read`: what package.json said when Gui looked at how to start the app (`startPackages`), which
 * is what the signature is of then. `late` is whether it has changed since: the app about to start
 * doesn't know. A broken one says nothing, and counts once it's mended.
 */
export async function startFiles(
  project: ProjectInfo,
  read: string | null = null,
): Promise<{ signature: string; broken: boolean; late: boolean }> {
  const dirs = startDirs(project)
  const dirData = await Promise.all(
    dirs.map(async (dir) => {
      const [pkg, names] = await Promise.all([
        readPackageJson(dir),
        readdir(dir).catch((): string[] => []),
      ])
      return { dir, pkg, names: names.sort() }
    }),
  )
  // `startDirs` always puts `appRoot(project)` last.
  const selfReloading = isSelfReloading(dirData.at(-1)?.pkg ?? null)
  const stamped = await Promise.all(
    dirData.map(async ({ dir, pkg, names }) => {
      const files = names.filter(
        (name) => name !== 'package.json' && isStartFile(name, selfReloading),
      )
      const stamps = await Promise.all(files.map((name) => fileStamp(join(dir, name))))
      return { dir, pkg, files, stamps }
    }),
  )
  const hash = createHash('sha256')
  const broken = (
    await Promise.all(dirData.map(({ dir, pkg }) => !pkg && hasPackageJson(dir)))
  ).includes(true)
  const packages = packageFields(
    dirData.map(({ pkg }) => pkg),
    START_FIELDS,
  )
  const late = read !== null && !broken && read !== packages
  hash.update(late ? read : packages)
  for (const { dir, pkg, files, stamps } of stamped) {
    hash.update(`\0${JSON.stringify(pkg?.packageManager)}`)
    for (let i = 0; i < files.length; i++) {
      hash.update(`\0${dir}/${files[i]}\0${stamps[i]}`)
    }
  }
  return { signature: hash.digest('hex'), broken, late }
}

/** What the app starts from as one hash (`startFiles`). */
export async function startSignature(project: ProjectInfo): Promise<string> {
  return (await startFiles(project)).signature
}

/**
 * Watches the folders that decide how the app starts, and calls `onChange` once a burst of
 * changes to its start files has settled. Closed with the project (ProjectResources).
 */
export class StartWatch {
  private watchers: FSWatcher[] = []
  private timer: NodeJS.Timeout | null = null
  private closed = false
  readonly key: string

  constructor(
    dirs: string[],
    selfReloading: boolean,
    private onChange: () => void,
  ) {
    this.key = StartWatch.keyOf(dirs, selfReloading)
    for (const dir of dirs) {
      try {
        const watcher = watch(dir, (_event, name) => {
          if (name && !isStartFile(String(name), selfReloading)) return
          this.schedule()
        })
        // A folder that goes away (or can't be watched) just stops being watched.
        watcher.on('error', () => watcher.close())
        this.watchers.push(watcher)
      } catch (error) {
        console.error('[gui] could not watch the project for start changes', error)
      }
    }
  }

  /** What a watch covers: the same folders, watched for the same files. */
  static keyOf(dirs: string[], selfReloading: boolean) {
    return `${dirs.join('\0')}\0${selfReloading}`
  }

  /** Runs `onChange` after `delay`, starting over on each change meanwhile. */
  schedule(delay = DEBOUNCE_MS) {
    if (this.closed) return
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = null
      if (!this.closed) this.onChange()
    }, delay)
  }

  close() {
    this.closed = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    for (const watcher of this.watchers) watcher.close()
    this.watchers = []
  }
}

interface RestartStep {
  /** Leaving it means the user restarts the app when they want to */
  do: 'restart' | 'wait' | 'leave'
  /** How long to wait before looking again */
  ms: number
  /** The same as the last time, so the user has been told */
  again: boolean
}

/**
 * How often Gui may restart the app by itself. Changes past the limit wait for one more
 * restart, which starts from the last of them. An app whose own start rewrites these files
 * looks just like a user who goes on changing them, so what changes after that restart is
 * left to the user, until nothing was restarted for a whole window.
 */
export class RestartLimit {
  private restarts: number[] = []
  /** Set once the limit was reached: a change waits, or the restart for it has been */
  private late: 'waiting' | 'done' | null = null
  private last: RestartStep['do'] | null = null

  /** What to do about a change that came, or that waited, now. */
  next(): RestartStep {
    const now = Date.now()
    this.restarts = this.restarts.filter((at) => now - at < RESTART_WINDOW_MS)
    if (!this.restarts.length) this.late = null
    let step: RestartStep['do'] = 'restart'
    let ms = 0
    if (this.late === 'done') {
      step = 'leave'
    } else if (this.restarts.length >= MAX_RESTARTS) {
      step = 'wait'
      this.late = 'waiting'
      ms = Math.min(this.restarts[0] + RESTART_WINDOW_MS - now, RESTART_WINDOW_MS)
    } else {
      if (this.late) this.late = 'done'
      this.restarts.push(now)
    }
    const again = step === this.last
    this.last = step
    return { do: step, ms, again }
  }
}
