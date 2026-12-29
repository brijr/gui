import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { check, open, repositoryIn } from './setup'

const start = { 'app.ts': 'old\n', 'web/page.tsx': 'old\n', 'lib/x.ts': 'old\n' }
const changed = { 'app.ts': 'turn\n', 'web/page.tsx': 'turn\n' }

// The app that's open has a repository of its own in the project, as `create-next-app` makes.
await check('Undoing changes to an app with a repository of its own', async () => {
  const tab = await open('inner', start, null, undefined, 'web')
  repositoryIn(join(tab.root, 'web'))
  const id = await tab.turn(changed)
  const files = tab.chat
    .snapshot()
    .turns[0].changes?.map(({ path, additions }) => [path, additions])
  assert.deepEqual(
    files,
    Object.keys(changed).map((path) => [path, 1]),
  )
  await tab.chat.restoreTurn(id)
  tab.has(start)
  await tab.chat.redo()
  tab.has({ ...start, ...changed })
  assert.deepEqual(tab.notes(id), [])
  await tab.close()
})

await check('What the message says of a repository', async () => {
  const tab = await open('inner-said', start, null, undefined, 'web')
  repositoryIn(join(tab.root, 'web'))
  const first = await tab.turn(changed)
  rmSync(join(tab.root, 'web/.git'), { recursive: true })
  const second = await tab.turn({ 'web/page.tsx': 'second\n' })
  repositoryIn(join(tab.root, 'lib'))
  repositoryIn(join(tab.root, 'web'))
  await tab.chat.restoreTurn(second)
  tab.has({ ...start, ...changed, 'web/page.tsx': 'second\n' })
  assert.deepEqual(tab.notes(second), [
    'Undo left web alone. Gui couldn’t safely change files there.',
  ])
  assert.deepEqual(tab.notes(first), [])
  await tab.chat.redo()
  const third = await tab.turn(changed)
  rmSync(join(tab.root, 'web/.git'), { recursive: true })
  await tab.turn({ 'app.ts': 'third\n' })
  await tab.chat.restoreTurn(third)
  // The user deleted that one.
  assert.deepEqual(tab.notes(third), [])
  await tab.close()
})

await check('What it says of one the turn deleted', async () => {
  const tab = await open('inner-deleted', { ...start, 'web/.git/HEAD': '' }, null, undefined, 'web')
  const id = await tab.turn({ ...changed, 'web/.git/HEAD': null, 'web/.git': null })
  await tab.chat.restoreTurn(id)
  tab.has(start)
  const said = 'Undo didn’t bring back the git history of web. Gui doesn’t record it.'
  assert.deepEqual(tab.notes(id), [said])
  repositoryIn(join(tab.root, 'web'))
  await tab.chat.redo()
  tab.has(changed)
  assert.deepEqual(tab.notes(id), [said])
  await tab.close()
})

// Gui may have been closed since, and then knows less of the folder than it did.
for (const by of ['turn', 'user']) {
  await check(
    `Redo after a restart and a new repository, the old one deleted by the ${by}`,
    async () => {
      const name = `inner-restart-${by}`
      const before = await open(name, start, null, undefined, 'web')
      repositoryIn(join(before.root, 'web'))
      const work = { ...changed, 'web/new.tsx': 'turn\n' }
      const id = await before.turn(by === 'turn' ? { ...work, 'web/.git': null } : work)
      before.put({ 'web/.git': null })
      await before.chat.restoreTurn(id)
      before.has({ ...start, 'web/new.tsx': null })
      const tab = await open(name, {}, await before.close(), undefined, 'web')
      repositoryIn(join(tab.root, 'web'))
      await tab.chat.redo()
      tab.has({ ...start, ...work })
      assert.deepEqual(tab.chat.snapshot().meta.redoTurnIds, [])
      await tab.close()
    },
  )
}

// One Redo brings back every message undone so far, from the version made before the first Undo.
await check('Undo while that version has nothing of the folder', async () => {
  for (const commit of [true, false]) {
    const tab = await open(`inner-merged-${commit}`, start, null, undefined, 'web')
    repositoryIn(join(tab.root, 'web'), commit)
    const work = { 'web/page.tsx': 'turn\n', 'web/new.tsx': 'turn\n' }
    const first = await tab.turn(work)
    const second = await tab.turn({ 'app.ts': 'second\n' })
    // Git can't record this, so the folder is a link in that version.
    const odd = {
      'web/.gitattributes': '*.txt working-tree-encoding=UTF-16LE-BOM\n',
      'web/o.txt': 'a',
    }
    tab.put(odd)
    const logged = console.error
    console.error = () => {}
    await tab.chat.restoreTurn(second)
    console.error = logged
    tab.put({ 'web/.gitattributes': null, 'web/o.txt': null })
    await tab.chat.restoreTurn(first)
    tab.has({ ...start, ...work })
    assert.deepEqual(tab.notes(first), [
      'Undo left web alone. Gui couldn’t safely change files there.',
    ])
    await tab.chat.redo()
    tab.has({ ...start, ...work, 'app.ts': 'second\n' })
    assert.deepEqual(tab.chat.snapshot().meta.redoTurnIds, [])
    await tab.close()
  }
})

await check('What Undo left alone for a repository is not in the way of Redo', async () => {
  const tab = await open('inner-made', start)
  // One the message makes: Undo leaves the folder as it is, and Redo has nothing to do there.
  const id = await tab.turn({ ...changed, 'web/.git/HEAD': 'ref: refs/heads/main\n' })
  await tab.chat.restoreTurn(id)
  tab.has({ ...start, 'web/page.tsx': 'turn\n' })
  await tab.chat.redo()
  tab.has({ ...start, ...changed })
  assert.deepEqual(tab.chat.snapshot().meta.redoTurnIds, [])
  assert.deepEqual(tab.notes(id), ['Undo left web alone. Gui couldn’t safely change files there.'])
  await tab.close()
})
