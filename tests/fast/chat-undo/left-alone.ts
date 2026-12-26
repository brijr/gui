import assert from 'node:assert/strict'
import { check, dialogs, open } from './setup'

const unrecorded =
  'alone. Gui may not have a saved copy of what was there, or another program has it open.'

// A turn makes git stop ignoring a folder, and the next one works in it.
await check('Undoing a turn that un-ignored a folder', async () => {
  const start = {
    '.gitignore': 'data/\n',
    'app.ts': 'old\n',
    'data/a.txt': 'a\n',
    'data/b.txt': 'b\n',
  }
  const tab = await open('unignore', start)
  const first = await tab.turn({ '.gitignore': '', 'app.ts': 'first\n' })
  const second = await tab.turn({ 'data/b.txt': 'second\n', 'data/new.txt': 'second\n' })
  await tab.chat.restoreTurn(first)
  tab.has({ ...start, 'data/new.txt': null })
  assert.deepEqual(tab.notes(first), [`Undo left data ${unrecorded}`])
  assert.deepEqual(tab.notes(second), [])
  await tab.chat.redo()
  const redone = { '.gitignore': '', 'app.ts': 'first\n', 'data/a.txt': 'a\n' }
  tab.has({ ...redone, 'data/b.txt': 'second\n', 'data/new.txt': 'second\n' })
  // One at a time, and back with one Redo.
  await tab.chat.restoreTurn(second)
  tab.has({ ...redone, 'data/b.txt': 'b\n', 'data/new.txt': null })
  await tab.chat.restoreTurn(first)
  tab.has({ ...start, 'data/new.txt': null })
  await tab.chat.redo()
  tab.has({ ...redone, 'data/b.txt': 'second\n', 'data/new.txt': 'second\n' })
  // Nobody but the turns changed anything: no question, and the note is there once.
  assert.deepEqual(dialogs.asked, [])
  assert.deepEqual(tab.notes(first), [`Undo left data ${unrecorded}`])
  await tab.close()
})

// A turn makes a folder of a file, and the user adds to it.
await check('Undoing a turn that made a folder of a file', async () => {
  const tab = await open('swap', { 'app.ts': 'old\n', conf: 'old\n' })
  const id = await tab.turn({ 'app.ts': 'turn\n', conf: null, 'conf/index.ts': 'turn\n' })
  tab.put({ 'conf/mine.ts': 'mine\n' })
  await tab.chat.restoreTurn(id)
  const kept = { 'conf/index.ts': 'turn\n', 'conf/mine.ts': 'mine\n' }
  tab.has({ 'app.ts': 'old\n', ...kept })
  assert.deepEqual(tab.notes(id), [
    'Undo left conf alone. Files were added or changed there since, and they would be lost.',
  ])
  await tab.chat.redo()
  tab.has({ 'app.ts': 'turn\n', ...kept })
  assert.deepEqual(dialogs.asked, [])
  await tab.close()
})
