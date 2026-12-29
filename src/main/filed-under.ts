import type { BigIntStats } from 'node:fs'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { app } from 'electron'
import { readKeptSync, writeFileAtomic } from './atomic-file'

/**
 * Gui files a project's chats, undo points and recordings under its folder's real path. This
 * remembers which folder was at each path, so one that was renamed or moved is known again
 * (renamed-project.ts). Nothing Gui keeps moves with it: its things stay filed where they are,
 * and the new path says where that is.
 */
export interface KnownFolder {
  /** The folder there (`folderId`), then those that were there before it */
  ids: string[]
  /** The path its things are filed under, when that isn't its own */
  filed?: string
  /** The main checkout it's a linked git worktree of, whose Ask it shares */
  main?: string
}

/** By real path. */
export type KnownFolders = Record<string, KnownFolder>

const file = () => join(app.getPath('userData'), 'project-folders.json')
/** Null when the file can't be read or is damaged: then every path stands for itself. */
let folders: KnownFolders | null | undefined

const isKnownFolder = (value: unknown): value is KnownFolder => {
  const { ids, filed, main } = (value ?? {}) as Record<string, unknown>
  return (
    Array.isArray(ids) &&
    ids.every((id) => typeof id === 'string') &&
    [filed, main].every((path) => path === undefined || typeof path === 'string')
  )
}

export function knownFolders(): KnownFolders | null {
  if (folders !== undefined) return folders
  try {
    const saved: unknown = JSON.parse(readKeptSync(file()) ?? '{}')
    if (!saved || Array.isArray(saved) || !Object.values(saved).every(isKnownFolder))
      throw new Error('It’s damaged.')
    folders = saved as KnownFolders
  } catch (error) {
    console.error('[gui] couldn’t read which folders projects were in', error)
    folders = null
  }
  return folders
}

/** One write, whole or not at all: until it's on disk, everything is where it was. */
export async function saveKnownFolders(next: KnownFolders) {
  await writeFileAtomic(file(), JSON.stringify(next, null, 2))
  folders = next
}

/**
 * The path the things of the project at `real` are filed under. Its own, but for a folder that
 * was renamed, and for one that's now where such a folder was: they never share.
 */
export function filedUnder(real: string): string {
  const known = knownFolders()
  if (!known) return real
  if (known[real]?.filed) return known[real].filed
  const taken = new Set(Object.values(known).map(({ filed }) => filed))
  let path = real
  // No real path has this character in it.
  while (taken.has(path)) path += '\0'
  return path
}

/**
 * What stays the same when a folder is renamed or moved on its disk, and is no other folder's: its
 * file number and when it was made (a number can be used again after a delete). Null on a disk
 * that doesn't keep both. A time in whole seconds counts as none: some network disks and drivers
 * give every folder the same one, and make up the numbers.
 */
export async function folderId(path: string): Promise<string | null> {
  // Windows' file numbers don't fit in a double.
  return idFrom(await stat(path, { bigint: true }))
}

export function idFrom({ ino, birthtimeNs }: Pick<BigIntStats, 'ino' | 'birthtimeNs'>) {
  return ino > 0n && birthtimeNs > 0n && birthtimeNs % 1_000_000_000n !== 0n
    ? `${ino}:${birthtimeNs}`
    : null
}
