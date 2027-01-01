import { randomBytes } from 'node:crypto'
import { link, lstat, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { aFewAtOnce, leadsOutside } from './board-persistence'

/** Hidden, so it's never served, nor taken for a frame or a file pages use (`isBoardAsset`) */
const PAGE_TEMP = /^\.gui-[0-9a-f]{12}\.tmp$/
/** Older than any that's still being used: putting a whole canvas back takes seconds. */
export const PAGE_TEMP_MS = 10 * 60_000

/**
 * Writes `pages`, by their frame's id, into `folder`, and says each that's there. They go to temp
 * files first: a full disk is found out before any page is there, and ending Gui leaves none cut off.
 */
export async function putPages(
  folder: string,
  pages: Readonly<Record<string, string>>,
  put: (id: string) => void,
) {
  const all = Object.entries(pages).map(([id, html]) => {
    const temp = join(folder, `.gui-${randomBytes(6).toString('hex')}.tmp`)
    return { id, html, temp, path: join(folder, `${id}.html`) }
  })
  try {
    await aFewAtOnce(all, ({ temp, html }) => writeFile(temp, html, { flag: 'wx' }))
    // One by one: links made together in a folder wait for each other on Windows.
    for (const { id, html, temp, path } of all) {
      await place(temp, path, html)
      put(id)
    }
  } finally {
    await aFewAtOnce(all, ({ temp }) => rm(temp, { force: true }).catch(() => undefined))
  }
}

/** A page someone else has written there by now stays. A link is replaced, never written through. */
async function place(temp: string, path: string, html: string): Promise<void> {
  try {
    await link(temp, path)
  } catch {
    const there = await lstat(path).catch(() => null)
    if (there) {
      if (!there.isSymbolicLink() && (await readFile(path, 'utf8')) !== html) return
      // The same page, maybe as `A.html` for `a.html`: a new file has the right name.
      await rm(path, { force: true })
      return place(temp, path, html)
    }
    // A disk without hard links (exFAT, some network drives): straight into place, in its temp's room.
    await rm(temp, { force: true })
    await writeFile(path, html, { flag: 'wx' })
  }
}

/** Deletes what ending Gui in the middle of `putPages` left in `folder`, but not another Gui's. */
export async function sweepPageTemps(root: string, folder: string) {
  if (await leadsOutside(root, folder)) return
  const names = await readdir(join(root, folder)).catch(() => [] as string[])
  for (const name of names.filter((name) => PAGE_TEMP.test(name))) {
    const path = join(root, folder, name)
    const info = await lstat(path).catch(() => null)
    if (info && Date.now() - info.mtimeMs > PAGE_TEMP_MS)
      await rm(path, { force: true }).catch(() => undefined)
  }
}
