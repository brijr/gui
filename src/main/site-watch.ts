import { type FSWatcher, lstatSync, readdirSync, type Stats, watch } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

/** A change with a name (a save) is reported once nothing more has come for this long. */
const DEBOUNCE_MS = 200
/** Changes the system lost track of come in the middle of a flood: wait until it's over… */
const LOST_QUIET_MS = 2000
/** …but not for ever: one of them may be the user's own edit. */
const LOST_MAX_MS = 5000
/** With more changes at once than this, none of the files is looked at… */
const LOOK_AT_MOST = 100
/** …and a disk that takes longer to say how they are isn't waited for. */
const LOOK_MS = 1000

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

/** Which contents a file has; null when that can't be told, so that they count as new. */
function versionOf(info: Stats): string | null {
  if (!info.isFile()) return null
  // A disk that counts whole seconds gives two quick saves the same time.
  if (info.mtimeMs % 1000 === 0) return null
  return `${info.size}:${info.mtimeMs}`
}

/**
 * The same for a page, as told to it and compared when its text is edited (served-text.ts). Where
 * the version can't be told, any mark on the file counts: the page reloads for those as well.
 */
export function savedAs(info: Stats): string {
  return versionOf(info) ?? String(info.ctimeMs)
}

/**
 * Watches a folder and everything below it, and calls `onChange` once a burst of changes to
 * its visible files has settled. A file whose contents are the ones the page has isn't a change:
 * OneDrive and the like mark each file some seconds after it was saved, once it's uploaded.
 */
export class SiteWatch {
  private closed = false
  private timer: NodeJS.Timeout | null = null
  /** Whether a change with a name is among those waiting for `timer` */
  private named = false
  /** When the first of the changes waiting for `timer` came */
  private since = 0
  private top: Folder | null = null
  /** The files whose changes wait for `timer`, each with `listOnly`, and whether there are others */
  private readonly waiting = new Map<string, boolean>()
  private more = false
  /** The version the page has of each file, as far as it's known, by path from the root */
  private readonly shown = new Map<string, string>()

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
    // Windows also tells, often much later, that a folder's list changed. What came or went in it
    // has been told of by its own name.
    const listOnly = (event: string) => process.platform === 'win32' && event === 'change'
    const heard = (event: string, name: string | null) => this.changed(name, listOnly(event))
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
   * that when it lost count, mostly while packages are installed. With `listOnly` it's no change
   * if a folder is what has that name.
   */
  changed(name: string | null, listOnly = false) {
    if (this.closed || (name && isIgnoredWatchPath(name))) return
    const now = Date.now()
    if (this.timer) clearTimeout(this.timer)
    else this.since = now
    if (name) this.named = true
    if (name && this.waiting.size < LOOK_AT_MOST)
      this.waiting.set(name, listOnly && this.waiting.get(name) !== false)
    else this.more = true
    const wait = this.named
      ? this.debounceMs
      : Math.max(0, Math.min(this.lostQuietMs, this.since + this.lostMaxMs - now))
    this.timer = setTimeout(() => {
      this.timer = null
      this.named = false
      void this.settled()
    }, wait)
  }

  private async settled() {
    const waited = [...this.waiting]
    const more = this.more
    this.waiting.clear()
    this.more = false
    // Before the page loads again: what is saved after this look is one more change.
    const files = more ? null : await this.look(waited)
    if (this.closed) return
    if (files?.every(({ name, version }) => version !== null && version === this.shown.get(name)))
      return
    if (more) this.shown.clear()
    for (const [name] of waited) this.shown.delete(name)
    for (const { name, version } of files ?? []) if (version) this.shown.set(name, version)
    this.onChange()
  }

  /** How the files (and folders) are now, without those of which only the list changed. */
  private async look(waited: [string, boolean][]) {
    const looks = waited.map(async ([name, listOnly]) => {
      const info = await lstat(join(this.root, name)).catch(() => null)
      return listOnly && info?.isDirectory() ? [] : [{ name, version: info && versionOf(info) }]
    })
    const files = await Promise.race([Promise.all(looks), sleep(LOOK_MS, null, { ref: false })])
    return files?.flat()
  }

  /**
   * The page is given the file at `path` (from the root). If another version is known already,
   * that one stays: a page that has it still needs to hear of this one.
   */
  serves(path: string, info: Stats) {
    const version = versionOf(info)
    if (version && !this.shown.has(path)) this.shown.set(path, version)
  }

  /** The page didn't get the file after all: whatever happens to it next may mend that. */
  failed(path: string) {
    this.shown.set(path, '')
  }

  close() {
    this.closed = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    if (this.top) this.unwatch(this.top)
    this.top = null
  }
}
