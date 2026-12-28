import { type Session, session } from 'electron'
import { isLoopback } from './loopback'
import { rootStore } from './root-store'
import { PREVIEW_PARTITION } from './storage'

/** Addresses kept, the ones used last; a plain HTML folder has a new port each time. */
const MAX_ADDRESSES = 200
/** A page waits no longer than this for what was there before it to go. */
const CLEAR_WAIT_MS = 2000

const store = rootStore('preview-ports.json', (value): value is string => typeof value === 'string')

type PreviewStorage = Pick<Session, 'clearStorageData'>

/**
 * Whose app was last shown at each address of this computer. Projects take turns at a port
 * (`localhost:5173`), and a service worker that one leaves there answers for the next with its own
 * old page, after a reload and a restart too. So as another project's app comes to an address, the
 * service workers there go, with the files they keep. What isn't code stays, as in a browser:
 * cookies, `localStorage` and `IndexedDB`.
 *
 * An address nobody is known to have had is only noted: what's there may be this very project's,
 * which has its service worker to work without its server.
 */
export class PortOwners {
  /** By origin, the one used last at the end; null until the file is read */
  private owners: Map<string, string> | null = null
  private reading: Promise<void> | null = null
  private readonly clearing = new Map<string, { folder: string; done: Promise<void> }>()

  constructor(
    private readonly storage: () => PreviewStorage = () => session.fromPartition(PREVIEW_PARTITION),
    private readonly waitMs = CLEAR_WAIT_MS,
  ) {}

  /** Reads what's kept, ahead of the first app. */
  ready(): Promise<void> {
    this.reading ??= store.load().then((kept) => {
      this.owners = new Map(Object.entries(kept))
    })
    return this.reading
  }

  /**
   * The app in `folder`, from a server Gui started for it, is about to be shown at `url`. Null
   * when it can be at once, as nearly always; otherwise it's to wait for this, which never rejects.
   */
  take(url: string, folder: string): Promise<void> | null {
    if (!isLoopback(url)) return null
    const { origin } = new URL(url)
    const busy = this.clearing.get(origin)
    if (busy) return busy.folder === folder ? busy.done : this.after(busy.done, url, folder)
    if (!this.owners) return this.after(this.ready(), url, folder)
    const before = this.owners.get(origin)
    if (before === undefined || before === folder) {
      this.note(origin, folder, before !== folder)
      return null
    }
    const done = this.clear(origin).then((gone) => {
      this.clearing.delete(origin)
      // Otherwise it's tried again the next time.
      if (gone) this.note(origin, folder, true)
    })
    this.clearing.set(origin, { folder, done })
    return done
  }

  private async after(first: Promise<void>, url: string, folder: string) {
    await first
    await this.take(url, folder)
  }

  private note(origin: string, folder: string, changed: boolean) {
    const { owners } = this
    if (!owners) return
    owners.delete(origin)
    owners.set(origin, folder)
    for (const oldest of owners.keys()) {
      if (owners.size <= MAX_ADDRESSES) break
      owners.delete(oldest)
    }
    if (changed)
      store
        .update(() => Object.fromEntries(owners))
        .catch((error: unknown) => console.error('[gui] couldn’t note whose port it is', error))
  }

  /** Whether they're gone. */
  private async clear(origin: string): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<false>((resolve) => {
      timer = setTimeout(resolve, this.waitMs, false)
    })
    try {
      const storages: ('serviceworkers' | 'cachestorage')[] = ['serviceworkers', 'cachestorage']
      const gone = this.storage().clearStorageData({ origin, storages })
      return await Promise.race([gone.then(() => true), late])
    } catch (error) {
      console.error('[gui] couldn’t clear another project’s service workers', error)
      return false
    } finally {
      clearTimeout(timer)
    }
  }
}

/** The preview's: every project's pages share its session. */
export const portOwners = new PortOwners()
