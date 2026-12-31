// Isolated process: real folders, written as an older Gui, git and a user's hand leave them.
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import { join } from 'node:path'
import type { BoardFrameLayout, BoardManifest, BoardSection } from '../../src/shared/board'
import { type Board, base, canvasAt, frameName, layout, section, until } from '../canvas-on-disk'

/** A page an older Gui found without a place, as it puts it on the board. */
const found = (id: string, x: number): BoardFrameLayout => ({
  ...{ id, name: id, x, y: 9000 },
  ...{ width: 1440, height: 900 },
})

/** A canvas Gui has opened and closed here, and so remembers. */
async function known(id: string, frames: BoardFrameLayout[], sections: BoardSection[]) {
  const canvas = canvasAt(id)
  await canvas.pages(frames)
  await canvas.save(frames, sections)
  await canvas.open(() => undefined)
  return canvas
}
const inOrder = (frames: readonly BoardFrameLayout[]) =>
  [...frames].sort((a, b) => (a.id < b.id ? -1 : 1))

/** On a branch without the canvas its pages are gone, not deleted: back here, so is every place. */
async function awayAndBack() {
  const all = layout(90)
  const [kept, late] = [all.slice(0, 60), section('late', all.slice(60))]
  const { root, save, open } = await known('away', all, [late])
  // As an older Gui on another Mac saved it, and it was committed.
  await save(kept, [])
  await fs.rename(root, `${root}-kept`)
  await fs.mkdir(join(root, 'frames'), { recursive: true })
  await save([], [])
  await open((board) => assert.equal(board.frames.length, 0))
  await fs.rm(root, { recursive: true })
  await fs.rename(`${root}-kept`, root)
  await open((board) => {
    assert.deepEqual(board.frames, all)
    assert.deepEqual(board.sections, [late])
  })

  // The same with the canvas open, for a frames folder that goes and comes back.
  await open(async (board) => {
    await fs.rename(join(root, 'frames'), join(root, 'elsewhere'))
    await until(() => board.frames.length === 0)
    await fs.rename(join(root, 'elsewhere'), join(root, 'frames'))
    await until(() => board.frames.length === 90)
    assert.deepEqual(inOrder(board.frames), all)
    assert.deepEqual(new Set(board.sections[0].frames), new Set(late.frames))
  })
}

/** A frame deleted in Gui is gone for good: a page written later under its name is a new one. */
async function deletedForGood() {
  const all = layout(90)
  const { page, open } = await known('deleted', all, [section('late', all.slice(60))])
  const isNew = (board: Board, id: string) => {
    const frame = board.frame(id)
    assert.equal(frame?.name, id)
    assert.equal(frame?.width, 1440)
    assert.ok(!board.sections[0].frames.includes(id), 'Not in the deleted one’s section')
  }
  await open(async (board) => {
    await board.remove([frameName(80), frameName(81), frameName(82)])
    await fs.writeFile(page(frameName(80)), 'Another')
    await until(() => board.has(frameName(80)))
    isNew(board, frameName(80))
  })
  await fs.writeFile(page(frameName(81)), 'Another')
  await open(async (board) => {
    isNew(board, frameName(81))
    // Taken back, a deletion leaves it as it was, here and the next time.
    await board.remove([frameName(70)])
    assert.equal(await board.undo(), true)
    assert.deepEqual(board.frame(frameName(70)), all[70])
    // And put back, it's deleted again.
    await board.remove([frameName(71)])
    await board.undo()
    await board.redo()
  })
  await fs.writeFile(page(frameName(71)), 'Another')
  await open((board) => {
    assert.deepEqual(board.frame(frameName(70)), all[70])
    assert.ok(board.sections[0].frames.includes(frameName(70)))
    isNew(board, frameName(71))
  })
}

/** An older Gui with room again takes in pages it had left out, as new: they aren't. */
async function foundByAnOlderGui(id: string, whileOpen: boolean) {
  const all = layout(85)
  const late = section('late', all.slice(58))
  const deleted = all.slice(10, 15).map((frame) => frame.id)
  const left = all.filter((frame) => !deleted.includes(frame.id))
  const { file, page, save, open } = await known(id, all, [late])
  const saved = async () => JSON.parse(await fs.readFile(file, 'utf8')) as BoardManifest
  const deletedThere = async () => {
    await Promise.all(deleted.map((id) => fs.rm(page(id))))
    const pages = all.slice(60, 65).map((frame, i) => found(frame.id, i * 1500))
    await save([...left.slice(0, 55), ...pages], [{ ...late, frames: late.frames.slice(0, 2) }])
  }
  if (!whileOpen) await deletedThere()
  await open(async (board) => {
    if (whileOpen) await deletedThere()
    await until(() => board.has(frameName(84)) && board.frames.length === left.length)
    assert.deepEqual(board.frames, left)
    assert.deepEqual(board.sections, [late])
    // What the user makes of a frame here is theirs, whatever it looks like.
    await board.rename(frameName(70), frameName(70))
    await board.arrange([{ ...found(frameName(70), 7), y: 70 }])
  })
  await open((board) =>
    assert.deepEqual(board.frame(frameName(70)), { ...found(frameName(70), 7), y: 70 }),
  )
  // And so is what someone did in a Gui that holds them all, down to the size of an older one's.
  assert.equal((await saved()).large, true)
  const few = [...left.slice(0, 50), found(frameName(75), 30)]
  await Promise.all(
    left.filter(({ id }) => !few.some((f) => f.id === id)).map(({ id }) => fs.rm(page(id))),
  )
  await save(few, [], { large: true })
  await open((board) => assert.deepEqual(board.frames, few))
}

/** Frames whose page is gone take no place an older Gui has for those on the board. */
async function deletedEarlier() {
  const all = layout(60)
  const [gone, left] = [all.slice(0, 20), all.slice(20)]
  const canvas = canvasAt('deleted-earlier')
  await canvas.pages(all)
  await canvas.save(all)
  await canvas.open(async (board) => {
    await Promise.all(gone.map(({ id }) => fs.rm(canvas.page(id))))
    await until(() => board.frames.length === left.length)
    for (let i = 0; i < 5; i++) await board.create({ name: `Made ${i}`, width: 390, height: 844 })
    await board.arrange([{ id: left[0].id, x: -900 }])
    const now = [...board.frames]
    assert.equal(now.length, 45)
    await until(async () => (await canvas.saved()).frames.some((frame) => frame.x === -900))
    const { frames, large } = await canvas.saved()
    assert.deepEqual(frames, [...now, ...gone])
    // It never held more than an older Gui does.
    assert.equal(large, undefined)
    await canvas.pages(gone)
    await until(() => board.frames.length === 65)
    assert.deepEqual(board.frames, [...now, ...gone])
  })
}

/** A section someone took apart stays apart; one an older Gui never showed comes back. */
async function sectionsTakenApart() {
  const all = layout(90)
  const [mid, late] = [section('mid', all.slice(50, 70)), section('late', all.slice(75))]
  const { save, open } = await known('sections', all, [mid, late])
  await save(all.slice(0, 60), [])
  await open((board) => assert.deepEqual(board.sections, [late]))
  // One made there since has the id of one that didn't show.
  await save(all.slice(0, 60), [section('late', all.slice(0, 5))])
  await open((board) =>
    assert.deepEqual(board.sections, [section('late', all.slice(0, 5)), { ...late, id: 'late-2' }]),
  )
}

try {
  await Promise.all([
    awayAndBack(),
    deletedForGood(),
    foundByAnOlderGui('found', false),
    foundByAnOlderGui('found-open', true),
    sectionsTakenApart(),
    deletedEarlier(),
  ])
  console.log('The canvas’s remembered layout passed.')
} finally {
  await fs.rm(base, { recursive: true, force: true })
}
