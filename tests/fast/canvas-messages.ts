// Isolated process: messages to the agent on a canvas that's open in Gui, with real versions and
// real git: which of them changed something, and what undoing one leaves of what the user did.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs/promises'
import { join } from 'node:path'
import type { Step } from '../fixtures/fake-acp-agent'
import { type Chat, cleanUp, open, remove, replan, trust, userData } from './agent-chat'

const { base, canvasAt, layout, section, until, wait } = await import('../canvas-on-disk')
const { Checkpoints } = await import('../../src/main/checkpoints')
const { boardLayout } = await import('../../src/main/canvas-undo')
// Gui's data folder is the canvas's stand-in's from here on.
await fs.mkdir(join(base, 'data'), { recursive: true })
await fs.copyFile(join(userData, 'agents.json'), join(base, 'data', 'agents.json'))

/** How long Gui waits before it looks at what changed in the folder, and a little */
const SETTLED_MS = 400

/** A canvas in a repo of the user's, open in Gui with a chat; `send` resolves to what it changed. */
async function canvasWithChat(
  name: string,
  run: (
    canvas: ReturnType<typeof canvasAt>,
    board: import('../canvas-on-disk').Board,
    chat: Chat['controller'],
    send: (does?: Step[]) => Promise<{ id: string; changes: string[] }>,
  ) => Promise<void>,
) {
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
    const send = async (does: Step[] = []) => {
      replan({ claude: { before: ['say:Well.', ...does] } })
      assert.equal(controller.send('A message'), true)
      await over()
      const { id = '', changes, items = [], status, error } = turn() ?? {}
      const notices = items.filter((item) => item.kind === 'notice')
      assert.deepEqual([status, error, notices], ['done', null, []])
      return { id, changes: (changes ?? []).map((change) => change.path) }
    }
    try {
      assert.deepEqual((await send()).changes, [])
      assert.equal(git('status', '--porcelain'), '', 'A question leaves everything as it was')
      await run(canvas, board, controller, send)
    } finally {
      await close()
    }
  })
}

/** A page that came from outside is no message's: undoing one leaves what the user made of it. */
await canvasWithChat('a-page-from-outside', async (canvas, board, chat, send) => {
  await board.arrange([{ id: 'frame-000', x: 5, y: 6 }])
  const moved = board.changedAt
  await wait(5)
  await fs.writeFile(canvas.page('outside'), 'From outside')
  await until(() => board.has('outside'))
  const question = await send()
  assert.deepEqual(question.changes, [])
  // ⌘Z takes back the move, not the question.
  assert.equal(chat.changedSince(moved), false)
  await wait(SETTLED_MS)
  await board.rename('outside', 'Named by the user')
  await board.arrange([{ id: 'outside', x: -900, y: 7 }])
  const made = await board.addSection(['outside', 'frame-002'], 'Together')
  const wanted = { frames: [...board.frames], sections: [...board.sections] }
  assert.ok(made && wanted.sections.includes(made))
  await chat.restoreTurn(question.id)
  await wait(SETTLED_MS)
  assert.deepEqual({ frames: board.frames, sections: board.sections }, wanted)
  const { frames, sections } = await canvas.saved()
  assert.deepEqual({ frames, sections }, wanted)
})

/** Nor is it the doing of a text edit, which is undone with what was asked after it. */
await canvasWithChat('a-text-edit', async (canvas, board, chat, send) => {
  await fs.writeFile(canvas.page('outside'), 'From outside')
  await until(() => board.has('outside'))
  const page = canvas.page('frame-000')
  const was = await fs.readFile(page, 'utf8')
  const write = () => fs.writeFile(page, 'Edited').then(() => true)
  assert.equal(await chat.writeTextEdit({ before: was, after: 'Edited' }, page, write), true)
  const edit = chat.snapshot().turns.at(-1)
  assert.deepEqual(
    edit?.changes?.map((change) => change.path),
    ['frames/frame-000.html'],
  )
  assert.deepEqual((await send()).changes, [])
  await wait(SETTLED_MS)
  await board.rename('outside', 'Named by the user')
  await board.arrange([{ id: 'outside', x: -900, y: 7 }])
  const wanted = [...board.frames]
  await chat.restoreTurn(edit?.id ?? '')
  await wait(SETTLED_MS)
  assert.equal(await fs.readFile(page, 'utf8'), was)
  assert.deepEqual(board.frames, wanted)
})

/** ⌘Z takes back what the agent did after the user's move, whatever was only asked since. */
await canvasWithChat('a-question-since', async (canvas, board, chat, send) => {
  await board.arrange([{ id: 'frame-000', x: 5, y: 6 }])
  const moved = board.changedAt
  await wait(5)
  const pages = await send(['write:frames/notes.html=Notes'])
  assert.deepEqual(pages.changes, ['canvas.json', 'frames/notes.html'])
  const question = await send()
  assert.deepEqual(question.changes, [])
  assert.equal(chat.changedSince(moved), true)
  await chat.restoreTurn(question.id)
  assert.equal(chat.changedSince(moved), true)
  await chat.restoreTurn(pages.id)
  assert.equal(chat.changedSince(moved), false)
  await until(() => !board.has('notes'))
  assert.equal(board.frame('frame-000')?.x, 5)
  assert.ok(!(await canvas.saved()).frames.some((frame) => frame.id === 'notes'))
})

await remove(base)
await cleanUp()
console.log('Messages on a canvas passed.')
process.exit(0)
