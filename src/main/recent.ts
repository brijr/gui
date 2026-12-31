import { join } from 'node:path'
import { app } from 'electron'
import type { RecentProject } from '../shared/types'
import { readKept, writeFileAtomic } from './atomic-file'
import { lastMessageAt } from './history'
import { forgetLastUsed, isOpen, lastUsed, lastUsedRead } from './last-used'
import { keepPictures, pictureUrl, writePicture } from './recent-pictures'
import { canonical } from './root-store'

const MAX_RECENT = 12
const file = () => join(app.getPath('userData'), 'recent-projects.json')
let pendingWrite: Promise<unknown> = Promise.resolve()

function updateRecent(update: (recent: RecentProject[]) => RecentProject[]) {
  const task = pendingWrite.then(async () => {
    const before = await readRecent()
    const next = update(before)
    await writeFileAtomic(file(), JSON.stringify(next, null, 2))
    // Off the list, nothing of it stays: not when it was used, nor its picture.
    const kept = new Set(next.map((project) => project.root))
    const gone = before.filter((project) => !kept.has(project.root))
    if (gone.length > 0) forgetLastUsed(gone.map((project) => project.root))
    await keepPictures([...kept]).catch((error: unknown) =>
      console.error('[gui] couldn’t delete the pictures of projects off the list', error),
    )
    return next
  })
  pendingWrite = task.catch(() => undefined)
  return task
}

/** A saved entry with what the rest of Gui reads; a damaged or hand-edited file can hold anything. */
function isRecent(entry: unknown): entry is RecentProject {
  if (typeof entry !== 'object' || entry === null) return false
  const { root, name } = entry as Record<string, unknown>
  return typeof root === 'string' && root !== '' && typeof name === 'string'
}

/** Throws when the list is there but can't be read, so a change never replaces it. */
async function readRecent(): Promise<RecentProject[]> {
  const text = await readKept(file())
  try {
    const parsed: unknown = JSON.parse(text ?? '[]')
    return Array.isArray(parsed) ? parsed.filter(isRecent) : []
  } catch {
    return []
  }
}

export const loadRecent = () =>
  readRecent().catch((error: unknown): RecentProject[] => {
    console.error('[gui] couldn’t read the recent projects', error)
    return []
  })

/** The last list `withChats` made: a new tab starts with it, then reads it again. */
let lastWithChats: RecentProject[] | null = null

export const recentSoFar = () => lastWithChats

/**
 * Real paths of recent projects (their chats are kept by those), where the disk gave another
 * than the saved one: a folder that's a link by now, or that an older Gui saved as one.
 */
const moved = new Map<string, string>()
let checking = false
const movedListeners = new Set<() => void>()

/** Runs `listener` when a project's chats turn out to be another folder's than `withChats` read. */
export function onRecentMoved(listener: () => void) {
  movedListeners.add(listener)
  return () => movedListeners.delete(listener)
}

/**
 * Looks up the projects' real paths, one at a time: on a network drive that doesn't answer,
 * each lookup holds one of Node's four file threads for good, and without those nothing opens.
 */
async function checkFolders(recent: RecentProject[]) {
  if (checking) return
  checking = true
  for (const { root } of recent) {
    const real = await canonical(root)
    if (real === (moved.get(root) ?? root)) continue
    moved.set(root, real)
    for (const listener of movedListeners) listener()
  }
  checking = false
}

/**
 * The list as the start screen shows it: with each project's last message, when it was last used
 * and its app's picture. Never waits for a project's own folder, which can be on a drive that
 * doesn't answer (`checkFolders`).
 */
export async function withChats(recent: RecentProject[]): Promise<RecentProject[]> {
  const shown = recent.slice(0, MAX_RECENT)
  await lastUsedRead()
  lastWithChats = await Promise.all(
    shown.map(async (project) => {
      const { root, openedAt } = project
      const [chat, picture] = await Promise.all([
        lastMessageAt(moved.get(root) ?? root),
        pictureUrl(root),
      ])
      // One from before Gui kept the time it was left: its last message says more than its opening.
      const usedAt = Math.max(openedAt || 0, chat?.at ?? 0, lastUsed(root))
      return { ...project, chat, picture, usedAt, open: isOpen(root) }
    }),
  )
  // After the list, so what this finds is never overwritten by it.
  void checkFolders(shown)
  return lastWithChats
}

export async function clearRecent() {
  await updateRecent(() => [])
  lastWithChats = []
  app.clearRecentDocuments()
}

export async function removeRecent(root: string) {
  const next = await updateRecent((recent) => recent.filter((project) => project.root !== root))
  app.clearRecentDocuments()
  for (const project of next.toReversed()) app.addRecentDocument(project.root)
  return next
}

/** `renamedFrom`: where the project was before; that row leads nowhere now. */
export async function addRecent(
  project: Omit<RecentProject, 'openedAt'>,
  renamedFrom: string | null = null,
) {
  await lastUsedRead()
  const usedAt = (p: RecentProject) => Math.max(p.openedAt || 0, lastUsed(p.root))
  const next = await updateRecent((recent) =>
    [
      { root: project.root, name: project.name, openedAt: Date.now() },
      // The one not used for the longest falls off, not the one opened first.
      ...recent
        .filter((p) => p.root !== project.root && p.root !== renamedFrom)
        .sort((a, b) => usedAt(b) - usedAt(a)),
    ].slice(0, MAX_RECENT),
  )
  app.addRecentDocument(project.root)
  return next
}

/**
 * Keeps `jpeg` as the picture of the project's app, in the last one's place. False when the project
 * is off the list by now, as one still open in a tab can be: then none is kept.
 */
export function keepPicture(root: string, jpeg: Buffer): Promise<boolean> {
  const task = pendingWrite.then(async () => {
    if (!(await readRecent()).some((project) => project.root === root)) return false
    await writePicture(root, jpeg)
    return true
  })
  pendingWrite = task.catch(() => undefined)
  return task
}

/**
 * Deletes the pictures of projects off the list that couldn't be deleted as they left it: once,
 * after Gui started. Only by a list that's whole. One that's missing, damaged or can't be read
 * doesn't say which projects are on it, so then every picture stays, and so does the list.
 */
export function tidyPictures(): Promise<void> {
  const task = pendingWrite.then(async () => {
    const text = await readKept(file())
    const list: unknown = text === null ? null : JSON.parse(text)
    if (Array.isArray(list) && list.every(isRecent)) await keepPictures(list.map((p) => p.root))
  })
  const settled = task.catch((error: unknown) =>
    console.error('[gui] couldn’t look for pictures of projects off the list', error),
  )
  pendingWrite = settled
  return settled
}
