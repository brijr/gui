import { realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { app } from 'electron'
import { readKept, writeFileAtomic } from './atomic-file'

export const isStrings = (value: unknown): value is Record<string, string> =>
  !!value &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  Object.values(value).every((text) => typeof text === 'string')

/** Project roots use their real path, even when opened through a symlink. */
export const canonical = (root: string) => realpath(root).catch(() => root)

/**
 * Gui's per-project records, changed one at a time so none is lost. For `load` a file that's
 * damaged or can't be read holds nothing. `known` gives null for it, for who must tell that from
 * nothing kept. `update` throws while it can't be read, rather than keep the new entry alone.
 */
export function rootStore<T, List extends boolean = false>(
  fileName: string,
  isValue: (value: unknown) => value is T,
  list?: List,
) {
  const file = () => join(app.getPath('userData'), fileName)
  type Saved = List extends true ? T[] : Record<string, T>
  const empty = () => (list ? [] : {}) as Saved
  function parse(text: string): Saved | null {
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      return null
    }
    if (list) return Array.isArray(parsed) ? (parsed.filter(isValue) as Saved) : null
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return Object.fromEntries(
      Object.entries(parsed).filter((entry): entry is [string, T] => isValue(entry[1])),
    ) as Saved
  }
  async function read(): Promise<Saved | null> {
    const text = await readKept(file())
    return text === null ? empty() : parse(text)
  }
  const known = () =>
    read().catch((error: unknown) => {
      console.error(`[gui] couldn’t read ${fileName}`, error)
      return null
    })
  const load = async () => (await known()) ?? empty()
  let pending: Promise<unknown> = Promise.resolve()
  function update(change: (saved: Saved) => Saved | Promise<Saved>) {
    const task = pending.then(async () => {
      const saved = (await read()) ?? empty()
      const next = await change(saved)
      if (next !== saved) await writeFileAtomic(file(), JSON.stringify(next, null, 2))
    })
    pending = task.catch(() => undefined)
    return task
  }
  /** What's kept for the project at `from` is also for `to`, unless there's something already. */
  const copy = (from: string, to: string) =>
    update((saved) => {
      const entries = saved as Record<string, T>
      if (!Object.hasOwn(entries, from) || Object.hasOwn(entries, to)) return saved
      return { ...entries, [to]: entries[from] } as Saved
    })
  return { load, known, update, copy }
}
