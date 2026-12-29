import assert from 'node:assert/strict'
import { cpSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { commit, git, left, start, uncovered, write } from '../undo-with-agent'
import { check } from './setup'

// Gui's versions don't have the files of a folder with a git repository of its own, such as an app
// that create-next-app made in the project. What a turn changes in there isn't among its changes,
// and Undo leaves it: the chat says so. An agent makes these turns, since only what it says it
// did tells of them.

await check('What only changed in there', async () => {
  const prepare = (root: string) => {
    commit(join(root, 'web'))
    commit(join(root, 'api'))
  }
  const tab = await start('only', prepare, { 'api/a.ts': 'old\n' })
  const first = await tab.ask(write('web/page.ts'))
  assert.deepEqual(first.changed, [])
  assert.deepEqual(tab.notes(first.id), [uncovered('web')])
  // Of each folder once in a chat, until Undo is asked for.
  const second = await tab.ask(write('web/a/b.ts'), write('api/a.ts'), write('app.ts'))
  assert.deepEqual(second.changed, ['app.ts'])
  assert.deepEqual(tab.notes(second.id), [uncovered('api')])
  await tab.chat.restoreTurn(second.id)
  assert.deepEqual(tab.notes(second.id), [uncovered('api'), left('web, api')])
  const kept = { 'web/page.ts': 'new\n', 'web/a/b.ts': 'new\n', 'api/a.ts': 'new\n' }
  tab.has({ 'app.ts': 'old\n', ...kept })
  await tab.chat.redo()
  tab.has({ 'app.ts': 'new\n', ...kept })
  // Undo to the first takes the second back too, and says it on the one it was asked on.
  await tab.chat.restoreTurn(first.id)
  assert.deepEqual(tab.notes(first.id), [uncovered('web'), left('web, api')])
  assert.deepEqual(tab.notes(second.id), [uncovered('api'), left('web, api')])
  tab.has({ 'app.ts': 'old\n', ...kept })
  await tab.close()
})

await check('A commit in there, which the project’s versions do have', async () => {
  const tab = await start('committed', (root) => commit(join(root, 'web')))
  const turn = await tab.ask(write('web/page.ts'), {
    git: 'web',
    args: ['commit', '-qam', 'second'],
  })
  assert.deepEqual(turn.changed, ['web'])
  await tab.chat.restoreTurn(turn.id)
  assert.deepEqual(tab.notes(turn.id), [uncovered('web'), left('web')])
  await tab.close()
})

await check('Other repositories in the project', async () => {
  const tab = await start(
    'others',
    (root) => {
      // Without a commit yet, there's nothing of it in a version at all.
      git(join(root, 'web'), 'init', '-q')
      // As a submodule or a worktree has it: a file that says where the repository is.
      commit(join(root, 'lib'))
      git(join(root, 'lib'), 'worktree', 'add', '-q', join(root, 'packages', 'copy'))
      // One in another: the outer one is what Undo leaves.
      cpSync(join(root, 'lib'), join(root, 'web', 'deep'), { recursive: true })
    },
    { 'lib/l.ts': 'old\n', 'lib/gone.ts': 'old\n' },
  )
  const turn = await tab.ask(
    write('web/deep/l.ts'),
    { remove: 'packages/copy/gone.ts' },
    { move: 'lib/l.ts', to: 'lib/moved.ts' },
  )
  assert.deepEqual(turn.changed, [])
  assert.deepEqual(tab.notes(turn.id), ['web', 'packages/copy', 'lib'].map(uncovered))
  await tab.chat.restoreTurn(turn.id)
  assert.equal(tab.notes(turn.id)?.at(-1), left('web, packages/copy, lib'))
  await tab.close()
})

await check('Text typed over in the page', async () => {
  const tab = await start('typed', (root) => commit(join(root, 'web')))
  const page = join(tab.root, 'web', 'page.ts')
  const edit = { before: 'old', after: 'new' }
  const written = await tab.chat.writeTextEdit(edit, page, async () => {
    writeFileSync(page, 'new\n')
    return true
  })
  assert.equal(written, true)
  const { id } = tab.chat.snapshot().turns[0]
  assert.deepEqual(tab.notes(id), [uncovered('web')])
  await tab.chat.restoreTurn(id)
  assert.equal(readFileSync(page, 'utf8'), 'new\n')
  assert.deepEqual(tab.notes(id), [uncovered('web'), left('web')])
  await tab.close()
})
