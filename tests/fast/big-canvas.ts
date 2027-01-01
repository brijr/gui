// Isolated process: the canvas is real, its files too; only Electron's pictures are stand-ins.
import { mock } from 'bun:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeFileAtomic } from '../../src/main/atomic-file'
import {
  type BoardFrameLayout,
  type BoardManifest,
  MAX_FRAMES,
  setFrameLimitForDevelopment,
} from '../../src/shared/board'
import { boardNews } from '../../src/shared/board-feed'
import type { BoardState } from '../../src/shared/types'

const base = await fs.mkdtemp(join(tmpdir(), 'gui-big-canvas-test-'))
const picture = {
  getSize: () => ({ width: 400, height: 300 }),
  toJPEG: () => Buffer.from('jpeg'),
  resize: () => picture,
}
/** The frames whose picture was made */
const pictured: string[] = []
let saves = 0
/** How many frames each save had */
const held: number[] = []
mock.module('../../src/main/board', () => ({
  writeManifest: (root: string, manifest: BoardManifest) => {
    saves++
    held.push(manifest.frames.length)
    return writeFileAtomic(join(root, 'canvas.json'), JSON.stringify(manifest))
  },
  thumbsDir: (id: string) => join(base, 'thumbs', id),
  thumbsUrl: (id: string) => `gui-thumb://${id}`,
}))
mock.module('../../src/main/board-capture-renderer', () => ({
  OffscreenBoardRenderer: class {
    render = async ({ id }: BoardFrameLayout) => {
      pictured.push(id)
      return picture
    }
    dispose() {}
  },
}))
const { BoardSession } = await import('../../src/main/board-session')

const layout = (count: number): BoardFrameLayout[] =>
  Array.from({ length: count }, (_, i) => ({
    id: `frame-${i}`,
    name: `Frame ${i}`,
    x: (i % 10) * 480,
    y: Math.floor(i / 10) * 380,
    width: 400,
    height: 300,
  }))

/** A canvas in a folder of its own, as it is on disk before Gui opens it. */
async function canvas(id: string, frames: BoardFrameLayout[]) {
  const root = join(base, id)
  await fs.mkdir(join(root, 'frames'), { recursive: true })
  await Promise.all(
    frames.map((frame) =>
      fs.writeFile(join(root, 'frames', `${frame.id}.html`), `<h1>${frame.name}</h1>`),
    ),
  )
  const manifest: BoardManifest = {
    version: 1,
    name: 'Canvas',
    createdAt: 1,
    frames,
    sections: [{ id: 'all', name: 'All', frames: frames.map((frame) => frame.id) }],
    camera: null,
  }
  await fs.writeFile(join(root, 'canvas.json'), JSON.stringify(manifest))
  return new BoardSession(root, id)
}

async function until(condition: () => boolean) {
  const caller = new Error().stack
  const end = Date.now() + 5000
  while (!condition()) {
    assert.ok(Date.now() < end, `The canvas did not settle:\n${caller}`)
    await new Promise((done) => setTimeout(done, 1))
  }
}

try {
  // What the window is sent for each thumbnail made: the frame it's of, however many there are.
  const largest = async (count: number) => {
    const board = await canvas(`captures-${count}`, layout(count))
    const messages: number[] = []
    let sent: BoardState | null = null
    board.on('change', () => {
      const state = board.state()
      if (sent) messages.push(JSON.stringify(boardNews(sent, state)).length)
      sent = state
    })
    await board.open()
    board.select(board.frames.map((frame) => frame.id))
    messages.length = 0
    await until(() => board.state().frames.every((frame) => frame.captured))
    assert.ok(messages.length >= count - 2, 'Each thumbnail is told as it comes')
    await board.dispose()
    return Math.max(...messages)
  }
  const [few, all] = [await largest(12), await largest(60)]
  assert.ok(all < few + 16, `A thumbnail's message grew from ${few} to ${all} with more frames`)

  // Copies of many frames are one change: saved once, told once, and one ⌘Z takes them back.
  const copies = await canvas('copies', layout(25))
  await copies.open()
  await until(() => copies.state().frames.every((frame) => frame.captured))
  saves = 0
  let told = 0
  const count = () => {
    told++
  }
  copies.on('change', count)
  const made = await copies.duplicate(copies.frames.map((frame) => frame.id))
  copies.off('change', count)
  assert.equal(made.length, 25)
  assert.deepEqual([saves, told], [1, 1])
  assert.deepEqual(
    [...copies.selected],
    made.map((frame) => frame.id),
  )
  assert.equal(copies.sections[0].frames.length, 50, 'Copies join their originals’ section')
  assert.equal(await copies.undo(), true)
  assert.equal(copies.frames.length, 25)
  assert.equal(await copies.redo(), true)
  assert.equal(copies.frames.length, 50)
  assert.equal(
    await fs.readFile(copies.framePath(made[24].id), 'utf8'),
    '<h1>Frame 24</h1>',
    'A page taken back comes back as it was',
  )
  // Of many more, some are saved on the way: a crash leaves few pages without name and place.
  held.length = 0
  await copies.duplicate(copies.frames.map((frame) => frame.id))
  await copies.duplicate(copies.frames.slice(0, 30).map((frame) => frame.id))
  assert.deepEqual(held, [75, 100, 125, 130])
  // One that fails after that takes them all back, in what's saved too.
  const failing = copies as unknown as { writeFrame(spec: { name: string }): Promise<unknown> }
  const { writeFrame } = failing
  let written = 0
  failing.writeFrame = function (...args) {
    if (++written > 40) throw new Error('The disk is full')
    return writeFrame.apply(this, args)
  }
  await assert.rejects(copies.duplicate(copies.frames.map((frame) => frame.id)), /disk is full/)
  failing.writeFrame = writeFrame
  assert.equal(copies.frames.length, 130)
  const kept = JSON.parse(await fs.readFile(join(base, 'copies', 'canvas.json'), 'utf8'))
  assert.equal(kept.frames.length, 130)
  assert.equal((await fs.readdir(join(base, 'copies', 'frames'))).length, 130)
  await copies.dispose()

  // Deleted and brought back, or away with their git branch for a while: no picture is made again,
  // but of a page that's another now.
  const back = await canvas('back', layout(40))
  const drawn = () => until(() => back.state().frames.every((frame) => frame.captured))
  await back.open()
  await drawn()
  pictured.length = 0
  await back.remove(back.frames.slice(5).map((frame) => frame.id))
  assert.equal(await back.undo(), true)
  await drawn()
  assert.equal(await back.redo(), true)
  assert.equal(await back.undo(), true)
  await drawn()
  const branch = ['frame-7', 'frame-8', 'frame-9'].map((id) => back.framePath(id))
  const pages = await Promise.all(branch.map((path) => fs.readFile(path)))
  await Promise.all(branch.map((path) => fs.rm(path)))
  await until(() => back.frames.length === 37)
  // A shared file comes with them, as in a checkout: none of them uses it.
  await fs.writeFile(join(base, 'back', 'notes.txt'), 'Of the other branch')
  await Promise.all(
    branch.map((path, i) => fs.writeFile(path, i === 1 ? '<h1>Changed</h1>' : pages[i])),
  )
  await until(() => back.frames.length === 40)
  await drawn()
  // Once the watcher has told of them all too.
  await new Promise((done) => setTimeout(done, 600))
  assert.deepEqual(new Set(pictured), new Set(['frame-8']))
  await back.dispose()

  // Pages past a full canvas aren't each a reason to read its whole folder again.
  setFrameLimitForDevelopment(10)
  const full = await canvas('full', layout(10))
  await full.open()
  await until(() => full.state().frames.every((frame) => frame.captured))
  const watched = full as unknown as { resync(): Promise<void>; onFrameFile(id: string): unknown }
  const [resync, onFrameFile] = [watched.resync, watched.onFrameFile]
  let [reads, heard] = [0, 0]
  watched.resync = () => {
    reads++
    return resync.call(full)
  }
  watched.onFrameFile = async (id) => {
    await onFrameFile.call(full, id)
    heard++
  }
  for (let i = 0; i < 40; i++) await fs.writeFile(full.framePath(`more-${i}`), 'More')
  await until(() => heard >= 40)
  assert.ok(reads < 5, `The folder was read ${reads} times`)
  assert.equal(full.frames.length, 10)
  await full.dispose()

  // A Gui from before canvases held more than 60 frames opens one, and saves what it knows of it.
  // Here again, every frame is where it was, under its name and in its section.
  setFrameLimitForDevelopment(100)
  const before = layout(90)
  await (await canvas('older', before)).dispose()
  const root = join(base, 'older')
  const layouts = join(base, 'layouts', 'older.json')
  const sectioned = JSON.parse(await fs.readFile(join(root, 'canvas.json'), 'utf8'))
  const ids = before.map((frame) => frame.id)
  sectioned.sections = [
    { id: 'first', name: 'First', frames: ids.slice(0, 50) },
    { id: 'rest', name: 'Rest', frames: ids.slice(50, 70) },
    { id: 'last', name: 'Last', frames: ids.slice(70) },
  ]
  await fs.writeFile(join(root, 'canvas.json'), JSON.stringify(sectioned))
  const reopened = async (run: (board: InstanceType<typeof BoardSession>) => unknown) => {
    const board = new BoardSession(root, 'older', { layouts })
    await board.open()
    await run(board)
    await board.dispose()
  }
  await reopened((board) => assert.equal(board.frames.length, 90))
  setFrameLimitForDevelopment(60)
  const older = new BoardSession(root, 'older')
  await older.open()
  assert.equal(older.frames.length, 60)
  await older.arrange([{ ...before[3], y: -900 }])
  await older.dispose()
  setFrameLimitForDevelopment(100)
  const cut = JSON.parse(await fs.readFile(join(root, 'canvas.json'), 'utf8'))
  assert.equal(cut.frames.length, 60, 'The older Gui saved only what it holds')
  await reopened(async (board) => {
    assert.deepEqual(
      board.frames,
      before.map((frame, i) => (i === 3 ? { ...frame, y: -900 } : frame)),
    )
    assert.deepEqual(board.sections, sectioned.sections)
    // Where the whole of it shows, farther out than a small canvas goes.
    board.setCamera({ x: 0, y: 0, zoom: 0.02 })
    // One deleted for good isn't put back with a page made later under its name.
    await board.remove([ids[80]])
  })
  await reopened((board) => assert.equal(board.state().camera?.zoom, 0.02))
  await fs.writeFile(join(root, 'frames', `${ids[80]}.html`), 'Another')
  await reopened((board) => {
    assert.notEqual(board.frame(ids[80])?.y, before[80].y)
    return board.remove(ids.slice(40))
  })
  // At a size every Gui holds, nothing is kept beside canvas.json.
  await reopened(() => undefined)
  await assert.rejects(fs.stat(layouts), { code: 'ENOENT' })
  setFrameLimitForDevelopment(MAX_FRAMES)

  console.log('A canvas of many frames passed.')
} finally {
  await fs.rm(base, { recursive: true, force: true })
}
