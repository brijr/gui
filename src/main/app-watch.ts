import { type FSWatcher, watch } from 'node:fs'
import { join } from 'node:path'
import { exists, expandPatterns, isPage, MAX_FOLDERS } from './project'
import { fileStamp } from './setup'

/** A package.json being written fires several changes; look once they've settled. */
const SETTLE_MS = 500
/** A new folder's package.json and packages come after it: they're looked for this often, */
const AGAIN_MS = 2000
/** and until nothing new came for this long. */
const GIVE_UP_MS = 10 * 60_000

/** What changed: a file of the project's own, one in a folder, or nothing while it waits. */
export type AppChange = 'own' | 'folder' | 'none'

/**
 * Watches a project with nothing to start for something that is: calls `onChange` once its
 * package.json or a page changed, or one of its folders got a package.json or packages
 * (`npm create vite my-app` in a terminal), or `public` its page. The folders aren't watched themselves: on a Mac each
 * watcher more loses what the others were about to hear, and on Windows it holds the folder.
 */
export class AppWatch {
  private watcher: FSWatcher | null = null
  private timer: NodeJS.Timeout | null = null
  private due = 0
  private own = false
  private waiting = false
  private until = 0
  /** What the folders had at the last look, or as the watch began */
  private had: Promise<Map<string, string>>

  constructor(
    private root: string,
    private onChange: (change: AppChange) => void,
  ) {
    this.had = this.folders()
    try {
      this.watcher = watch(root, (event, name) => {
        if (!name || name === 'package.json' || isPage(name)) {
          this.own = true
          this.lookIn(SETTLE_MS, true)
        } else if (event === 'rename' && !name.startsWith('.') && name !== 'node_modules') {
          this.lookIn(SETTLE_MS)
        }
      })
      this.watcher.on('error', () => this.close())
    } catch (error) {
      console.error('[gui] could not watch the project for a dev script', error)
    }
  }

  /** Calls `onChange` again in a while: an app's packages are still being installed. */
  waitForPackages() {
    this.waiting = true
  }

  /** Sooner if it was to be later; `restart` puts it off until nothing comes any more. */
  private lookIn(ms: number, restart = false) {
    const due = Date.now() + ms
    if (this.timer && !restart && this.due <= due) return
    if (this.timer) clearTimeout(this.timer)
    this.due = due
    this.timer = setTimeout(() => {
      this.timer = null
      void this.look()
    }, ms)
  }

  private async look() {
    const { own, waiting } = this
    this.own = this.waiting = false
    const had = await this.had
    this.had = this.folders()
    const has = await this.had
    if (!this.watcher) return
    const changed = [...has].filter(([dir, holds]) => had.get(dir) !== holds)
    if (changed.length) this.until = Date.now() + GIVE_UP_MS
    if (Date.now() < this.until) this.lookIn(AGAIN_MS)
    if (own) this.onChange('own')
    else if (changed.some(([, holds]) => holds)) this.onChange('folder')
    else if (waiting) this.onChange('none')
  }

  /** The project's folders, each with its package.json and whether packages are there, or ''. */
  private async folders() {
    const dirs = await expandPatterns(this.root, ['*'])
    if (dirs.length > MAX_FOLDERS) return new Map<string, string>()
    const holds = async (dir: string) => {
      const stamp = await fileStamp(join(this.root, dir, 'package.json'))
      if (dir === 'public' && !stamp) return fileStamp(join(this.root, dir, 'index.html'))
      return stamp && `${stamp} ${await exists(join(this.root, dir, 'node_modules'))}`
    }
    return new Map(await Promise.all(dirs.map(async (dir) => [dir, await holds(dir)] as const)))
  }

  close() {
    this.watcher?.close()
    this.watcher = null
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }
}
