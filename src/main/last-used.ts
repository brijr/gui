import { join } from 'node:path'
import { app } from 'electron'
import { MAX_LAST_USED } from '../shared/bounded'
import { readKept } from './atomic-file'
import { CoalescedFile, diskFile } from './coalesced-file'

/**
 * When each project and canvas was last in use, for the start screen to list the last one first:
 * the moment its tab closed, by itself or with its window or Gui. By a project's folder or a
 * canvas's id.
 */
const times = new Map<string, number>()
/** What's open now, and in how many tabs */
const open = new Map<string, Set<object>>()

/** What's open is noted this often as in use: when Gui crashes, that's how long ago it was left. */
const NOTE_MS = 5 * 60_000
let noting: NodeJS.Timeout | null = null

const file = () => join(app.getPath('userData'), 'last-used.json')
const saved = new CoalescedFile(
  () => JSON.stringify(Object.fromEntries(times), null, 2),
  diskFile(file),
  (error) => console.error('[gui] couldn’t save when projects were last used', error),
)

let reading: Promise<boolean> | null = null
let read = false

/** Resolves once `lastUsed` knows what's saved; false when that can't be read right now. */
export function lastUsedRead(): Promise<boolean> {
  reading ??= readKept(file()).then(
    (text) => {
      for (const [key, at] of parse(text)) if (!times.has(key)) times.set(key, at)
      read = true
      return true
    },
    (error: unknown) => {
      console.error('[gui] couldn’t read when projects were last used', error)
      reading = null
      return false
    },
  )
  return reading
}

/** The saved times; a damaged or hand-edited file can hold anything. */
function parse(text: string | null): [string, number][] {
  try {
    const parsed: unknown = JSON.parse(text ?? '{}')
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return []
    return Object.entries(parsed).filter(([, at]) => typeof at === 'number' && Number.isFinite(at))
  } catch {
    return []
  }
}

function save() {
  const newest = [...times].sort(([, a], [, b]) => b - a)
  for (const [key] of newest.slice(MAX_LAST_USED)) times.delete(key)
  // At once when it can be, as quitting may be next. Not before it's read, though: what it says of
  // the others would be lost.
  if (read) saved.changed()
  else void lastUsedRead().then((known) => known && saved.changed())
}

function noteOpen() {
  const now = Date.now()
  for (const key of open.keys()) times.set(key, now)
  save()
}

/** `key` is open in a tab from now on. Returns what to call once that's over. */
export function inUse(key: string, left: () => void): () => void {
  const tab = {}
  open.set(key, (open.get(key) ?? new Set()).add(tab))
  noteOpen()
  noting ??= setInterval(noteOpen, NOTE_MS).unref()
  return () => {
    const tabs = open.get(key)
    // Closed already, or taken off the list since.
    if (!tabs?.delete(tab)) return
    if (tabs.size === 0) open.delete(key)
    if (open.size === 0 && noting) {
      clearInterval(noting)
      noting = null
    }
    times.set(key, Date.now())
    save()
    left()
  }
}

export const isOpen = (key: string) => open.has(key)

/** When `key` was last in use: now while it's open, 0 when that isn't known. */
export const lastUsed = (key: string) => (open.has(key) ? Date.now() : (times.get(key) ?? 0))

/** Taken off the start screen: nothing of it is kept, and it isn't followed until it's opened again. */
export function forgetLastUsed(keys: readonly string[]) {
  for (const key of keys) {
    open.delete(key)
    times.delete(key)
  }
  save()
}

/** At quit, once the tabs are closed: nothing after this would finish a write. */
export function flushLastUsedSync() {
  if (read) saved.flushSync()
}
