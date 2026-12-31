import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type ReplaceFileOptions, writeFileAtomic } from '../src/main/atomic-file'
import {
  BoardMutations,
  leadsOutside,
  ManifestFile,
  openManifest,
} from '../src/main/board-persistence'
import { type BoardManifest, cleanName, frameId, sectionId } from '../src/shared/board'
import { CAN_SYMLINK_FILES, linkDir } from './symlinks'

const manifest = (name: string): BoardManifest => ({
  version: 1,
  name,
  createdAt: 0,
  frames: [],
  sections: [],
  camera: null,
})

function deferred() {
  let resolve!: () => void
  let reject!: (error: Error) => void
  const promise = new Promise<void>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}

/** A canvas's file in a folder of its own, written as Gui does. */
async function withFile(run: (file: ManifestFile, path: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'gui-manifest-file-'))
  const path = join(root, 'canvas.json')
  const write = (manifest: BoardManifest, options: ReplaceFileOptions) =>
    writeFileAtomic(path, JSON.stringify(manifest), options)
  try {
    await run(new ManifestFile(root, write), path)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}
const frame = { id: 'a', name: 'A', x: 1, y: 2, width: 400, height: 300 }

test('Gui’s own file is its own whatever order its fields were made in', () =>
  withFile(async (file) => {
    const { x, y, ...rest } = frame
    const made = { ...manifest('Mine'), frames: [{ ...rest, y, x }] }
    expect(await file.save(made)).toBe(true)
    expect(await file.read()).toBe(null)
    expect(file.holds({ ...manifest('Mine'), frames: [frame] })).toBe(true)
    expect(file.holds({ ...manifest('Mine'), frames: [{ ...frame, x: 3 }] })).toBe(false)
  }))

test('whatever a frame, a section and a canvas are called, Gui reads back what it saved', () =>
  withFile(async (file) => {
    const letters = ['x', ' ', '-', 'é', '👩‍👩‍👧', '\n']
    const names = letters.flatMap((letter) =>
      [1, 39, 63, 64, 79, 80].map((at) => `${'a'.repeat(at)}${letter}${'b'.repeat(90)}`),
    )
    const [frames, sections] = [new Set<string>(), new Set<string>()]
    for (const given of [...names, ...names]) {
      const name = cleanName(given) ?? ''
      const id = frameId(name, frames)
      frames.add(id)
      const section = { id: sectionId(name, sections), name, frames: [id] }
      sections.add(section.id)
      const made = { ...manifest(name), frames: [{ ...frame, id, name }], sections: [section] }
      expect(await file.save(made)).toBe(true)
      expect(await file.read()).toBe(null)
    }
  }))

test('nothing is saved over what someone else wrote until it has been read', () =>
  withFile(async (file, path) => {
    expect(await file.save(manifest('Mine'))).toBe(true)
    const theirs = JSON.stringify(manifest('Theirs'))
    await writeFile(path, theirs)
    expect(await file.save(manifest('Mine, changed'))).toBe(false)
    expect(await readFile(path, 'utf8')).toBe(theirs)
    const read = await file.read()
    expect(read?.name).toBe('Theirs')
    if (read) file.observe(read)
    expect(file.holds(manifest('Theirs'))).toBe(true)
    expect(await file.save(manifest('Both'))).toBe(true)
    expect(JSON.parse(await readFile(path, 'utf8')).name).toBe('Both')
    expect((await readdir(join(path, '..'))).length).toBe(1)
  }))

test('a failed save is still to be made, and one gone or broken is known as that', () =>
  withFile(async (file, path) => {
    let fails = true
    const failing = new ManifestFile(join(path, '..'), async (manifest) => {
      if (fails) throw new Error('Disk failed')
      await writeFile(path, JSON.stringify(manifest))
    })
    await expect(failing.save(manifest('Mine'))).rejects.toThrow('Disk failed')
    expect(failing.holds(manifest('Mine'))).toBe(false)
    fails = false
    expect(await failing.save(manifest('Mine'))).toBe(true)
    expect(failing.holds(manifest('Mine'))).toBe(true)

    await rm(path)
    expect(await file.save(manifest('Mine'))).toBe(true)
    await writeFile(path, '{ "frames": [')
    expect(await file.read()).toBe(null)
    expect(file.holds(manifest('Mine'))).toBe(false)
    expect(await file.save(manifest('Mine'))).toBe(true)
    expect(file.holds(manifest('Mine'))).toBe(true)
    await rm(path)
    expect(await file.read()).toBe(null)
    expect(file.gone).toBe(true)
  }))

test('closing mutations waits for accepted work and one failure does not poison the lane', async () => {
  const mutations = new BoardMutations()
  const gate = deferred()
  const events: string[] = []
  const failed = mutations.run(async () => {
    events.push('first')
    await gate.promise
    throw new Error('First failed')
  })
  const second = mutations.run(async () => {
    events.push('second')
  })
  const closing = mutations.close()
  let completed = false
  void closing.then(() => {
    completed = true
  })
  await expect(mutations.run(async () => undefined)).rejects.toThrow('Canvas closed')
  expect(events).toEqual(['first'])
  expect(completed).toBe(false)
  gate.resolve()
  await failed.catch(() => undefined)
  await second
  await closing
  expect(events).toEqual(['first', 'second'])
  expect(completed).toBe(true)
})

test('a canvas.json that cannot be read is set aside at open, and a missing one is a new canvas', async () => {
  const root = await mkdtemp(join(tmpdir(), 'gui-open-manifest-'))
  const warn = console.warn
  const warned: string[] = []
  console.warn = (...args: unknown[]) => warned.push(args.map(String).join(' '))
  try {
    expect(await openManifest(root, 'New')).toMatchObject({ name: 'New', frames: [] })
    expect(await readdir(root)).toEqual([])
    const good = {
      ...manifest('Saved'),
      frames: [{ id: 'a', name: 'A', x: 1, y: 2, width: 400, height: 300 }],
    }
    await writeFile(join(root, 'canvas.json'), JSON.stringify(good))
    expect(await openManifest(root)).toEqual(good)
    expect(warned).toEqual([])
    for (const broken of ['{ "frames": [', '{"name":"No frames"}', '[]']) {
      await writeFile(join(root, 'canvas.json'), broken)
      expect((await openManifest(root, 'Rebuilt')).frames).toEqual([])
      const aside = (await readdir(root)).filter((file) => file.startsWith('canvas.json.broken-'))
      expect(aside).toHaveLength(1)
      expect(await readFile(join(root, aside[0]), 'utf8')).toBe(broken)
      expect((await readdir(root)).includes('canvas.json')).toBe(false)
      await rm(join(root, aside[0]))
    }
    expect(warned).toHaveLength(3)
  } finally {
    console.warn = warn
    await rm(root, { recursive: true, force: true })
  }
})

test('only a link that leads out of the canvas counts as outside it', async () => {
  const base = await mkdtemp(join(tmpdir(), 'gui-canvas-links-'))
  try {
    const root = join(base, 'canvas')
    await mkdir(join(root, 'frames'), { recursive: true })
    await mkdir(join(base, 'canvas-2'))
    await writeFile(join(root, 'frames', 'page.html'), '')
    expect(await leadsOutside(root, 'frames')).toBe(false)
    expect(await leadsOutside(root, 'frames', 'page.html')).toBe(false)
    expect(await leadsOutside(root, 'not-there', 'page.html')).toBe(false)
    // The canvas itself may be behind a link.
    await linkDir('canvas', join(base, 'link'))
    expect(await leadsOutside(join(base, 'link'), 'frames', 'page.html')).toBe(false)
    await linkDir('frames', join(root, 'inside'))
    expect(await leadsOutside(root, 'inside', 'page.html')).toBe(false)
    // A folder whose name only starts like the canvas's is outside it.
    await linkDir('../canvas-2', join(root, 'next-to-it'))
    expect(await leadsOutside(root, 'next-to-it')).toBe(true)
    expect(await leadsOutside(root, 'next-to-it', 'page.html')).toBe(true)
    // By way of a link inside the canvas
    await linkDir('next-to-it', join(root, 'two-steps'))
    expect(await leadsOutside(root, 'two-steps')).toBe(true)
    await linkDir('..', join(root, 'above'))
    expect(await leadsOutside(root, 'above')).toBe(true)
    if (CAN_SYMLINK_FILES) {
      await symlink('../../canvas-2/none.html', join(root, 'frames', 'dangling.html'))
      expect(await leadsOutside(root, 'frames', 'dangling.html')).toBe(true)
    }
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})
