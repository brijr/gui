import assert from 'node:assert/strict'
import { lstatSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { linkDirSync, unlinkDirSync } from '../../symlinks'
import { check, dialogs, open, repositoryIn } from './setup'

const start = { 'app.ts': 'old\n', 'web/page.tsx': 'old\n' }

// A link in the place of a folder: a turn's files are behind it, or were never there.
for (const [folder, app] of [
  ['web', 'web'],
  ['web/a', 'web'],
  ['web/a', null],
] as [string, string | null][]) {
  await check(
    `${folder} moved by the user, with a link left there, ${app ? '' : 'no '}repository`,
    async () => {
      const tab = await open(`linked-${folder.length}-${app}`, start, null, undefined, app)
      if (app) repositoryIn(join(tab.root, 'web'))
      const inside = { [`${folder}/page.tsx`]: 'turn\n', [`${folder}/new.tsx`]: 'turn\n' }
      const beside = {
        'app.ts': 'turn\n',
        ...(folder === 'web' ? {} : { 'web/new.tsx': 'turn\n' }),
      }
      const undone = { 'app.ts': 'old\n', ...(folder === 'web' ? {} : { 'web/new.tsx': null }) }
      tab.put({ [`${folder}/page.tsx`]: 'old\n' })
      const id = await tab.turn({ ...inside, ...beside })
      const [from, to] = [join(tab.root, folder), join(tab.root, `${folder}-moved`)]
      const move = () => {
        renameSync(from, to)
        linkDirSync(to, from)
      }
      move()
      await tab.chat.restoreTurn(id)
      assert.ok(lstatSync(from).isSymbolicLink())
      tab.has({ ...undone, ...inside })
      const left = `left ${folder} alone. Gui couldn’t safely change files there.`
      assert.deepEqual(tab.notes(id), [`Undo ${left}`])
      await tab.chat.redo()
      tab.has({ ...beside, ...inside })
      assert.deepEqual(tab.chat.snapshot().meta.redoTurnIds, [])

      // Between Undo and Redo: what Undo took is nowhere else, so Redo stays for later.
      unlinkDirSync(from)
      renameSync(to, from)
      await tab.chat.restoreTurn(id)
      tab.has({ ...undone, [`${folder}/page.tsx`]: 'old\n', [`${folder}/new.tsx`]: null })
      move()
      for (const _ of [1, 2]) {
        await tab.chat.redo()
        tab.has({ ...beside, [`${folder}/page.tsx`]: 'old\n', [`${folder}/new.tsx`]: null })
        assert.deepEqual(tab.chat.snapshot().meta.redoTurnIds, [id])
        assert.equal(tab.chat.snapshot().turns[0].reverted, true)
      }
      assert.deepEqual(tab.notes(id), [`Undo ${left}`, `Redo ${left}`])
      unlinkDirSync(from)
      renameSync(to, from)
      await tab.chat.redo()
      tab.has({ ...beside, ...inside })
      assert.deepEqual(tab.chat.snapshot().meta.redoTurnIds, [])
      await tab.close()
    },
  )
}

// Two tabs on one folder: the other's Undo has the project ignore the file again.
await check('Undo of a file that has come to be ignored since', async () => {
  const rows = { ...start, 'data.db': 'old\n', '.gitignore': '*.db\n' }
  const [tab, other] = [await open('inner-ignored', rows), await open('inner-ignored', {})]
  const theirs = await other.turn({ '.gitignore': '' })
  const id = await tab.turn({ 'app.ts': 'turn\n', 'data.db': 'turn\n' })
  await other.chat.restoreTurn(theirs)
  dialogs.answer = 0
  await tab.chat.restoreTurn(id)
  dialogs.asked.length = 0
  tab.has({ 'app.ts': 'old\n', 'data.db': 'turn\n' })
  const why = 'Your repository ignores it, so you or your app may have changed it.'
  assert.deepEqual(tab.notes(id), [`Undo left data.db alone. ${why}`])
  await tab.chat.redo()
  tab.has({ 'app.ts': 'turn\n', 'data.db': 'turn\n' })
  await tab.close()
  await other.close()
})

// The turn "deleted" the file by the other tab's Undo alone. Nothing of the turn's is missing after
// Redo, so there is nothing to try again.
await check('Redo is done when all it leaves is an ignored file', async () => {
  const rows = { ...start, 'data.db': 'old\n', '.gitignore': '*.db\n' }
  const [tab, other] = [await open('inner-again', rows), await open('inner-again', {})]
  const theirs = await other.turn({ '.gitignore': '' })
  await tab.chat.writeTextEdit({ before: 'old', after: 'new' }, join(tab.root, 'app.ts'), () =>
    other.chat.restoreTurn(theirs).then(() => {
      tab.put({ 'app.ts': 'turn\n' })
      return true
    }),
  )
  const id = tab.chat.snapshot().turns[0].id
  await tab.chat.restoreTurn(id)
  await tab.chat.redo()
  tab.has({ 'app.ts': 'turn\n', 'data.db': 'old\n', '.gitignore': '*.db\n' })
  const why = 'Your repository ignores it, so you or your app may have changed it.'
  assert.deepEqual(tab.notes(id), [`Redo left data.db alone. ${why}`])
  assert.deepEqual(tab.chat.snapshot().meta.redoTurnIds, [])
  await tab.close()
  await other.close()
})

await check('A Redo that something of the user’s is in the way of can be done later', async () => {
  for (const repository of [true, false]) {
    const tab = await open(`inner-later-${repository}`, start)
    const id = await tab.turn({ 'app.ts': 'turn\n', tools: 'turn\n' })
    await tab.chat.restoreTurn(id)
    tab.put({ 'tools/mine.txt': 'mine\n' })
    if (repository) repositoryIn(join(tab.root, 'tools'), true)
    // Twice: it has to still be there after the first.
    for (const _ of [1, 2]) {
      await tab.chat.redo()
      tab.has({ 'app.ts': 'turn\n', 'tools/mine.txt': 'mine\n' })
      assert.deepEqual(tab.chat.snapshot().meta.redoTurnIds, [id])
    }
    const why = repository
      ? 'Gui couldn’t safely change files there.'
      : 'Files were added or changed there since, and they would be lost.'
    assert.deepEqual(tab.notes(id), [`Redo left tools alone. ${why}`])
    tab.put({ tools: null })
    await tab.chat.redo()
    tab.has({ 'app.ts': 'turn\n', tools: 'turn\n' })
    assert.deepEqual(tab.chat.snapshot().meta.redoTurnIds, [])
    await tab.close()
  }
})
