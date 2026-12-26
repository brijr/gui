import assert from 'node:assert/strict'
import { check, dialogs, open } from './setup'

// The user edited files since: the question lists those that would be overwritten, no others.
await check('The question before an overwrite', async () => {
  const start = { 'app.ts': 'old\n', 'b.ts': 'old\n', conf: 'old\n' }
  const tab = await open('asked', start)
  const turn = { 'app.ts': 'turn\n', 'b.ts': 'turn\n', conf: null, 'conf/index.ts': 'turn\n' }
  const id = await tab.turn(turn)
  const edited = { 'app.ts': 'mine\n', 'b.ts': 'old\n', 'conf/index.ts': 'mine\n' }
  tab.put(edited)
  await tab.chat.restoreTurn(id)
  assert.deepEqual(dialogs.asked.splice(0), [['app.ts']])
  tab.has(edited)
  dialogs.answer = 0
  await tab.chat.restoreTurn(id)
  assert.deepEqual(dialogs.asked.splice(0), [['app.ts']])
  tab.has({ 'app.ts': 'old\n', 'b.ts': 'old\n', 'conf/index.ts': 'mine\n' })
  await tab.chat.redo()
  assert.deepEqual(dialogs.asked, [])
  tab.has(edited)
  await tab.close()
})

// The same with a message sent since, about something else: the user's change is in the
// version saved before that message, and Undo to here would still take it.
await check('The question about changes between two messages', async () => {
  const start = { 'app.ts': 'old\n', 'b.ts': 'old\n' }
  const tab = await open('between', start)
  const first = await tab.turn({ 'app.ts': 'first\n' })
  tab.put({ 'app.ts': 'mine\n' })
  const second = await tab.turn({ 'b.ts': 'second\n' })
  const latest = { 'app.ts': 'mine\n', 'b.ts': 'second\n' }
  dialogs.answer = 1
  await tab.chat.restoreTurn(first)
  assert.deepEqual(dialogs.asked.splice(0), [['app.ts']])
  assert.deepEqual(dialogs.last, {
    message: 'Overwrite changes made outside Gui?',
    detail:
      'These files changed after Gui last recorded them, for example in your editor:\n\n  app.ts\n\nUndoing replaces their contents, and those changes will be lost.',
    buttons: ['Undo Anyway', 'Cancel'],
  })
  tab.has(latest)
  // The newer message alone takes nothing of theirs, and neither does going on from there.
  dialogs.answer = 0
  await tab.chat.restoreTurn(second)
  assert.deepEqual(dialogs.asked, [])
  tab.has({ ...latest, 'b.ts': 'old\n' })
  await tab.chat.restoreTurn(first)
  assert.deepEqual(dialogs.asked.splice(0), [['app.ts']])
  tab.has(start)
  // One Redo brings all of it back, theirs too, and Undo asks again.
  await tab.chat.redo()
  assert.deepEqual(dialogs.asked, [])
  tab.has(latest)
  await tab.chat.restoreTurn(first)
  assert.deepEqual(dialogs.asked.splice(0), [['app.ts']])
  tab.has(start)
  await tab.close()
})
