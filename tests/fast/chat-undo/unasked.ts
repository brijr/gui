import assert from 'node:assert/strict'
import { check, checkHistories, dialogs, open } from './setup'

await checkHistories('Changes between messages that Undo doesn’t ask about', [
  [
    'a file is changed before the first message that touches it',
    { a: '0', b: '0' },
    [{ turn: { a: '1' } }, { mine: { b: 'mine', c: 'mine' } }, { turn: { b: '2', c: '2' } }],
    [[], []],
  ],
  [
    'a change is taken back again, by the user or a later message',
    { a: '0', b: '0', c: '0', d: '0', e: '0' },
    [
      { turn: { a: '1', b: '1', c: '1', d: '1', e: '1' } },
      { mine: { a: 'mine', b: 'mine', c: 'mine', d: 'mine', e: null } },
      { turn: { b: '1', c: null, e: '2' } },
      { mine: { a: '1' } },
      { turn: { f: '3' } },
      { mine: { d: '1' } },
    ],
    [[], [], []],
  ],
  [
    'build output, ignored files and files no message touched change',
    { '.gitignore': 'gen/\n', a: '0', b: '0', 'dist/a.js': '0', 'gen/a.ts': '0' },
    [
      { turn: { a: '1', 'dist/a.js': '1', 'gen/a.ts': '1' } },
      { mine: { b: 'mine', 'dist/a.js': '2', 'gen/a.ts': '2', '.next/x': '2' } },
      { turn: { a: '2' } },
    ],
    [[], []],
  ],
  [
    'a generated file goes back and forth',
    { a: '0', 'next-env.d.ts': 'dev' },
    [
      { turn: { a: '1', 'next-env.d.ts': 'build' } },
      { mine: { 'next-env.d.ts': 'dev' } },
      { turn: { a: '2', 'next-env.d.ts': 'build' } },
      { mine: { 'next-env.d.ts': 'dev' } },
      { turn: { a: '3', 'next-env.d.ts': 'build' } },
    ],
    [[], [], []],
  ],
])

// On a canvas, moving frames is Gui's own to keep: never a change made outside it.
await check('Moving frames between messages', async () => {
  const nothing = async () => {}
  const layout = {
    path: 'canvas.json',
    save: nothing,
    changed: async () => true,
    restore: nothing,
  }
  const start = { 'canvas.json': '0', 'frames/a.html': '0' }
  const tab = await open('canvas', start, null, layout)
  const first = await tab.turn({ 'canvas.json': '1', 'frames/a.html': '1' })
  tab.put({ 'canvas.json': 'moved' })
  await tab.turn({ 'frames/b.html': '2' })
  // ⌘Z takes back whichever was last: the message, or what the user did on the board.
  assert.deepEqual([tab.chat.changedSince(0), tab.chat.changedSince(Date.now())], [true, false])
  await tab.chat.restoreTurn(first)
  assert.deepEqual(dialogs.asked, [])
  assert.equal(tab.chat.changedSince(0), false)
  tab.has({ 'canvas.json': 'moved', 'frames/a.html': '0', 'frames/b.html': null })
  await tab.close()
})
