import { readdir } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, sep } from 'node:path'
import { BOARD_MANIFEST } from '../shared/board'
import { canvasAt, isCanvasFolder, readManifest } from './board'
import { worktreeFolder } from './worktrees'

/**
 * The canvases that belong to a project, for its menu: every one in the project's folder, found
 * on disk each time rather than remembered, so one that came with a `git pull`, or that Gui
 * lost track of, is there; and the ones elsewhere the user opened from that menu.
 */
export interface ProjectCanvas {
  root: string
  name: string
}

/** Enough for a big monorepo's own folders; a canvas is seldom kept deep. */
const MAX_FOLDERS = 3000
const MAX_DEPTH = 8
/** More than a menu shows well. */
export const MAX_PROJECT_CANVASES = 20
/** The menu opens with what's found by then. */
const SEARCH_MS = 500
/** Folders read at once. */
const BATCH = 32

/**
 * The canvas folders inside `root`, nearest the top first. Hidden folders, node_modules and
 * links aren't looked in, nor is a canvas's own folder.
 */
export async function findCanvasFolders(root: string, now: () => number = Date.now) {
  const until = now() + SEARCH_MS
  const found: string[] = []
  let level = [root]
  let left = MAX_FOLDERS
  for (let depth = 0; level.length && depth <= MAX_DEPTH; depth++) {
    const next: string[] = []
    for (let i = 0; i < level.length; i += BATCH) {
      if (left <= 0 || found.length >= MAX_PROJECT_CANVASES || now() >= until) return found
      const batch = level.slice(i, i + Math.min(BATCH, left))
      left -= batch.length
      const read = await Promise.all(
        batch.map(async (folder) => {
          const entries = await readdir(folder, { withFileTypes: true }).catch(() => [])
          const canvas =
            folder !== root &&
            entries.some((entry) => entry.name === BOARD_MANIFEST) &&
            (await isCanvasFolder(folder))
          return { folder, canvas, entries }
        }),
      )
      for (const { folder, canvas, entries } of read) {
        if (canvas) {
          found.push(folder)
          continue
        }
        for (const entry of entries)
          if (entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules')
            next.push(join(folder, entry.name))
      }
    }
    level = next.sort()
  }
  return found
}

/** `path` is somewhere in the folder `root`. */
export function isInside(root: string, path: string) {
  const rel = relative(root, path)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

/** Where a canvas is, for the menu: from the project's folder, or its own path elsewhere. */
export const canvasFolderLabel = (project: string, canvas: string) =>
  isInside(project, canvas) ? relative(project, canvas) : worktreeFolder(canvas)

/** The project's canvases by name; `opened` are the ones kept elsewhere. */
export async function projectCanvases(
  root: string,
  opened: readonly string[],
): Promise<ProjectCanvas[]> {
  const [inside, elsewhere] = await Promise.all([
    findCanvasFolders(root),
    Promise.all(opened.map((path) => canvasAt(path).catch(() => null))),
  ])
  const roots = [...new Set([...inside, ...elsewhere.filter((path) => path !== null)])]
  const canvases = await Promise.all(
    roots
      .slice(0, MAX_PROJECT_CANVASES)
      .map(async (path) => ({ root: path, name: (await readManifest(path, basename(path))).name })),
  )
  return canvases.sort((a, b) => a.name.localeCompare(b.name) || a.root.localeCompare(b.root))
}
