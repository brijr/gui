import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PAGE_TEMP_MS, putPages, sweepPageTemps } from '../src/main/board-pages'
import { linkDir } from './symlinks'

/** A canvas's folder, its frames folder, and a page in that by its name. */
async function withPages(
  run: (root: string, folder: string, at: (name: string) => string) => Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), 'gui-pages-'))
  const folder = join(root, 'frames')
  await mkdir(folder)
  try {
    await run(root, folder, (name) => join(folder, name))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

test('pages are put back as files like any other, and nothing else is left', () =>
  withPages(async (_, folder, at) => {
    const ids = Array.from({ length: 20 }, (_, i) => `page-${i}`)
    const put: string[] = []
    await writeFile(at('plain.html'), 'Plain')
    await putPages(folder, Object.fromEntries(ids.map((id) => [id, `Text of ${id}`])), (id) => {
      put.push(id)
    })
    expect(put).toEqual(ids)
    expect((await readdir(folder)).sort()).toEqual(
      [...ids, 'plain'].map((id) => `${id}.html`).sort(),
    )
    for (const id of ids) expect(await readFile(at(`${id}.html`), 'utf8')).toBe(`Text of ${id}`)
    const [page, plain] = await Promise.all([stat(at('page-0.html')), stat(at('plain.html'))])
    expect([page.mode, page.nlink]).toEqual([plain.mode, 1])
  }))

test('only old temp files of pages are swept, and not through a link', () =>
  withPages(async (root, folder, at) => {
    const [old, young] = ['.gui-0123456789ab.tmp', '.gui-ba9876543210.tmp']
    const kept = ['.gui-notes.tmp', '.gui-0123456789ab.html', 'gui-0123456789ab.tmp', 'a.html']
    const before = new Date(Date.now() - PAGE_TEMP_MS - 1000)
    for (const name of [...kept, old]) {
      await writeFile(at(name), name)
      await utimes(at(name), before, before)
    }
    // Another Gui may be about to put it in its place.
    await writeFile(at(young), 'Young')
    const canvas = join(root, 'canvas')
    await mkdir(canvas)
    await linkDir('../frames', join(canvas, 'frames'))
    await sweepPageTemps(canvas, 'frames')
    expect(await readdir(folder)).toContain(old)
    await sweepPageTemps(root, 'frames')
    expect((await readdir(folder)).sort()).toEqual([...kept, young].sort())
    await sweepPageTemps(root, 'missing')
  }))
