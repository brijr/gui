import { stat } from 'node:fs/promises'

/**
 * How long a disk may take to say anything about a folder. A sleeping one takes several seconds
 * to spin up; a network drive that's gone never answers, or only after minutes.
 */
const DISK_WAIT_MS = 10_000

/** `silent`: its disk hasn't answered. `none`: there's no folder there. */
export type FolderLook = 'folder' | 'none' | 'silent'

/** The question each disk hasn't answered yet, by `diskOf`. */
const asked = new Map<string, { path: string; look: Promise<FolderLook> }>()

/**
 * What tells one disk's folders from another's: a path's drive, where its name says which. Any
 * other path stands for itself, as a drive can be mounted anywhere.
 */
export function diskOf(path: string): string {
  const drive =
    /^\/(?:Volumes|mnt)\/[^/]+/.exec(path) ??
    /^\/(?:run\/)?media\/[^/]+\/[^/]+/.exec(path) ??
    /^[\\/]{2}[^\\/]+[\\/]+[^\\/]+/.exec(path) ??
    /^[A-Za-z]:/.exec(path)
  return drive?.[0] ?? path
}

/**
 * Whether there's a folder at `path`, or `silent` when its disk doesn't answer within `limit`.
 * Such a lookup can't be taken back: it holds one of Node's four file threads until the disk
 * answers, and without those nothing opens. So a disk has one at a time, however often it's
 * asked for, and while that one goes on past its limit the answer is `silent` at once.
 */
export async function lookAtFolder(path: string, limit = DISK_WAIT_MS): Promise<FolderLook> {
  const disk = diskOf(path)
  for (let ask = asked.get(disk); ask; ask = asked.get(disk)) {
    const look = await ask.look
    if (look === 'silent' || ask.path === path) return look
  }
  const look = new Promise<FolderLook>((resolve) => {
    const timer = setTimeout(resolve, limit, 'silent')
    const answer = (found: FolderLook) => {
      clearTimeout(timer)
      asked.delete(disk)
      resolve(found)
    }
    stat(path).then(
      (info) => answer(info.isDirectory() ? 'folder' : 'none'),
      () => answer('none'),
    )
  })
  asked.set(disk, { path, look })
  return look
}

/**
 * `look`, with those who ask for the same path meanwhile given the one under way: a disk can
 * stop answering between two lookups too, and then one thread waits rather than one a click.
 */
export function shared<T>(look: (path: string) => Promise<T>): (path: string) => Promise<T> {
  const underWay = new Map<string, Promise<T>>()
  return (path) => {
    let found = underWay.get(path)
    if (!found) {
      found = look(path).finally(() => underWay.delete(path))
      underWay.set(path, found)
    }
    return found
  }
}

/** For an agent outside Gui, whose call this ends. */
export const driveSilent = (path: string) =>
  `The drive ${path} is on isn’t answering. Check that it’s connected, then try again.`
