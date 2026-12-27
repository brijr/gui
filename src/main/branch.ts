import { lstat, readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

/** A checkout's own git folder, and the `.git` it was found by. */
export interface GitDir {
  /** The checkout's `.git`: a folder, or in a linked worktree or a submodule a file */
  dotGit: string
  dir: string
}

/** The git folder of the checkout `root` is in; null outside a repository. Reads files only. */
export async function gitDirOf(root: string): Promise<GitDir | null> {
  for (let top = resolve(root); ; top = dirname(top)) {
    const dotGit = join(top, '.git')
    const info = await lstat(dotGit).catch(() => null)
    if (info) {
      if (!info.isFile()) return { dotGit, dir: dotGit }
      // `.git` is a file in a linked worktree or a submodule: it points at the real one.
      const pointer = /^gitdir: (.+)$/m.exec(await readFile(dotGit, 'utf8').catch(() => ''))
      return pointer?.[1] ? { dotGit, dir: resolve(top, pointer[1].trim()) } : null
    }
    if (dirname(top) === top) return null
  }
}

/**
 * The branch the toolbar shows, read from Git's HEAD file; null outside a repository.
 * Reads files only, never runs Git: Git can run the project's own code (hooks, fsmonitor),
 * and this is read as a project opens, before anything is trusted.
 */
export async function branchStatus(root: string): Promise<{ branch: string | null } | null> {
  const git = await gitDirOf(root)
  if (!git) return null
  const head = (await readFile(join(git.dir, 'HEAD'), 'utf8').catch(() => null))?.trim()
  if (!head) return null
  return { branch: /^ref: refs\/heads\/(.+)$/.exec(head)?.[1] ?? null }
}

/** How soon after a terminal printed the branch is read, and how often at most */
const LOOK_MS = 400

/**
 * Follows a branch switched in one of the project's terminals: the function it gives is called
 * whenever one prints, which git does or the shell's next prompt. `changed` is told when HEAD
 * names another branch than the one shown (undefined for no repository). Until then nothing but
 * that file is read, one look at a time, so on a disk that doesn't answer only one waits.
 */
export function followBranch(
  root: string,
  { shown, changed }: { shown: () => string | null | undefined; changed: () => void },
  ms = LOOK_MS,
): () => void {
  let state: 'idle' | 'waiting' | 'looking' = 'idle'
  let again = false
  const printed = () => {
    if (state === 'looking') again = true
    if (state !== 'idle') return
    state = 'waiting'
    setTimeout(async () => {
      state = 'looking'
      again = false
      const head = await branchStatus(root).catch(() => null)
      state = 'idle'
      // No HEAD may only be git replacing it.
      if (head && head.branch !== shown()) changed()
      if (again) printed()
    }, ms).unref()
  }
  return printed
}
