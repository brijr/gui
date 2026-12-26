import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'

/** `.git`, `commondir`, and `gitdir` files are one path line; reject anything unusually large. */
const MAX_POINTER_BYTES = 8 * 1024

function parseGitDirPointer(content: string): string | null {
  const match = /^gitdir:\s*(.+)$/m.exec(content)
  return match?.[1]?.trim() || null
}

function readSmallRegularFile(path: string): string | null {
  try {
    const info = lstatSync(path)
    if (!info.isFile() || info.size > MAX_POINTER_BYTES) return null
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}

/**
 * When `dir` is inside a linked git worktree, returns the canonical path of the corresponding
 * folder in the repository's main worktree; returns null for a main checkout, a bare repo, a
 * submodule, a non-git folder, or any forged/broken `.git` pointer.
 *
 * Reads files only (never spawns `git`, so it is safe before a folder is trusted) and checks
 * the bidirectional link: `<wt>/.git` → `<main>/.git/worktrees/<name>` AND
 * `<main>/.git/worktrees/<name>/gitdir` → `<wt>/.git`.
 */
export function mainWorktreeRoot(dir: string): string | null {
  let realDir: string
  try {
    realDir = realpathSync(dir)
  } catch {
    return null
  }

  let wtTop: string | null = null
  let dotGit: string | null = null
  for (let current = realDir; ; current = dirname(current)) {
    const candidate = join(current, '.git')
    try {
      const info = lstatSync(candidate)
      // Main checkout (`.git` directory) or a symlinked `.git` is not a linked worktree.
      if (!info.isFile()) return null
      wtTop = current
      dotGit = candidate
      break
    } catch {
      if (dirname(current) === current) return null
    }
  }

  const rawPointer = readSmallRegularFile(dotGit)
  const pointer = rawPointer ? parseGitDirPointer(rawPointer) : null
  if (!pointer) return null

  let realGitDir: string
  try {
    realGitDir = realpathSync(resolve(wtTop, pointer))
  } catch {
    return null
  }

  const rawCommon = readSmallRegularFile(join(realGitDir, 'commondir'))
  const commonRel = rawCommon?.trim()
  if (!commonRel) return null

  let realCommonGitDir: string
  let worktreesDir: string
  try {
    realCommonGitDir = realpathSync(resolve(realGitDir, commonRel))
    if (basename(realCommonGitDir) !== '.git') return null
    worktreesDir = realpathSync(join(realCommonGitDir, 'worktrees'))
  } catch {
    return null
  }
  // Must actually be an entry under `<commonGitDir>/worktrees/`.
  if (dirname(realGitDir) !== worktreesDir) return null

  // Bidirectional check: the main repo's worktree metadata must point back to `<wtTop>/.git`.
  const rawBack = readSmallRegularFile(join(realGitDir, 'gitdir'))
  const backTrimmed = rawBack?.trim()
  if (!backTrimmed) return null
  const backPath = resolve(realGitDir, backTrimmed)
  if (basename(backPath) !== '.git') return null
  try {
    if (realpathSync(dirname(backPath)) !== wtTop) return null
  } catch {
    return null
  }

  const mainTop = dirname(realCommonGitDir)
  const rel = relative(wtTop, realDir)
  const candidate = rel ? join(mainTop, rel) : mainTop
  try {
    const mainRoot = realpathSync(candidate)
    if (mainRoot === realDir) return null
    return statSync(mainRoot).isDirectory() ? mainRoot : null
  } catch {
    return null
  }
}

/**
 * Looks up a per-project entry for `root`, falling back to its canonical path and (when
 * `root` is a linked git worktree with no own entry) its main worktree's entry.
 */
export function lookupProjectSetting<T>(record: Record<string, T>, root: string): T | undefined {
  if (Object.hasOwn(record, root)) return record[root]
  // Nothing saved for any project: no need to ask the disk, which Gui stands still for.
  if (Object.keys(record).length === 0) return undefined
  let real: string | null = null
  try {
    real = realpathSync(root)
  } catch {
    real = null
  }
  if (real && Object.hasOwn(record, real)) return record[real]
  const main = mainWorktreeRoot(real ?? root)
  if (main && Object.hasOwn(record, main)) return record[main]
  return undefined
}
