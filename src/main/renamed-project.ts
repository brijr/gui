import { realpath, stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import { setAutoApprove } from './auto-approve'
import {
  filedUnder,
  folderId,
  type KnownFolder,
  knownFolders,
  saveKnownFolders,
} from './filed-under'
import { lookAtFolder } from './folder-lookup'
import { hasChats, isHistoryClaimed } from './history'
import { copyInstalls } from './install-state'
import { flushPrefsSync, getPrefs, prefsUnread, setPrefs } from './prefs'
import { waitForRetiredProject } from './project-handoff'
import { copyStartCommand } from './start-commands'
import { isTrusted } from './trust'
import { mainWorktreeRoot } from './worktree'

/** How many folders are remembered at one path. */
const MAX_IDS = 10
let queue: Promise<unknown> = Promise.resolve()

/**
 * As the project at `root` (a real path) opens, before anything of it is read: if its folder was
 * renamed or moved since Gui last saw it, it keeps its chats, undo, recordings, settings and
 * Ask. Gives the path it was at when that's no longer there, for the recent projects.
 *
 * With any doubt it's a new project, as it always was, and everything stays filed where it is.
 * But Ask goes along whenever this may be a folder that had it. What lets more happen without
 * asking doesn't: trust, names that are the project's own, Auto chosen for a worktree, and
 * commits after each turn.
 */
export function followProject(root: string): Promise<string | null> {
  const task = queue.then(() => follow(root))
  const settled = task.catch((error: unknown) => {
    console.error('[gui] couldn’t tell whether the project was renamed', error)
    return null
  })
  queue = settled
  return settled
}

async function follow(root: string): Promise<string | null> {
  const folders = knownFolders()
  // Unread settings can't say what asked, and everything asks until they can.
  if (!folders || prefsUnread()) return null
  const id = await folderId(root)
  const known = folders[root]
  if (!id || known?.ids[0] === id) return null

  const elsewhere = Object.entries(folders).filter(
    ([path, { ids }]) => path !== root && ids.includes(id),
  )
  // First, and on disk before anything says this folder has been seen here.
  if (elsewhere.some(hadAsk)) {
    setAutoApprove(root, false)
    if (!flushPrefsSync()) return null
  }

  const last = elsewhere.filter(([, { ids }]) => ids[0] === id).map(([path]) => path)
  let from: string | null = null
  if (!known && last.length === 1 && (await hasLeft(last[0], id, root))) {
    // Its tab is closing: the chat is saved first. Or still open: asked again the next time.
    await waitForRetiredProject(last[0])
    if (isHistoryClaimed(last[0]) || isHistoryClaimed(root)) return null
    if (!(await hasChats(root))) from = last[0]
  }
  if (from !== null) {
    // An app and a command chosen in Gui count as agreed to: only where the card asks first.
    const asks = !(await isTrusted(root))
    copySettings(from, root, asks)
    if (!flushPrefsSync()) return null
    if (asks) await copyStartCommand(from, root)
    await copyInstalls(from, root)
  }

  const main = mainWorktreeRoot(root)
  const filed = filedUnder(from ?? root)
  const seen: KnownFolder = {
    ids: [id, ...(known?.ids ?? []).filter((other) => other !== id)].slice(0, MAX_IDS),
    ...(filed === root ? {} : { filed }),
    ...(main ? { main } : {}),
  }
  // It's at one path at a time.
  const others = Object.entries(folders)
    .filter(([path]) => path !== from)
    .map(([path, was]) => [path, { ...was, ids: was.ids.filter((other) => other !== id) }])
  await saveKnownFolders({ ...Object.fromEntries(others), [root]: seen })
  return from !== null && (await realOrNull(from)) !== from ? from : null
}

/** The project at `path` was in Ask, by its own setting or its main checkout's. */
function hadAsk([path, { main }]: [string, KnownFolder]) {
  const { askRoots, autoRoots } = getPrefs()
  if (askRoots.includes(path)) return true
  return main !== undefined && askRoots.includes(main) && !autoRoots.includes(path)
}

/**
 * Whether the folder `id`, now at `root`, is no longer at `from`: nothing is there, or another
 * folder, or a link (also when only the letter case of its name changed). Both have to be on one
 * disk: a rename never leaves it, but a copy of a whole disk has the same ids.
 */
async function hasLeft(from: string, id: string, root: string) {
  if ((await lookAtFolder(from)) === 'silent') return false
  if ((await realOrNull(from)) === from && (await folderId(from)) === id) return false
  const { dev } = await stat(root)
  for (let folder = dirname(from); ; folder = dirname(folder)) {
    const around = await stat(folder).catch(ifMissing)
    if (around) return around.dev === dev
    if (folder === dirname(folder)) return false
  }
}

const realOrNull = (path: string) => realpath(path).catch(ifMissing)

/** Anything else that goes wrong doesn't mean there's nothing there. */
function ifMissing(error: NodeJS.ErrnoException) {
  if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null
  throw error
}

/** Where there's none for `to` yet. */
function copySettings(from: string, to: string, withApp: boolean) {
  const copied = <T>(saved: Record<string, T>) =>
    Object.hasOwn(saved, from) && !Object.hasOwn(saved, to)
      ? { ...saved, [to]: saved[from] }
      : saved
  const { apps, guides, previewTargets, projectCanvases } = getPrefs()
  setPrefs({
    apps: withApp ? copied(apps) : apps,
    guides: copied(guides),
    previewTargets: copied(previewTargets),
    projectCanvases: copied(projectCanvases),
  })
}
