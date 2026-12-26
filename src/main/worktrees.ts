import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { IS_WINDOWS } from '../shared/platform'
import { gitDirOf } from './branch'
import { findGit } from './executables'
import { execFile, readLimit } from './process'

/*
 * The toolbar's worktree menu: the checkouts of the open project's repository, to open one in
 * a tab of its own. Only listed, never made, removed or switched (that's the agent's and the
 * terminal's). Git runs only for a project the user trusts: it reads the repo's own config.
 */

/** One `git worktree list` entry. */
export interface WorktreeEntry {
  path: string
  /** Null when no branch is checked out */
  branch: string | null
  head: string | null
}

/** A checkout the menu offers. */
export interface Worktree extends WorktreeEntry {
  /** The folder to open: the project's own place in that checkout, or else its top */
  target: string
  /** The checkout the open project is in */
  current: boolean
}

/** A git that takes longer than this has the menu say so instead. */
const GIT_TIMEOUT_MS = 5000

/** Neither fsmonitor nor a hook of the repo's runs. */
const BASE = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null']

/** Inherited variables that would point git at some other repo. */
const STRIPPED_ENV = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
]

/**
 * `git worktree list --porcelain`, whose lines end in `end` (NUL with `-z`). The main checkout
 * comes first. A bare repository has no files to open, and a prunable worktree's folder is
 * gone: both are left out. A locked one is like any other.
 */
export function parseWorktrees(output: string, end = '\0'): WorktreeEntry[] {
  const found: WorktreeEntry[] = []
  for (const block of output.split(end + end)) {
    const fields = new Map<string, string>()
    for (const line of block.split(end)) {
      const space = line.indexOf(' ')
      if (space === -1) fields.set(line, '')
      else fields.set(line.slice(0, space), line.slice(space + 1))
    }
    const path = fields.get('worktree')
    if (!path || fields.has('bare') || fields.has('prunable')) continue
    found.push({
      path,
      branch: fields.get('branch')?.replace(/^refs\/heads\//, '') ?? null,
      head: fields.get('HEAD') ?? null,
    })
  }
  return found
}

/** `path` from `top`, or null when it isn't inside it. */
function within(top: string, path: string): string | null {
  const rel = relative(top, path)
  return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel) ? null : rel
}

/** The checkout `root` is in: the innermost, as a worktree can be kept inside another. */
export function checkoutOf(root: string, tops: readonly string[]): string | null {
  const around = tops.filter((top) => within(top, root) !== null)
  return around.sort((a, b) => b.length - a.length)[0] ?? null
}

const isFolder = (path: string) =>
  stat(path).then(
    (info) => info.isDirectory(),
    () => false,
  )

const exists = (path: string) =>
  lstat(path).then(
    () => true,
    () => false,
  )

/** The project's place (`root`, in the checkout `from`) in the checkout `to`, or `to` itself. */
export async function placeIn(root: string, from: string | null, to: string): Promise<string> {
  const rel = from === null ? null : within(from, root)
  const same = rel ? join(to, rel) : to
  return (await isFolder(same)) ? same : to
}

/**
 * The checkouts of the repository `root` is in, read by git now, so ones made outside Gui are
 * there too. Rejects when git can't say: not there, too slow, or refusing the repo.
 */
export async function listWorktrees(root: string, env: NodeJS.ProcessEnv): Promise<Worktree[]> {
  const listed = await runList(root, env, ['-z']).then(
    (out) => parseWorktrees(out),
    async (error: { code?: unknown }) => {
      // `-z` is git 2.36's (129: usage). Before it, lines end in a newline.
      if (error.code !== 129) throw error
      return parseWorktrees((await runList(root, env, [])).replaceAll('\r', ''), '\n')
    },
  )
  const real = await Promise.all(
    listed.map(async (entry) => {
      const path = await realpath(entry.path).catch(() => null)
      // A folder that's gone, or a submodule's git folder, which git lists as its checkout.
      return path && (await exists(join(path, '.git'))) ? { ...entry, path } : null
    }),
  )
  const found = real.filter((entry) => entry !== null)
  const place = await realpath(root)
  const here = checkoutOf(
    place,
    found.map((entry) => entry.path),
  )
  return Promise.all(
    found.map(async (entry) => ({
      ...entry,
      target: await placeIn(place, here, entry.path),
      current: entry.path === here,
    })),
  )
}

/** `base` for a git that asks nothing and works on the repo it's run in. */
export function repoEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' }
  for (const key of Object.keys(env)) {
    if (STRIPPED_ENV.includes(IS_WINDOWS ? key.toUpperCase() : key)) delete env[key]
  }
  return env
}

async function runList(cwd: string, base: NodeJS.ProcessEnv, format: string[]): Promise<string> {
  const env = repoEnv(base)
  const git = await findGit(env)
  if (!git) throw new Error('git was not found on PATH')
  return new Promise((done, fail) => {
    execFile(
      git,
      [...BASE, 'worktree', 'list', '--porcelain', ...format],
      { cwd, env, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, ...readLimit(GIT_TIMEOUT_MS) },
      (error, stdout) => (error ? fail(error) : done(stdout)),
    )
  })
}

/**
 * Whether the repository `root` is in has another checkout to go to, by its files alone, so the
 * toolbar can say so without running git each time the window is focused.
 */
export async function hasOtherWorktree(root: string): Promise<boolean> {
  const git = await gitDirOf(root)
  if (!git) return false
  const pointer = await readFile(join(git.dir, 'commondir'), 'utf8').catch(() => null)
  const common = pointer ? resolve(git.dir, pointer.trim()) : git.dir
  if (pointer && basename(common) === '.git') {
    // In a linked worktree: there's the main checkout, unless the repository is bare.
    const config = await readFile(join(common, 'config'), 'utf8').catch(() => '')
    if (!/^\s*bare\s*=\s*true\s*$/im.test(config)) return true
  }
  const own = await realpath(git.dotGit).catch(() => git.dotGit)
  for (const name of await readdir(join(common, 'worktrees')).catch(() => [])) {
    const dir = join(common, 'worktrees', name)
    const file = (await readFile(join(dir, 'gitdir'), 'utf8').catch(() => '')).trim()
    const dotGit = file && (await realpath(resolve(dir, file)).catch(() => null))
    if (dotGit && dotGit !== own) return true
  }
  return false
}

/** The longest name and folder shown in the menu, in characters: about what Linux's has room for. */
const MAX_NAME = 36
const MAX_FOLDER = 40

/** Cut in the middle: a branch and a folder are both told apart by how they start and end. */
function cutMiddle(text: string, max: number) {
  const chars = Array.from(text)
  if (chars.length <= max) return text
  const start = Math.floor((max - 1) / 3)
  return `${chars.slice(0, start).join('')}…${chars.slice(start + 1 - max).join('')}`
}

/** What the menu calls a checkout: its branch, or its commit when it's on none. */
export const worktreeName = ({ branch, head }: WorktreeEntry) =>
  cutMiddle(branch ?? head?.slice(0, 7) ?? 'No branch', MAX_NAME)

/** Its folder, from `~` when it's in the user's home. */
export function worktreeFolder(path: string, home = homedir()) {
  const rel = IS_WINDOWS ? null : within(home, path)
  return cutMiddle(rel ? join('~', rel) : path, MAX_FOLDER)
}
