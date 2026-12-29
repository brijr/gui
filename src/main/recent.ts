import { join } from 'node:path'
import { app } from 'electron'
import type { RecentProject } from '../shared/types'
import { readKept, writeFileAtomic } from './atomic-file'
import { lastMessageAt } from './history'
import { canonical } from './root-store'

const MAX_RECENT = 12
const file = () => join(app.getPath('userData'), 'recent-projects.json')
let pendingWrite: Promise<unknown> = Promise.resolve()

function updateRecent(update: (recent: RecentProject[]) => RecentProject[]) {
  const task = pendingWrite.then(async () => {
    const next = update(await readRecent())
    await writeFileAtomic(file(), JSON.stringify(next, null, 2))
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
 * The list with each project's last message, for the start screen's recent chats. Never waits
 * for a project's own folder, which can be on a drive that doesn't answer (`checkFolders`).
 */
export async function withChats(recent: RecentProject[]): Promise<RecentProject[]> {
  const shown = recent.slice(0, MAX_RECENT)
  lastWithChats = await Promise.all(
    shown.map(async (project) => ({
      ...project,
      chat: await lastMessageAt(moved.get(project.root) ?? project.root),
    })),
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
  const next = await updateRecent((recent) =>
    [
      { root: project.root, name: project.name, openedAt: Date.now() },
      ...recent.filter((p) => p.root !== project.root && p.root !== renamedFrom),
    ].slice(0, MAX_RECENT),
  )
  app.addRecentDocument(project.root)
  return next
}
