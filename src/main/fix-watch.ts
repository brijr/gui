import { type FSWatcher, watch } from 'node:fs'
import { join, relative } from 'node:path'
import { isIgnoredWatchPath } from './site-watch'
import { isStartFile } from './start-watch'

/** A save is acted on once nothing more has come for this long. */
const DEBOUNCE_MS = 300
/** What changes this soon after the app stopped may be the last of what it wrote itself. */
const OWN_MS = 1000
/** So many starts in a row for changes that may be the app's own, until a save that isn't. */
const MAX_UNSURE = 2
/** The first saves start the app at once; if it goes on failing, each waits a little longer. */
const AT_ONCE = 3
const MAX_GAP_MS = 10_000
/** No save for this long: the next one is about something new. */
const CALM_MS = 60_000

/** What someone edits to mend an app; not the logs, databases and pictures an app writes. */
const SOURCE =
  /\.(?:[cm]?[jt]sx?|jsonc?|vue|svelte|astro|mdx?|html?|css|s[ac]ss|less|graphql|gql|prisma|py|rb|php|go|rs|exs?|toml|ya?ml)$/i
/** The copy of a config file that Vite and others write beside it for a moment, to load it. */
const SCRATCH = /\.timestamp-\d|\.bundled_/

/**
 * For an app that stopped by itself with an error: watches its project for the save that mends
 * it, and says when to start it again. Its source counts, and what it starts from, whichever
 * framework it is: one that isn't running can't pick up its own config or env files.
 *
 * An app may write files of its own at every start and then stop again. Those come while it
 * starts or as it ends, so a change then counts only a few times in a row (it may be the user's
 * all the same), and any number once the app has been quiet. The count outlives the watching,
 * which goes on only until the app runs. Kept for a project's opening (ProjectResources).
 */
export class FixWatch {
  private watchers: FSWatcher[] = []
  /** The folders watched now; null while none are */
  private watching: string | null = null
  /** The same, from the project's root */
  private dirs: string[] = []
  private timer: NodeJS.Timeout | null = null
  /** What was saved since the app last started */
  private saved: { sure: boolean; startFile: boolean } | null = null
  private starting = false
  private stoppedAt = 0
  /** The last of the starts for a save, and how many since the user last paused */
  private startedAt = 0
  private starts = 0
  private unsure = 0
  private heardAt = 0

  /** `onSave`: a save to start the app for; `startFile` when StartWatch may start it for that. */
  constructor(private readonly onSave: (startFile: boolean) => void) {}

  /** The app stopped by itself: `dirs` are the folders it starts from (`startDirs`), in `root`. */
  stopped(root: string, dirs: string[]) {
    const folders = dirs.join('\0')
    if (this.watching === folders && !this.starting) return
    this.starting = false
    this.stoppedAt = Date.now()
    if (this.watching !== folders) {
      this.close()
      this.watching = folders
      this.watch(root, dirs)
    }
    this.look()
  }

  /** It starts, for whatever reason: from here on it sees what was saved until now. */
  started() {
    if (this.watching === null || this.starting) return
    this.starting = true
    this.forget()
  }

  /** Whether the app is on its way up, while its project is watched. */
  get isStarting() {
    return this.starting
  }

  /** The app is started now for what was saved. */
  begin() {
    this.unsure = this.saved?.sure ? 0 : this.unsure + 1
    this.starts++
    this.startedAt = Date.now()
    this.forget()
  }

  /** What was saved is somebody else's to act on. */
  forget() {
    this.saved = null
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  /** Calls `onSave` if there's something the app hasn't seen, once it may start for it. */
  look() {
    if (!this.saved || this.starting) return
    if (this.timer) clearTimeout(this.timer)
    const gap =
      this.starts < AT_ONCE ? 0 : Math.min(1000 * 2 ** (this.starts - AT_ONCE), MAX_GAP_MS)
    const wait = Math.max(DEBOUNCE_MS, this.startedAt + gap - Date.now())
    this.timer = setTimeout(() => {
      this.timer = null
      if (this.saved) this.onSave(this.saved.startFile)
    }, wait)
  }

  close() {
    this.forget()
    this.starting = false
    this.watching = null
    for (const watcher of this.watchers) watcher.close()
    this.watchers = []
  }

  private watch(root: string, dirs: string[]) {
    // Linux can only watch single folders, each one counted against a limit the user's own tools
    // share: there, only the folders the app starts from.
    const recursive = process.platform !== 'linux'
    this.dirs = dirs.map((dir) => relative(root, dir))
    for (const dir of recursive ? [''] : this.dirs) {
      try {
        const watcher = watch(join(root, dir), { recursive }, (_event, name) => {
          if (name) this.changed(join(dir, name))
        })
        // A folder that goes away just stops being watched.
        watcher.on('error', () => watcher.close())
        this.watchers.push(watcher)
      } catch {
        // It can't be watched: the card's Restart is still there.
      }
    }
  }

  /** Something changed at `path`, from the root. */
  changed(path: string) {
    if (this.watching === null) return
    const cut = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
    const dir = path.slice(0, Math.max(cut, 0))
    const name = path.slice(cut + 1)
    const start = isStartFile(name, false)
    if (!start && (name.startsWith('.') || !SOURCE.test(name) || SCRATCH.test(name))) return
    if (isIgnoredWatchPath(dir)) return
    const now = Date.now()
    const sure = !this.starting && now - this.stoppedAt >= OWN_MS
    if (!sure && this.unsure >= MAX_UNSURE) return
    if (now - this.heardAt > CALM_MS) this.starts = 0
    this.heardAt = now
    this.saved = {
      sure: sure || !!this.saved?.sure,
      startFile: (start && this.dirs.includes(dir)) || !!this.saved?.startFile,
    }
    this.look()
  }
}
