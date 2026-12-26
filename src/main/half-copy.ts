import {
  type BigIntStats,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  rmdirSync,
  unlinkSync,
} from 'node:fs'
import { rm, rmdir } from 'node:fs/promises'
import { join } from 'node:path'
import { IS_WINDOWS } from '../shared/platform'
import {
  type ChildProcess,
  killProcessGroup,
  killProcessTree,
  killProcessTreeSync,
  spawnProcess,
} from './process'
import { groupAlive, processAlive, sleepSync } from './process-groups'

/** The person stopped the copy (Cancel, Escape, closing its tab): nothing to tell them. */
export class CloneStopped extends Error {
  constructor() {
    super('The copy was stopped.')
  }
}

/** A stopped copy's folder is still there, whole or in part: why, and where, to show as it is. */
export class FolderStays extends Error {}

/**
 * A new folder's name is taken where the user chose to put it (a clone, a new project): what
 * they can do about it.
 */
export function folderTaken(name: string) {
  return `There’s already a folder named ${name} there. Move it, or pick another place.`
}

/** What `work` comes to, or CloneStopped at once when the copy is stopped before that. */
export function orStopped<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = () => reject(new CloneStopped())
    if (signal.aborted) stop()
    else signal.addEventListener('abort', stop, { once: true })
    void work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop))
  })
}

/** The folder a copy made for itself, as it was that moment. */
interface MadeFolder {
  path: string
  was: BigIntStats
  /** What is to be deleted, once that's decided (`removeHalfCopy`) */
  goes?: string[]
}

/**
 * Makes `path`, which fails if anything at all is there: so what a copy removes later can't
 * have been the person's. Nothing else runs between making it and noting which folder it is.
 */
function makeFolder(parent: string, name: string): MadeFolder {
  const path = join(parent, name)
  try {
    mkdirSync(path)
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException
    throw new Error(code === 'EEXIST' ? folderTaken(name) : `Couldn’t make ${path}.\n${message}`)
  }
  return { path, was: lstatSync(path, { bigint: true }) }
}

/** Windows won't delete a file that's still open (a virus scanner's, say): tried again briefly. */
const DELETE = { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }

/** Files the system adds to any folder someone looks into. */
const SYSTEM_FILES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini'])

/**
 * Deletes a stopped copy's folder. This is the only place that does, and only once git has
 * ended. It may delete `folder.path` and what is inside, nothing above or beside it:
 *
 * 1. Only the folder the copy made (`makeFolder`, which fails when something is there). If it's
 *    gone, there is nothing to do. If a link, a file or another folder has its place, that
 *    isn't the copy's, and stays.
 * 2. What the person put in the folder while git downloaded stays, and so does the folder; the
 *    rest goes (`whatGoes`). What they put in after that Gui can't tell from the project's own
 *    files, and it goes with them.
 * 3. A link inside is removed as a link. What it points to isn't touched.
 *
 * Whatever stays is said, with its place (FolderStays). `quitting`: before it returns, as
 * nothing runs after.
 */
export async function removeHalfCopy(folder: MadeFolder, quitting = false) {
  const { path, was } = folder
  const now = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  if (!now) return
  const same =
    now.isDirectory() &&
    now.dev === was.dev &&
    now.ino === was.ino &&
    now.birthtimeNs === was.birthtimeNs
  if (!same)
    throw new FolderStays(
      `The copy stopped. Gui left what’s there now, because the copy didn’t make it: ${path}`,
    )

  try {
    // Decided once: quitting may finish a delete that has part of `.git` gone already.
    folder.goes ??= whatGoes(path)
    for (const what of folder.goes) {
      if (quitting) deleteNow(what)
      else await rm(what, DELETE)
    }
  } catch {
    throw new FolderStays(
      `The copy stopped, but Gui couldn’t delete its folder. You can delete it yourself: ${path}`,
    )
  }
  if (!folder.goes.includes(path))
    throw new FolderStays(
      `The copy stopped. Gui left its folder, because there’s something of yours in it: ${path}`,
    )
}

/**
 * `removeHalfCopy`'s delete when Gui quits, one file at a time. On Windows, Electron's `rmSync`
 * can't delete a read-only file, and git's half download is one. What can't go yet (it's still
 * open, or Cancel's own delete is at work on it) is tried again, for a second in all.
 */
function deleteNow(path: string, tries = { left: QUIT_TRIES }) {
  for (;;) {
    try {
      const file = lstatSync(path, { throwIfNoEntry: false })
      if (!file) return
      // A link isn't a folder here, whatever it points to: it goes, and that stays.
      if (!file.isDirectory()) return unlinkSync(path)
      for (const name of readdirSync(path)) deleteNow(join(path, name), tries)
      return rmdirSync(path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      if (tries.left-- <= 0) throw error
      sleepSync(LOOK_MS)
    }
  }
}

/**
 * The whole folder, or, with something of the person's in it, all but that. While git downloads
 * it makes nothing but `.git`. Then it makes the download's .idx, and only after that the
 * project's own files: so whatever beside `.git` is older than the .idx can't be git's.
 */
function whatGoes(path: string) {
  const born = (file: string) => lstatSync(file, { bigint: true }).birthtimeNs
  const packs = join(path, '.git', 'objects', 'pack')
  const index = existsSync(packs) && readdirSync(packs).find((name) => name.endsWith('.idx'))
  const downloaded = index ? born(join(packs, index)) : null
  const names = readdirSync(path)
  const theirs = names.filter(
    (name) => name !== '.git' && (downloaded === null || born(join(path, name)) < downloaded),
  )
  if (theirs.every((name) => SYSTEM_FILES.has(name))) return [path]
  return names.filter((name) => !theirs.includes(name)).map((name) => join(path, name))
}

/** How long git's helpers get to end by themselves, and how long after being killed they're waited for. */
const GRACE_MS = 1000
const QUIT_GRACE_MS = 300
const LOOK_MS = 20
const QUIT_TRIES = 1000 / LOOK_MS
/** The end of what git says is kept: that's where it says why it failed. */
const MAX_SAID = 64 * 1024

/** Copies whose project hasn't opened, for quitting to end (`endHalfCopies`). */
const underWay = new Set<HalfCopy>()

/** One copy from GitHub: the folder it made, and git while it runs. */
export class HalfCopy {
  private readonly folder: MadeFolder
  private git: ChildProcess | null = null

  constructor(
    parent: string,
    name: string,
    readonly signal: AbortSignal,
  ) {
    this.folder = makeFolder(parent, name)
    underWay.add(this)
  }

  get path() {
    return this.folder.path
  }

  /**
   * Runs git, however long it takes, unless the copy was stopped already. Stopped meanwhile, it
   * ends git and every process it started, and then throws CloneStopped.
   */
  async run(git: string, args: string[], env: NodeJS.ProcessEnv) {
    if (this.signal.aborted) throw new CloneStopped()
    // A group of its own, so that all of it can be ended.
    const child = spawnProcess(git, args, {
      env,
      stdio: ['ignore', 'ignore', 'pipe'],
      detached: true,
    })
    this.git = child
    let said = ''
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
      said = (said + chunk).slice(-MAX_SAID)
    })
    const ended = new Promise<string | null>((resolve) => {
      child.once('error', (error) => resolve(error.message))
      child.once('close', (code, by) => resolve(code === 0 ? null : `git ended (${code ?? by}).`))
    })
    try {
      const failure = await orStopped(this.signal, ended)
      return { ok: failure === null, said: said.trim() || (failure ?? '') }
    } catch (stopped) {
      await endGit(child)
      throw stopped
    } finally {
      this.git = null
    }
  }

  /** Deletes the folder, by `removeHalfCopy`'s rules. Git has ended by then (`run`). */
  remove() {
    return removeHalfCopy(this.folder)
  }

  /** Deletes the folder if there's nothing in it. */
  async removeEmpty() {
    await rmdir(this.path).catch(() => undefined)
  }

  /** The project opens, or the copy is over: quitting leaves its folder alone. */
  done() {
    underWay.delete(this)
  }

  /** Gui is quitting: ends git and deletes the folder, here and now. */
  endSync() {
    this.done()
    if (this.git) endGitSync(this.git)
    // Else Electron takes an .asar file for a folder. All of it happens before the next line.
    process.noAsar = true
    removeHalfCopy(this.folder, true).catch((error: unknown) => console.warn('[gui]', error))
    process.noAsar = false
  }
}

/**
 * Makes the folder `parent/name`, has `work` copy a repository into it, and returns its path.
 * Stopped at any point until then, the folder is removed and it throws CloneStopped. The caller
 * opens the project in the same step as it gets the path, so a copy is stopped or it opens,
 * never both. One that failed by itself is removed too (`failed: 'remove'`), or left as git
 * leaves it.
 */
export async function copyInto(
  parent: string,
  name: string,
  signal: AbortSignal,
  failed: 'remove' | 'leave',
  work: (copy: HalfCopy) => Promise<void>,
): Promise<string> {
  if (signal.aborted) throw new CloneStopped()
  const copy = new HalfCopy(parent, name, signal)
  try {
    await work(copy)
    if (signal.aborted) throw new CloneStopped()
    return copy.path
  } catch (error) {
    if (signal.aborted || failed === 'remove') await copy.remove()
    // Git empties the folder when it fails, all but its rare half-written last step.
    else await copy.removeEmpty()
    throw signal.aborted ? new CloneStopped() : error
  } finally {
    copy.done()
  }
}

/** Quitting: what a stopped copy still had to do would go with Gui. */
export function endHalfCopies() {
  for (const copy of underWay) copy.endSync()
}

/**
 * Ends git and everything it started, and waits until they're gone. Git itself is killed: asked
 * to end, it would first delete all that's in the folder, the person's files too. It writes
 * nowhere else. Its helpers (the download, ssh, the credential helper) are asked first, so that
 * one saving a password can finish.
 */
async function endGit(child: ChildProcess) {
  const { pid } = child
  if (pid === undefined) return
  const wait = async (alive: () => boolean, ms: number) => {
    const until = Date.now() + ms
    while (alive() && Date.now() < until) await new Promise((next) => setTimeout(next, LOOK_MS))
  }
  if (IS_WINDOWS) {
    const ended = await killProcessTree(pid)
    await wait(() => [pid, ...(ended ?? [])].some(processAlive), GRACE_MS)
    return
  }
  child.kill('SIGKILL')
  killProcessGroup(pid, 'SIGTERM', false)
  await wait(() => groupAlive(pid), GRACE_MS)
  if (!groupAlive(pid)) return
  killProcessGroup(pid, 'SIGKILL', false)
  await wait(() => groupAlive(pid), GRACE_MS)
}

/** `endGit`, blocking and with less patience. */
function endGitSync(child: ChildProcess) {
  const { pid } = child
  if (pid === undefined) return
  if (IS_WINDOWS) return killProcessTreeSync(pid)
  const wait = () => {
    const until = Date.now() + QUIT_GRACE_MS
    while (groupAlive(pid) && Date.now() < until) sleepSync(LOOK_MS)
  }
  child.kill('SIGKILL')
  killProcessGroup(pid, 'SIGTERM', false)
  wait()
  if (!groupAlive(pid)) return
  killProcessGroup(pid, 'SIGKILL', false)
  wait()
}
