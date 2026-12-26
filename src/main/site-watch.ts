import { type FSWatcher, lstatSync, readdirSync, type Stats, watch } from 'node:fs'
import { join } from 'node:path'

/** A change with a name (a save) is reported once nothing more has come for this long. */
const DEBOUNCE_MS = 200
/** Changes the system lost track of come in the middle of a flood: wait until it's over… */
const LOST_QUIET_MS = 2000
/** …but not for ever: one of them may be the user's own edit. */
const LOST_MAX_MS = 5000

/** Hidden files and installed packages: they change in floods, and no edit is among them. */
export function isIgnoredWatchPath(name: string): boolean {
  const parts = name.split(/[/\\]/).filter(Boolean)
  return parts.some((part) => part.startsWith('.') || part === 'node_modules')
}

interface Folder {
  watcher: FSWatcher
  /** The folders and links in it that are watched too, by name */
  inside: Map<string, Folder>
}

/**
 * Watches a folder and everything below it, and calls `onChange` once a burst of changes to
 * its visible files has settled.
 */
export class SiteWatch {
  private closed = false
  private timer: NodeJS.Timeout | null = null
  /** Whether a change with a name is among those waiting for `timer` */
  private named = false
  /** When the first of the changes waiting for `timer` came */
  private since = 0
  private top: Folder | null = null

  constructor(
    private readonly root: string,
    private readonly onChange: () => void,
    private readonly debounceMs = DEBOUNCE_MS,
    private readonly lostQuietMs = LOST_QUIET_MS,
    private readonly lostMaxMs = LOST_MAX_MS,
  ) {
    // Linux can only watch single folders. Node's own way around that freezes the app while a
    // big folder is deleted, loses one that is deleted and made again at once, and throws where
    // nothing can catch it when the system allows no more watches.
    if (process.platform === 'linux') this.top = this.watchFolder('')
    else this.top = this.watchTree()
  }

  private watchTree(): Folder | null {
    const heard = (_event: string, name: string | null) => this.changed(name)
    let watcher: FSWatcher
    try {
      watcher = watch(this.root, { recursive: true }, heard)
    } catch {
      try {
        watcher = watch(this.root, heard)
      } catch {
        return null
      }
    }
    watcher.on('error', () => watcher.close())
    return { watcher, inside: new Map() }
  }

  /** Watches the folder at `path` (from the root) and the visible ones in it; null if it can't be. */
  private watchFolder(path: string): Folder | null {
    const folder = this.watchOne(path, (event, name) => {
      // A folder that came, went or was replaced: what was watched there is no longer it.
      if (event === 'rename' && name) this.follow(folder, path, name)
      this.changed(name && join(path, name))
    })
    if (!folder) return null
    try {
      for (const entry of readdirSync(join(this.root, path), { withFileTypes: true })) {
        if (entry.isDirectory() || entry.isSymbolicLink()) this.follow(folder, path, entry.name)
      }
    } catch {
      // Gone again, or not ours to read.
    }
    return folder
  }

  private watchOne(
    path: string,
    heard: (event: string, name: string | null) => void,
  ): Folder | null {
    try {
      const watcher = watch(join(this.root, path), heard)
      watcher.on('error', () => watcher.close())
      return { watcher, inside: new Map() }
    } catch {
      // It's gone, or the system allows no more watches: the others still count.
      return null
    }
  }

  /** Watches what is now called `name` in `folder`, if that is a folder or a link. */
  private follow(folder: Folder | null, path: string, name: string) {
    if (this.closed || !folder || isIgnoredWatchPath(name)) return
    const before = folder.inside.get(name)
    if (before) {
      folder.inside.delete(name)
      this.unwatch(before)
    }
    const at = join(path, name)
    let info: Stats
    try {
      info = lstatSync(join(this.root, at))
    } catch {
      return
    }
    const now = info.isDirectory()
      ? this.watchFolder(at)
      : info.isSymbolicLink()
        ? this.watchOne(at, () => this.changed(at))
        : null
    if (now) folder.inside.set(name, now)
  }

  private unwatch(folder: Folder) {
    folder.watcher.close()
    for (const each of folder.inside.values()) this.unwatch(each)
  }

  /**
   * Something changed at `name`. Null is a change the system only knows happened: Windows says
   * that when it lost count, mostly while packages are installed.
   */
  changed(name: string | null) {
    if (this.closed || (name && isIgnoredWatchPath(name))) return
    const now = Date.now()
    if (this.timer) clearTimeout(this.timer)
    else this.since = now
    if (name) this.named = true
    const wait = this.named
      ? this.debounceMs
      : Math.max(0, Math.min(this.lostQuietMs, this.since + this.lostMaxMs - now))
    this.timer = setTimeout(() => {
      this.timer = null
      this.named = false
      this.onChange()
    }, wait)
  }

  close() {
    this.closed = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    if (this.top) this.unwatch(this.top)
    this.top = null
  }
}
