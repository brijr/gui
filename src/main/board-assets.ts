import { createHash } from 'node:crypto'
import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { BOARD_MANIFEST, FRAMES_DIR } from '../shared/board'

/** Gui/checkpoint bookkeeping and atomic manifest temps are not page dependencies. */
export function isBoardAsset(path: string) {
  const parts = path.replaceAll('\\', '/').split('/')
  // The canvas's server never serves a hidden file (.git, .DS_Store), so no page depends on one.
  if (parts.some((part) => part.startsWith('.'))) return false
  if (path === BOARD_MANIFEST || (path.startsWith(`${BOARD_MANIFEST}.`) && path.endsWith('.tmp')))
    return false
  return !(parts.length === 2 && parts[0] === FRAMES_DIR && parts[1].endsWith('.html'))
}

export async function pageSignature(path: string) {
  const info = await stat(path).catch(() => null)
  return info?.isFile() ? `${info.size}:${info.mtimeMs}:${info.ctimeMs}` : null
}

/** What a page's file holds, hashed; null when it can't be read. */
export async function pageText(path: string) {
  const text = await readFile(path).catch(() => null)
  return text && createHash('sha256').update(text).digest('base64url')
}

/** A path's parts as any disk would match them: upper/lower case and accents' encoding aside. */
const partsOf = (path: string) => path.normalize('NFD').toUpperCase().split(/[/\\]/).filter(Boolean)

/** More files than a page of a canvas plausibly uses; one that asks for more counts as using all. */
const MAX_USED = 500
/** No disk has a longer file name. */
const MAX_NAME = 255

/**
 * The files a page may have used, by name alone: every part of each path it asked for. A name is
 * wrong only towards too much, whatever links, folders or spelling lead to the file, and also
 * finds a file that wasn't there yet.
 */
export class UsedAssets {
  private readonly names = new Set<string>()
  /** Too many, or not known: any file may have been used */
  all = false

  add(path: string) {
    if (this.all) return
    for (const part of partsOf(path)) {
      this.names.add(part)
      if (this.names.size > MAX_USED || part.length > MAX_NAME) this.all = true
    }
    if (this.all) this.names.clear()
  }

  /** The names in these, or undefined for every file. */
  static list(...used: UsedAssets[]): string[] | undefined {
    if (used.some(({ all }) => all)) return undefined
    return [...new Set(used.flatMap(({ names }) => [...names]))].sort()
  }
}

const STAT_BATCH = 64

/**
 * Paths and directory metadata also detect removed/replaced dependencies after reopening.
 * `names` gets each file's part of it, by name as `UsedAssets` has them.
 */
export async function boardAssetSignature(
  root: string,
  names?: Map<string, string>,
): Promise<string> {
  const hash = createHash('sha256')
  const visit = async (directory: string, prefix = '') => {
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => [])
    entries.sort((a, b) => a.name.localeCompare(b.name))
    const relevant = entries
      .map((entry) => ({
        entry,
        path: prefix ? `${prefix}/${entry.name}` : entry.name,
      }))
      .filter(({ path }) => isBoardAsset(path))
    // Frame folder mtime changes when a frame is added: only its shared contents matter.
    const infos: Array<Awaited<ReturnType<typeof stat>> | null> = new Array(relevant.length).fill(
      null,
    )
    for (let i = 0; i < relevant.length; i += STAT_BATCH) {
      const batch = relevant.slice(i, i + STAT_BATCH)
      const results = await Promise.all(
        batch.map(({ entry, path }) =>
          path === FRAMES_DIR ? null : stat(join(directory, entry.name)).catch(() => null),
        ),
      )
      for (let j = 0; j < results.length; j++) infos[i + j] = results[j]
    }
    for (let i = 0; i < relevant.length; i++) {
      const { entry, path } = relevant[i]
      if (path !== FRAMES_DIR) {
        const info = infos[i]
        // Which one a link leads to: two folders made at once can have the same size and times.
        const target = entry.isSymbolicLink() ? [info?.ino] : []
        const text = JSON.stringify([path, info?.size, info?.mtimeMs, info?.ctimeMs, ...target])
        hash.update(text)
        // A folder's own times say only that something in it came or went. A link to one is kept.
        if (names && !entry.isDirectory()) {
          const name = partsOf(entry.name).at(-1) ?? ''
          names.set(name, (names.get(name) ?? '') + text)
        }
      }
      if (entry.isDirectory()) await visit(join(directory, entry.name), path)
    }
  }
  await visit(root)
  return hash.digest('hex')
}
