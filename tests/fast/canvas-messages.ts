// Isolated process: messages to the agent on a canvas that's open in Gui, with real versions and
// real git: which of them changed something, and what undoing one leaves of what the user did.
// `1/3`, `2/3` and `3/3` after the script run a third of it each, at the same time.
// Windows takes 50 to 100 ms to start git, which a message does 15 times, an undo 12 and a canvas
// 13: so scenes that can follow each other share a canvas, and a message where they can.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs/promises'
import { join } from 'node:path'
import type { Step } from '../fixtures/fake-acp-agent'
import { type Chat, cleanUp, end, open, remove, replan, trust, userData } from './agent-chat'

const { base, canvasAt, layout, section, until, wait } = await import('../canvas-on-disk')
const { Checkpoints } = await import('../../src/main/checkpoints')
const { boardLayout } = await import('../../src/main/canvas-undo')
const { ProjectTab } = await import('../../src/main/tab')
const { BrowserWindow, dialog } = await import('electron')
// Whether to overwrite what was changed since: yes.
Object.assign(BrowserWindow, { getFocusedWindow: () => null })
Object.assign(dialog, { showMessageBox: async () => ({ response: 0 }) })
// Gui's data folder is the canvas's stand-in's from here on.
await fs.mkdir(join(base, 'data'), { recursive: true })
await fs.copyFile(join(userData, 'agents.json'), join(base, 'data', 'agents.json'))

type Board = import('../canvas-on-disk').Board
type Canvas = ReturnType<typeof canvasAt>
/** What the agent does in a message by itself, and what's done on the board while it's at work */
type Send = (does?: Step[], during?: () => unknown) => Promise<{ id: string; changes: string[] }>

const [part, parts] = (process.argv[2] ?? '1/1').split('/').map(Number)
let canvases = 0
/** A canvas in a repo of the user's, open in Gui with a chat; `send` resolves to what it changed. */
async function canvasWithChat(
  name: string,
  run: (
    canvas: Canvas,
    board: Board,
    chat: Chat['controller'],
    send: Send,
    git: (...args: string[]) => string,
  ) => Promise<void>,
) {
  if (canvases++ % parts !== part - 1) return
  const canvas = canvasAt(name, join(base, name))
  const all = layout(3)
  await canvas.pages(all)
  await canvas.save(all, [section('first', all.slice(0, 2))])
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=Gui', '-c', 'user.email=gui@localhost', ...args], {
      cwd: canvas.root,
      encoding: 'utf8',
    })
  git('init', '-q')
  await canvas.open(async (board) => {
    git('add', '-A')
    git('commit', '-qm', 'Canvas')
    await trust(canvas.root)
    const checkpoints = new Checkpoints(canvas.root, join(base, 'versions'))
    const { controller, over, turn, close } = await open(
      canvas.root,
      checkpoints,
      null,
      boardLayout(board, checkpoints, () => true),
    )
    let sent = 0
    const send: Send = async (does = [], during) => {
      const go = `go-${name}-${++sent}`
      replan({
        claude: { before: ['say:Well.', ...does, ...(during ? [`wait:${go}` as const] : [])] },
      })
      assert.equal(controller.send('A message'), true)
      if (during) {
        await until(() => controller.activeTurnUsedTools() || !!turn()?.items.length)
        await during()
        end(go)
      }
      await over()
      const { id = '', changes, items = [], status, error } = turn() ?? {}
      const notices = items.filter((item) => item.kind === 'notice')
      assert.deepEqual([status, error, notices], ['done', null, []])
      return { id, changes: (changes ?? []).map((change) => change.path) }
    }
    try {
      await run(canvas, board, controller, send, git)
    } finally {
      await close()
    }
  })
}

/** ⌘Z and ⇧⌘Z, as the window has them; false when nothing is left to undo or redo */
async function press(direction: 'undo' | 'redo', board: Board, chat: Chat['controller']) {
  const parts = { resources: { board, chat }, panel: { chatInView: true } }
  const tab: InstanceType<typeof ProjectTab> = Object.assign(
    Object.create(ProjectTab.prototype),
    parts,
  )
  if (await tab.undoBoard(direction)) return true
  const undoing = direction === 'undo'
  if (undoing ? !chat.lastUndoableTurnId() : !chat.meta.redoTurnIds.length) return false
  await (undoing ? tab.undoLastChange() : tab.redoLastChange())
  return true
}
const undo = (board: Board, chat: Chat['controller']) => press('undo', board, chat)
const redo = (board: Board, chat: Chat['controller']) => press('redo', board, chat)

/** Until Gui has looked at all that has changed in the folder */
async function looked(board: Board) {
  // The watcher of canvas-on-disk.ts looks every 30 ms.
  await wait(40)
  const { timers } = board as unknown as { timers: Map<string, unknown> }
  await until(() => !timers.size)
  // After what it's at: this changes nothing.
  await board.removeSection([])
}

/** The board and its pages once Gui has looked at the folder, whatever the order they're in */
async function settled(canvas: Canvas, board: Board) {
  await looked(board)
  const pages = board.frames.map(async ({ id }) => [id, await fs.readFile(canvas.page(id), 'utf8')])
  const sections = board.sections.map(({ frames, ...rest }) => ({ ...rest, in: new Set(frames) }))
  return {
    frames: new Map(board.frames.map((frame) => [frame.id, frame])),
    sections: new Map(sections.map((section) => [section.id, section])),
    pages: Object.fromEntries(await Promise.all(pages)),
  }
}

/**
 * After ⌘Z took back a message, the next ones go on to what the user did before it: however long
 * they wait, and however the agent did what it did.
 */
type Way = (canvas: Canvas, board: Board, send: Send, mine: string) => Promise<unknown>
const ways: Record<string, Way> = {
  'a new page, and the page of a frame the user made': (_canvas, _board, send, mine) =>
    send(['write:frames/notes.html=Notes', `write:frames/${mine}.html=Designed`]),
  'canvas.json by hand': (canvas, _board, send) =>
    send([], async () => {
      const { frames, sections } = await canvas.saved()
      await canvas.save(
        frames.map((frame) => ({ ...frame, y: frame.y + 1000 })),
        sections,
      )
    }),
  'canvas tools': (_canvas, board, send, mine) =>
    send([], async () => {
      await board.arrange([{ id: 'frame-000', x: 700, y: 70 }], false, false)
      await board.create({ name: 'Notes', width: 400, height: 300 }, false)
      await board.remove(['frame-001', mine], false)
    }),
}
await canvasWithChat('before-a-message', async (canvas, board, chat, send) => {
  const looks = () => ({
    frames: new Map(board.frames.map((frame) => [frame.id, frame])),
    sections: [...board.sections],
  })
  for (const [i, [way, message]] of Object.entries(ways).entries()) {
    const steps = [looks()]
    const { id: mine } = await board.create({ name: 'Mine', width: 400, height: 300 })
    steps.push(looks())
    await board.arrange([{ id: 'frame-000', x: 5 + i, y: 6 }])
    steps.push(looks())
    await board.addSection([mine, 'frame-002'], 'Together')
    steps.push(looks())
    await wait(5)
    await message(canvas, board, send, mine)
    await looked(board)
    steps.push(looks())
    const there = async () => {
      for (const step of steps.slice(0, -1).toReversed()) {
        assert.equal(await undo(board, chat), true)
        if (step === steps.at(-2)) await looked(board)
        assert.deepEqual(looks(), step, `Undone, after ${way}`)
      }
    }
    // There, back, and there again.
    await there()
    for (const step of steps.slice(1)) {
      assert.equal(await redo(board, chat), true)
      if (step === steps.at(-1)) await looked(board)
      assert.deepEqual(looks(), step, `Redone, after ${way}`)
    }
    if (i === Object.keys(ways).length - 1) await there()
  }
})

/**
 * All undone is how it began, and all redone how it was: what the user did between messages, also to
 * frames of theirs, and after them.
 */
await canvasWithChat('all-the-way', async (canvas, board, chat, send) => {
  const start = await settled(canvas, board)
  await send(['write:frames/one.html=One', 'write:frames/frame-002.html=Rewritten'], () =>
    board.arrange([{ id: 'frame-000', x: 700 }], false, false),
  )
  await board.remove(['frame-002'])
  await board.arrange([{ id: 'frame-000', x: 5, y: 6 }])
  await board.create({ name: 'Mine', width: 400, height: 300, html: 'Mine' })
  await board.addSection(['mine', 'one', 'frame-001'], 'Together')
  await wait(5)
  await send(['write:frames/two.html=Two', 'write:frames/mine.html=Designed'])
  await looked(board)
  await board.rename('two', 'Named by the user')
  await board.arrange([{ id: 'mine', x: -900 }])
  const end = await settled(canvas, board)
  for (const direction of ['undo', 'redo', 'undo'] as const) {
    while (await press(direction, board, chat)) await wait(5)
    assert.deepEqual(await settled(canvas, board), direction === 'undo' ? start : end)
  }
})

await canvasWithChat('whose-doing', async (canvas, board, chat, send, git) => {
  assert.deepEqual((await send()).changes, [])
  assert.equal(git('status', '--porcelain'), '', 'A question leaves everything as it was')

  // A page that came from outside isn't the doing of a text edit, nor of a message.
  const outside = async (id: string) => {
    await fs.writeFile(canvas.page(id), 'From outside')
    await until(() => board.has(id))
  }
  await outside('early')
  const page = canvas.page('frame-000')
  const was = await fs.readFile(page, 'utf8')
  const write = () => fs.writeFile(page, 'Edited').then(() => true)
  assert.equal(await chat.writeTextEdit({ before: was, after: 'Edited' }, page, write), true)
  const edit = chat.snapshot().turns.at(-1)
  assert.deepEqual(
    edit?.changes?.map((change) => change.path),
    ['frames/frame-000.html'],
  )
  await board.arrange([{ id: 'frame-000', x: 5, y: 6 }])
  const first = board.changedAt
  await wait(5)
  await outside('late')
  const asked = await send()
  assert.deepEqual(asked.changes, [])
  // ⌘Z takes back the move, not the question.
  assert.equal(chat.changedSince(first), false)
  await looked(board)
  // Undoing one leaves what the user made of them.
  await board.rename('early', 'Named by the user')
  await board.arrange([{ id: 'late', x: -900, y: 7 }])
  const made = await board.addSection(['late', 'frame-002'], 'Together')
  const wanted = { frames: [...board.frames], sections: [...board.sections] }
  assert.ok(made && wanted.sections.includes(made))
  for (const undone of [asked, edit]) {
    await chat.restoreTurn(undone?.id ?? '')
    await looked(board)
    for (const { frames, sections } of [board, await canvas.saved()])
      assert.deepEqual({ frames, sections }, wanted)
  }
  assert.equal(await fs.readFile(page, 'utf8'), was)

  // ⌘Z takes back what the agent did after the user's move, whatever was only asked since.
  await board.arrange([{ id: 'frame-000', x: 50, y: 60 }])
  const moved = board.changedAt
  const before = await settled(canvas, board)
  await send(['write:frames/frame-002.html=Rewritten'])
  const pages = await send(['write:frames/notes.html=Notes'])
  assert.deepEqual(pages.changes, ['canvas.json', 'frames/notes.html'])
  await looked(board)
  await board.rename('notes', 'Named by the user')
  const question = await send()
  assert.deepEqual(question.changes, [])
  assert.equal(chat.changedSince(moved), true)
  await chat.restoreTurn(question.id)
  assert.equal(chat.changedSince(moved), true)
  await chat.restoreTurn(pages.id)
  await until(() => !board.has('notes'))
  assert.ok(!(await canvas.saved()).frames.some((frame) => frame.id === 'notes'))
  assert.equal(chat.changedSince(moved), true)
  // Nothing is left of the name the user gave its page: what's before that goes.
  assert.equal(await undo(board, chat), true)
  assert.equal(chat.changedSince(moved), false)
  assert.deepEqual(await settled(canvas, board), before)
})

await canvasWithChat('and-someone-else', async (canvas, board, chat, send) => {
  // A move put back after a message is the last change then, and the one ⌘Z takes back.
  const start = await settled(canvas, board)
  await board.arrange([{ id: 'frame-000', x: 5, y: 6 }])
  await board.arrange([{ id: 'frame-002', x: 7 }])
  await undo(board, chat)
  await wait(5)
  await send(['write:frames/frame-001.html=Designed'])
  const before = await settled(canvas, board)
  await redo(board, chat)
  assert.equal(board.frame('frame-002')?.x, 7)
  await undo(board, chat)
  assert.deepEqual(await settled(canvas, board), before)
  // Nor does it matter that they deleted a frame the message had changed, and took that back.
  await board.remove(['frame-001'])
  for (const page of ['Designed', 'Page 1']) {
    assert.equal(await undo(board, chat), true)
    await looked(board)
    assert.equal(await fs.readFile(canvas.page('frame-001'), 'utf8'), page)
  }
  assert.equal(await undo(board, chat), true)
  assert.deepEqual(await settled(canvas, board), start)

  // What someone else did in the meantime isn't the user's to undo, and stays: also a frame of the
  // user's in a section of theirs. ⌘Z goes on to what's before that.
  await board.arrange([
    { id: 'frame-000', x: 5, y: 6 },
    { id: 'frame-001', x: 7, y: 8 },
  ])
  await board.create({ name: 'Mine', width: 400, height: 300 })
  await board.save()
  const { frames, sections } = await canvas.saved()
  const theirs = frames.map((frame) => {
    if (frame.id === 'frame-000') return { ...frame, name: 'Theirs' }
    return frame.id === 'frame-001' ? { ...frame, x: 900 } : frame
  })
  await canvas.save(theirs, [...sections, { id: 'theirs', name: 'Theirs', frames: ['mine'] }])
  await until(() => !!board.section('theirs'))
  assert.equal(board.state().canUndo, false)
  await wait(5)
  await send(['write:frames/notes.html=Notes'])
  await undo(board, chat)
  const left = await settled(canvas, board)
  assert.deepEqual(board.frames, theirs)
  assert.equal(await undo(board, chat), true)
  left.frames.set('frame-000', { ...theirs[0], x: 0, y: 0 })
  assert.deepEqual(await settled(canvas, board), left)

  // A ⌘Z that can take nothing back leaves ⇧⌘Z what the ones before it took.
  const { id } = await board.create({ name: 'Mine', width: 400, height: 300, html: 'Mine' })
  await fs.writeFile(canvas.page(id), 'Theirs')
  await until(() => !board.state().canUndo)
  await wait(5)
  await send(['write:frames/frame-000.html=Designed'])
  await looked(board)
  await board.create({ name: 'Precious', width: 400, height: 300, html: 'Precious' })
  const end = await settled(canvas, board)
  await undo(board, chat)
  await undo(board, chat)
  assert.equal(await board.undo(), false)
  assert.equal(await fs.readFile(canvas.page(id), 'utf8'), 'Theirs')
  assert.equal(board.state().canUndo, false)
  while (await redo(board, chat)) await wait(5)
  assert.deepEqual(await settled(canvas, board), end)
})

await canvasWithChat('between-two-messages', async (canvas, board, chat, send) => {
  // Undone together, two messages leave what the user did between them.
  const name = (to: string) => board.rename('frame-002', to, false)
  const first = await send(['write:frames/one.html=One'], () => name('First'))
  await board.create({ name: 'Mine', width: 400, height: 300, at: { x: -900, y: 7 } })
  await board.rename('mine', 'Named by the user')
  await board.rename('frame-000', 'Named too')
  await board.arrange([{ id: 'frame-001', x: 5, y: 6, width: 500 }])
  await board.addSection(['mine', 'frame-002'], 'Together')
  await board.rename('one', 'Named, but the first one’s')
  const last = await send(['write:frames/two.html=Two'], async () => {
    await board.arrange([{ id: 'frame-001', x: 1000 }], false, false)
    await name('Last')
  })
  const both = { frames: [...board.frames], sections: [...board.sections] }
  const wanted = {
    frames: both.frames
      .filter(({ id }) => id !== 'one' && id !== 'two')
      .map((frame) => (frame.id === 'frame-001' ? { ...frame, x: 5 } : frame))
      .map((frame) => (frame.id === 'frame-002' ? { ...frame, name: 'Page 2' } : frame)),
    sections: both.sections,
  }
  const is = async (as: typeof both) => {
    await looked(board)
    const byId = (frames: typeof as.frames) => new Map(frames.map((frame) => [frame.id, frame]))
    for (const { frames, sections } of [board, await canvas.saved()])
      assert.deepEqual([byId([...frames]), sections], [byId(as.frames), as.sections])
  }
  await chat.restoreTurn(first.id)
  await is(wanted)
  // Redone, they do no more than that either: not to what the user does in between.
  await board.arrange([{ id: 'mine', x: -5000 }])
  await chat.redo()
  const at = (frame: (typeof both.frames)[number]) =>
    frame.id === 'mine' ? { ...frame, x: -5000 } : frame
  await is({ ...both, frames: both.frames.map(at) })
  // One by one is the same.
  await chat.restoreTurn(last.id)
  await chat.restoreTurn(first.id)
  await is({ ...wanted, frames: wanted.frames.map(at) })

  // The section a message took the user's frames out of is back, also when they left its own since.
  const heroes = await board.addSection(['frame-001', 'frame-002'], 'Heroes')
  await wait(5)
  const { sections } = await settled(canvas, board)
  const message = await send([], () =>
    board.addSection(['frame-001', 'frame-002'], 'Layout', false),
  )
  assert.equal(board.section(heroes?.id ?? ''), null)
  await board.removeSection(board.sections.find(({ name }) => name === 'Layout')?.id ?? '')
  await chat.restoreTurn(message.id)
  assert.deepEqual((await settled(canvas, board)).sections, sections)

  // The pages the user deleted come back also when git took their folder away with the last one.
  const all = await settled(canvas, board)
  await board.remove(board.frames.map((frame) => frame.id))
  await wait(5)
  await send(['write:frames/new.html=New'])
  await undo(board, chat)
  await undo(board, chat)
  assert.deepEqual(await settled(canvas, board), all)
})

await canvasWithChat('deleted-between', async (canvas, board, chat, send) => {
  // Those the user deleted between two are back with their pages, also one the last wrote again.
  const start = await settled(canvas, board)
  const edited = await send([
    'write:frames/frame-001.html=Edited',
    'write:frames/frame-002.html=Edited',
  ])
  await board.remove(['frame-001', 'frame-002'])
  await send(['write:frames/frame-001.html=Two', 'write:frames/two.html=Two'])
  await chat.restoreTurn(edited.id)
  assert.deepEqual(await settled(canvas, board), start)

  // So is one deleted in a message Gui quit in, which takes nothing back that the user may have done.
  const first = await send([], () => board.remove(['frame-001'], false))
  const { records } = chat as unknown as {
    records: { after: string | null; turn: { id: string; changes: unknown } }[]
  }
  const record = records.find(({ turn }) => turn.id === first.id)
  assert.ok(record)
  record.after = record.turn.changes = null
  await board.arrange([{ id: 'frame-000', x: 5, y: 6 }])
  await send(['write:frames/two.html=Two'])
  await chat.restoreTurn(first.id)
  const moved = start.frames.get('frame-000')
  assert.ok(moved)
  start.frames.set('frame-000', { ...moved, x: 5, y: 6 })
  assert.deepEqual(await settled(canvas, board), start)
})

await remove(base)
await cleanUp()
console.log('Messages on a canvas passed.')
process.exit(0)
