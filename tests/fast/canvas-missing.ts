// Isolated process: real folders, with frames whose page is missing on a canvas open in Gui.
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import { join } from 'node:path'
import { MAX_FRAMES } from '../../src/shared/board'
import { type Board, base, canvasAt, layout, section, until, wait } from '../canvas-on-disk'

const phone = { width: 390, height: 844 }

/** Nowhere to be seen, and nothing done to the others touches it: it's all there once its page is. */
async function outOfSight() {
  const canvas = canvasAt('out-of-sight')
  const [a, b, c] = layout(3)
  const [pair, alone] = [section('pair', [a, b]), section('alone', [c])]
  await canvas.pages([a, b, c])
  await canvas.save([a, b, c], [pair, alone])
  await canvas.open(async (board) => {
    const go = async (...frames: (typeof a)[]) => {
      await Promise.all(frames.map(({ id }) => fs.rm(canvas.page(id))))
      await until(() => frames.every(({ id }) => !board.has(id)))
    }
    const come = async (...frames: (typeof a)[]) => {
      await canvas.pages(frames)
      await until(() => frames.every(({ id }) => board.has(id)))
    }
    board.select([b.id, c.id])
    const before = await fs.readFile(canvas.file, 'utf8')
    await go(b, c)
    assert.deepEqual(board.selected, [])
    assert.deepEqual(board.state().frames.length, 1)
    assert.deepEqual(board.state().sections, [{ ...pair, frames: [a.id] }])
    assert.equal(await fs.readFile(canvas.file, 'utf8'), before)
    await board.arrange([{ id: b.id, x: 1 }])
    // A new frame of its name is another. Dragged about, or put in a new section, those there leave
    // it in its own; and a section that's deleted is gone for it too.
    const made = await board.create({ name: b.id, ...phone })
    assert.equal(made.id, `${b.id}-2`)
    await board.arrange([{ id: a.id, x: 90_000 }], true)
    assert.deepEqual(board.sections, [{ ...pair, frames: [a.id] }])
    const other = await board.addSection([a.id, made.id], 'Other')
    assert.ok(other)
    assert.deepEqual(board.sections, [other])
    await come(b, c)
    assert.deepEqual([board.frame(b.id), board.frame(c.id)], [b, c])
    assert.deepEqual(board.sections, [{ ...pair, frames: [b.id] }, alone, other])
    await go(b)
    await board.updateSection(other.id, { frames: [a.id] })
    await board.removeSection(alone.id)
    // What the user did before doesn't end with a page that goes, or one that comes.
    await board.remove([a.id])
    await fs.writeFile(canvas.page('found'), 'Found')
    await until(() => board.has('found'))
    await come(b)
    assert.equal(await board.undo(), true)
    assert.ok(board.has(a.id) && board.has(b.id) && board.has('found'))
  })
}

/** A page without a frame is no reason to save canvas.json, and gone again leaves nothing in it. */
async function found() {
  const canvas = canvasAt('found')
  const all = layout(3)
  await canvas.pages(all)
  await canvas.save(all)
  await canvas.open(async (board) => {
    const text = await fs.readFile(canvas.file, 'utf8')
    await fs.writeFile(canvas.page('brief'), 'Brief')
    await fs.writeFile(canvas.page('moved'), 'Moved')
    await until(() => board.has('brief') && board.has('moved'))
    await wait(100)
    assert.equal(await fs.readFile(canvas.file, 'utf8'), text)
    await fs.rm(canvas.page('brief'))
    await until(() => !board.has('brief'))
    // Until someone does something with it
    await board.arrange([{ id: 'moved', x: 5, y: 6 }])
    await until(async () => (await canvas.saved()).frames.length === 4)
    assert.equal((await canvas.saved()).frames[3].x, 5)
    // Or the turn that wrote it ends
    await fs.writeFile(canvas.page('kept'), 'Kept')
    await board.save()
    assert.equal((await canvas.saved()).frames[4].id, 'kept')
    // Nor does taking back what the user did before it came bring back one that's gone.
    await board.rename('kept', 'Named')
    await fs.writeFile(canvas.page('brief'), 'Brief')
    await until(() => board.has('brief'))
    await fs.rm(canvas.page('brief'))
    await until(() => !board.has('brief'))
    assert.equal(await board.undo(), true)
    assert.ok(!board.has('brief'))
    assert.ok(!(await fs.readFile(canvas.file, 'utf8')).includes('brief'))
  })
}

/** A canvas full of frames without a page still has room: they make it. */
async function full() {
  const canvas = canvasAt('full')
  const all = layout(MAX_FRAMES)
  await canvas.pages(all)
  await canvas.save(all)
  const add = (board: Board, i: number) => board.create({ name: `Added ${i}`, ...phone })
  await canvas.open(async (board) => {
    for (const { id } of all.slice(0, 5)) await fs.rm(canvas.page(id))
    await until(() => board.frames.length === MAX_FRAMES - 5)
    for (let i = 0; i < 2; i++) await add(board, i)
    assert.deepEqual((await canvas.saved()).frames, [...all.slice(2), ...board.frames.slice(-2)])
    for (let i = 2; i < 5; i++) await add(board, i)
    await assert.rejects(add(board, 5), /holds up to/)
    assert.deepEqual((await canvas.saved()).frames, board.frames)
  })
}

/** Deleted in Gui, a frame is forgotten at once: a crash right after doesn't bring its place back. */
async function crash() {
  const canvas = canvasAt('crash')
  const all = layout(90)
  await canvas.pages(all)
  await canvas.save(all)
  await canvas.open(() => undefined)
  const remembered = join(base, 'layouts', 'crash.json')
  await canvas.open(async (board) => {
    await board.remove([all[80].id])
    assert.ok(!(await fs.readFile(remembered, 'utf8')).includes(all[80].id))
  })
}

try {
  await Promise.all([outOfSight(), found(), full(), crash()])
  console.log('Frames whose page is missing passed.')
} finally {
  await fs.rm(base, { recursive: true, force: true })
}
