import { constants } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { IS_WINDOWS } from '../shared/platform'
import { BackgroundWorker } from './background-worker'

/** How long a folder may take to answer before what's looked for is looked for without it. */
const WAIT_MS = 1000
/** How long after that a lookup that found nothing anywhere else still waits for it. */
const GRACE_MS = 5000
/** A folder that was late is read again this long after its last answer, if it's asked for. */
const AGAIN_MS = 60_000

/** What's asked of the disk. */
export interface FolderDisk {
  /** On one of the four threads Node has for all of Gui's files. */
  isExecutable(path: string): Promise<boolean>
  /** The names of the files in `dir`, on a thread of its own; throws when it can't be read. */
  files(dir: string): Promise<string[]>
}

/** A folder that took too long: Gui goes by the list of what's in it from then on. */
interface LateFolder {
  since: number
  files: Set<string>
  reading: boolean
  /** When it was last read, or said it can't be; null until the first time. */
  readAt: number | null
  /** What waits for that first time */
  waiting: (() => void)[]
}

const fold = (name: string) => (IS_WINDOWS ? name.toLowerCase() : name)

/**
 * Looks for programs in the folders of a PATH, any of which can be on a disk that doesn't
 * answer (a company's share with the VPN off, a mapped drive that's gone). Every lookup there
 * hangs for as long as the system goes on trying (21 to 63 s on Windows), and holds one of the
 * four threads Node has for all of Gui's files. So until a folder has answered, one lookup at a
 * time asks it, and when that takes over a second the others go on without it: the folder is
 * read once, on a thread of its own, and what's in it is found from that list. `onLate`
 * listeners hear when a list has something new, so a slow disk's programs turn up late rather
 * than never.
 */
export function pathFolders(
  disk: FolderDisk,
  {
    waitMs = WAIT_MS,
    graceMs = GRACE_MS,
    againMs = AGAIN_MS,
    /** A timer this late means Gui was busy itself. */
    busyMs = WAIT_MS / 10,
  } = {},
) {
  const late = new Map<string, LateFolder>()
  /** What each folder was seen to hold: there still, for all Gui knows, when its disk is quiet. */
  const found = new Map<string, Set<string>>()
  /** When each folder last answered in time */
  const answered = new Map<string, number>()
  /** The lookup each folder that hasn't answered lately is being asked with */
  const asking = new Map<string, Promise<boolean>>()
  /** Lookups that hang, each holding one of Node's file threads */
  let hanging = 0
  const listeners = new Set<() => void>()

  const answeredLately = (dir: string) =>
    performance.now() - (answered.get(dir) ?? Number.NEGATIVE_INFINITY) < waitMs

  function setLate(dir: string) {
    const folder: LateFolder = {
      since: performance.now(),
      files: new Set(found.get(dir)),
      reading: false,
      readAt: null,
      waiting: [],
    }
    late.set(dir, folder)
    console.warn('[gui] a folder on the PATH is slow to answer; going on without it')
    return folder
  }

  /** The files in `dir` (null: it can't be read), and whether they came as they should. */
  async function list(dir: string) {
    const start = performance.now()
    const names = await disk.files(dir).catch(() => null)
    return { names, prompt: names !== null && performance.now() - start < waitMs }
  }

  /** Goes by `reading` for what's in `dir`, once it's there. */
  async function read(dir: string, folder: LateFolder, reading = list(dir)) {
    folder.reading = true
    const { names, prompt } = await reading
    folder.reading = false
    folder.readAt = performance.now()
    const files = new Set(names?.map(fold))
    const news = [...files].some((name) => !folder.files.has(name))
    folder.files = files
    found.set(dir, new Set(files))
    // It answers as it should again: a disk that had to spin up, a VPN that's back.
    if (prompt) {
      late.delete(dir)
      answered.set(dir, folder.readAt)
    }
    for (const done of folder.waiting.splice(0)) done()
    if (news) for (const listener of listeners) listener()
  }

  /**
   * Whether `answer`, from `dir`, came in time; when it didn't, `giveUp` runs before any other
   * lookup there goes on, all of which wait to hear.
   */
  function inTime(dir: string, answer: Promise<unknown>, giveUp: () => void) {
    const timely = new Promise<boolean>((resolve) => {
      let timer: NodeJS.Timeout
      const wait = () => {
        const due = performance.now() + waitMs
        timer = setTimeout(() => {
          // Gui was busy itself, and the answer may be there already.
          if (performance.now() - due > busyMs) wait()
          else resolve(false)
        }, waitMs)
      }
      wait()
      void answer.then(() => {
        clearTimeout(timer)
        resolve(true)
      })
    })
    const turn = timely.then((did) => {
      if (asking.get(dir) === turn) asking.delete(dir)
      if (did) answered.set(dir, performance.now())
      else giveUp()
      return did
    })
    if (!answeredLately(dir) && !asking.has(dir)) asking.set(dir, turn)
    return turn
  }

  async function ask(dir: string, names: readonly string[]) {
    let over = false
    const answer = (async () => {
      for (const name of names) {
        const path = join(dir, name)
        if (over) return null
        if (!(await disk.isExecutable(path))) continue
        found.set(dir, (found.get(dir) ?? new Set()).add(fold(name)))
        return path
      }
      return null
    })()
    const timely = await inTime(dir, answer, () => {
      over = true
      hanging++
      void answer.then(() => hanging--)
      if (!late.has(dir)) void read(dir, setLate(dir))
    })
    return timely ? answer : fromList(dir, names)
  }

  function fromList(dir: string, names: readonly string[]) {
    const folder = late.get(dir)
    if (!folder) return null
    const { readAt } = folder
    if (!folder.reading && readAt !== null && performance.now() - readAt > againMs) {
      void read(dir, folder)
    }
    const name = names.find((name) => folder.files.has(fold(name)))
    return name === undefined ? null : join(dir, name)
  }

  return {
    /** The first of `names` that's a program in `dir`; null too while its disk doesn't answer. */
    async find(dir: string, names: readonly string[]): Promise<string | null> {
      while (!late.has(dir) && !answeredLately(dir) && asking.has(dir)) await asking.get(dir)
      // While a lookup hangs, no folder that may do the same gets another of Node's threads.
      if (hanging > 0 && !late.has(dir) && !answeredLately(dir)) {
        const reading = list(dir)
        await inTime(dir, reading, () => {
          if (!late.has(dir)) void read(dir, setLate(dir), reading)
        })
      }
      return late.has(dir) ? fromList(dir, names) : ask(dir, names)
    },
    /** Whether a folder hasn't said yet what's in it, so what wasn't found may still be there. */
    unread: () => [...late.values()].some((folder) => folder.readAt === null),
    /**
     * Waits for those of `dirs` that haven't, for a few seconds after they turned out late and
     * never again after that. False when there was nothing to wait for.
     */
    async read(dirs: readonly string[]): Promise<boolean> {
      const waits = dirs.flatMap((dir) => {
        const folder = late.get(dir)
        const left = folder ? folder.since + graceMs - performance.now() : 0
        return folder && folder.readAt === null && left > 0 ? [{ folder, left }] : []
      })
      if (waits.length === 0) return false
      let timer: NodeJS.Timeout | undefined
      const longest = Math.max(...waits.map(({ left }) => left))
      await Promise.race([
        Promise.all(
          waits.map(({ folder }) => new Promise<void>((resolve) => folder.waiting.push(resolve))),
        ),
        new Promise((resolve) => {
          timer = setTimeout(resolve, longest)
        }),
      ])
      clearTimeout(timer)
      return true
    },
    /** Runs `listener` when a late folder turns out to hold more than was known. */
    onLate(listener: () => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}

export async function isExecutableFile(path: string) {
  try {
    if (!(await stat(path)).isFile()) return false
    await access(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** Threads that read a folder and are free for another; one that waits on a disk isn't. */
const readers: BackgroundWorker<string, string[]>[] = []
/** The longest a timer takes: a thread that's given up on would go on waiting all the same. */
const NO_LIMIT = 2 ** 31 - 1

/** The PATH's folders, as everything in Gui that looks for a program asks them. */
export const folders = pathFolders({
  isExecutable: isExecutableFile,
  async files(dir) {
    const reader =
      readers.pop() ??
      new BackgroundWorker(new URL('./path-folder-worker.js', import.meta.url), NO_LIMIT)
    try {
      return await reader.run(dir)
    } finally {
      readers.push(reader)
    }
  },
})
