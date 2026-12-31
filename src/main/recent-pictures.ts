import { createHash } from 'node:crypto'
import { readdir, readFile, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { app } from 'electron'
import { MAX_RECENT_PICTURE_BYTES } from '../shared/bounded'
import { writeFileAtomic } from './atomic-file'

/**
 * A small picture of each recent project's app as it was left (app-picture.ts), for its tile on
 * the start screen. They stay here, in Gui's data on this computer: one per project on the list
 * (recent.ts), each named for its folder without saying which.
 */
const picturesDir = () => join(app.getPath('userData'), 'project-pictures')
const nameOf = (root: string) => createHash('sha256').update(root).digest('hex').slice(0, 32)
const fileOf = (name: string) => join(picturesDir(), `${name}.jpg`)

/** The host its pictures have in `gui-thumb://` addresses, which no canvas's id can be. */
export const PICTURES_HOST = 'project'

/** Where the start screen loads a project's picture from, another address for each new one. */
export async function pictureUrl(root: string): Promise<string | undefined> {
  const name = nameOf(root)
  const info = await stat(fileOf(name)).catch(() => null)
  return info?.size
    ? `gui-thumb://${PICTURES_HOST}/${name}?v=${Math.round(info.mtimeMs)}`
    : undefined
}

/** The picture at a `pictureUrl`'s path; null for a name no picture has. */
export function readPicture(name: string): Promise<Buffer> | null {
  return /^[0-9a-f]{32}$/.test(name) ? readFile(fileOf(name)) : null
}

/** In the last one's place, unless it's bigger than any should be. */
export async function writePicture(root: string, jpeg: Buffer) {
  if (jpeg.length === 0 || jpeg.length > MAX_RECENT_PICTURE_BYTES) return
  await writeFileAtomic(fileOf(nameOf(root)), jpeg)
}

/** Another program can hold a file for a moment: the waits before each new try, 150 ms in all. */
const DELETE_DELAYS_MS = [10, 20, 40, 80]

async function deletePicture(file: string) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await rm(file, { force: true })
    } catch (error) {
      const delay = DELETE_DELAYS_MS[attempt]
      if (delay === undefined) throw error
      await new Promise((resolve) => setTimeout(resolve, delay))
    }
  }
}

/** Deletes every picture but those of the projects in `roots`; throws when one couldn't be. */
export async function keepPictures(roots: readonly string[]) {
  const kept = new Set(roots.map((root) => `${nameOf(root)}.jpg`))
  const files = await readdir(picturesDir(), { withFileTypes: true }).catch(() => [])
  // Every try is over before this is: a later one could delete the picture of a project that's back.
  const tries = await Promise.allSettled(
    files
      .filter((entry) => entry.isFile() && !kept.has(entry.name))
      .map((entry) => deletePicture(join(picturesDir(), entry.name))),
  )
  const failed = tries.find((each) => each.status === 'rejected')
  if (failed) throw failed.reason
}
