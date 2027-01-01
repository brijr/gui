import { lstat, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { StorageKind, StorageUsage } from '../shared/types'

/**
 * How many files of a kind Gui asks the disk about together. Asked about all together, they held
 * up every window: 0.4 s at 20,000 files on Windows, which undo history alone can come to.
 */
const AT_ONCE = 16

const DISK = { lstat, readdir: (path: string) => readdir(path, { withFileTypes: true }) }

/**
 * Bytes in the files of `folders`, asked about a few together. What's gone by then or can't be
 * read counts as nothing. Ends early, with what it has, once `signal` says so.
 */
function sizeOf(folders: string[], signal: AbortSignal, disk: typeof DISK): Promise<number> {
  const waiting = folders.map((path) => ({ path, folder: true }))
  let total = 0
  const look = async ({ path, folder }: { path: string; folder: boolean }) => {
    try {
      if (folder) {
        for (const entry of await disk.readdir(path))
          waiting.push({ path: join(path, entry.name), folder: entry.isDirectory() })
        return
      }
      // Not `total += await …`, which adds to what the total was before the others.
      const { size } = await disk.lstat(path)
      total += size
    } catch {
      // Gone since it was listed, or not readable.
    }
  }
  return new Promise((resolve) => {
    let looking = 0
    const next = () => {
      while (looking < AT_ONCE && !signal.aborted) {
        const item = waiting.pop()
        if (!item) break
        looking++
        void look(item).then(() => {
          looking--
          next()
        })
      }
      if (looking === 0) resolve(total)
    }
    next()
  })
}

/** What Settings → Storage shows: each kind's size as soon as it's known, the last one till then. */
export class StorageSizes {
  readonly sizes: StorageUsage = {
    chats: null,
    checkpoints: null,
    previewData: null,
    speechModel: null,
  }
  private walks = new Map<StorageKind, { ending: AbortController; done: Promise<void> }>()

  constructor(
    private folders: Record<StorageKind, () => string[]>,
    /** A size changed */
    private changed: () => Promise<void>,
    private disk = DISK,
  ) {}

  /** Measures a kind, or waits for the measuring under way. */
  measure(kind: StorageKind): Promise<void> {
    const underWay = this.walks.get(kind)
    if (underWay) return underWay.done
    const ending = new AbortController()
    const done = sizeOf(this.folders[kind](), ending.signal, this.disk).then((size) => {
      if (ending.signal.aborted) return
      this.walks.delete(kind)
      this.sizes[kind] = size
      return this.changed()
    })
    this.walks.set(kind, { ending, done })
    return done
  }

  /** Some of a kind was cleared: neither its size nor one being measured is right any more. */
  forget(kind: StorageKind) {
    this.end(kind)
    this.sizes[kind] = null
  }

  /** Nobody looks any more: what's being measured stops. */
  stop() {
    for (const kind of [...this.walks.keys()]) this.end(kind)
  }

  private end(kind: StorageKind) {
    this.walks.get(kind)?.ending.abort()
    this.walks.delete(kind)
  }
}
