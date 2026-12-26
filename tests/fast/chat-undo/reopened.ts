import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { check, dialogs, open, shadowRepoName, userData } from './setup'

// A chat opened again, also one whose turns weren't recorded to the end; and another chat's
// turn on the same folder, which is a change made outside this one.
await check('The question in a chat opened again', async () => {
  const start = { 'app.ts': 'old\n', 'b.ts': 'old\n' }
  let tab = await open('reopened', start)
  const first = await tab.turn({ 'app.ts': 'first\n' })
  const saved = await tab.close()
  tab = await open('reopened', {})
  await tab.turn({ 'app.ts': 'another chat\n' })
  await tab.close()
  tab = await open('reopened', {}, saved)
  const second = await tab.turn({ 'b.ts': 'second\n' })
  const whole = await tab.close()
  const latest = { 'app.ts': 'another chat\n', 'b.ts': 'second\n' }
  const wholly = 'Overwrite changes made outside Gui?'
  const partly = 'Overwrite these files?'
  const lost: [string, (chat: typeof whole) => void, string, string[]][] = [
    ['nothing', () => {}, wholly, ['app.ts']],
    [
      'the end of the first turn',
      ({ checkpoints }) => {
        checkpoints[first].after = null
      },
      partly,
      ['app.ts'],
    ],
    [
      'the end of the last turn',
      ({ checkpoints }) => {
        checkpoints[second].after = null
      },
      partly,
      ['app.ts', 'b.ts'],
    ],
    [
      'what the first turn changed',
      ({ turns }) => {
        turns[0].changes = null
      },
      partly,
      ['app.ts'],
    ],
    [
      // Never ran, or had no version saved before it.
      'the last turn’s versions',
      ({ checkpoints, turns }) => {
        checkpoints[second] = { before: null, after: null }
        turns[1].changes = null
      },
      partly,
      ['app.ts'],
    ],
  ]
  for (const [what, lose, message, files] of lost) {
    const chat = structuredClone(whole)
    lose(chat)
    tab = await open('reopened', latest, chat)
    dialogs.answer = 1
    await tab.chat.restoreTurn(first)
    assert.deepEqual(dialogs.asked.splice(0), [files], what)
    assert.equal(dialogs.last.message, message, what)
    tab.has(latest)
    await tab.close()
  }
})

// When Gui can't tell whether there's something to ask, the undo ends there, with nothing
// changed, and the chat shows why.
await check('An undo that can’t tell what it would take', async () => {
  const start = { 'app.ts': 'old\n', 'src/b.ts': 'old\n' }
  let tab = await open('damaged', start)
  const first = await tab.turn({ 'app.ts': 'first\n', 'src/b.ts': 'first\n' })
  tab.put({ 'src/b.ts': 'mine\n' })
  await tab.turn({ 'app.ts': 'second\n' })
  const saved = await tab.close()
  // The store loses what `src` was like when the first turn ended.
  const store = join(userData, 'store', shadowRepoName(join(userData, 'damaged')))
  const args = [`--git-dir=${store}`, 'rev-parse', `${saved.checkpoints[first].after}:src`]
  const tree = execFileSync('git', args, { encoding: 'utf8' }).trim()
  const object = join(store, 'objects', tree.slice(0, 2), tree.slice(2))
  // Git writes them read-only, which on Windows keeps them from being deleted.
  chmodSync(object, 0o644)
  rmSync(object)
  tab = await open('damaged', {}, saved)
  dialogs.answer = 0
  await assert.rejects(tab.chat.restoreTurn(first), /git diff-tree failed/)
  assert.deepEqual(dialogs.asked, [])
  tab.has({ 'app.ts': 'second\n', 'src/b.ts': 'mine\n' })
  assert.equal(tab.chat.snapshot().turns[0].reverted, false)
  await tab.close()
})
