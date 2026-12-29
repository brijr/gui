import assert from 'node:assert/strict'
import { symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { commit, left, start, write } from '../undo-with-agent'
import { check } from './setup'

// The chat only says that Undo doesn't cover a folder (inner-repository.ts) when that's sure.

await check('Nothing is said when Undo covers it, or nobody can tell', async () => {
  const tab = await start(
    'silent',
    (root) => {
      commit(join(root, 'web'))
      commit(join(root, 'cut'))
      symlinkSync(join(root, 'web'), join(root, 'linked'), 'junction')
      symlinkSync(join(root, 'src'), join(root, 'web', 'a', 'out'), 'junction')
    },
    { '.gitignore': 'dist/\n', 'cut/c.ts': 'old\n', 'made/m.ts': 'old\n', 'src/s.ts': 'old\n' },
  )
  const turn = await tab.ask(
    write('app.ts'),
    // An ordinary folder: ignored, or as it was already.
    write('dist/out.js'),
    write('src/s.ts', 'old\n'),
    // Only read, or not done.
    { reads: 'web/page.ts' },
    { ...write('web/page.ts'), fails: true },
    // Through a link: the file is somewhere else.
    write('linked/page.ts'),
    write('web/a/out/new.ts'),
    // Not a repository any more.
    write('cut/c.ts'),
    { remove: 'cut/.git', quiet: true },
    // Outside the project.
    write('../beside.ts'),
  )
  assert.deepEqual(tab.notes(turn.id), [])
  await tab.chat.restoreTurn(turn.id)
  assert.deepEqual(tab.notes(turn.id), [])
  tab.has({ 'app.ts': 'old\n', 'src/new.ts': null })
  // A repository made in the turn: its files are among the changes, and Undo's own note is all.
  const made = await tab.ask(write('made/m.ts'), { git: 'made', args: ['init', '-q'] })
  assert.deepEqual(made.changed, ['made/m.ts'])
  assert.deepEqual(tab.notes(made.id), [])
  await tab.chat.restoreTurn(made.id)
  assert.deepEqual(tab.notes(made.id), [left('made')])
  await tab.close()
})
