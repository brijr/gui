import assert from 'node:assert/strict'
import { lstatSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from '../../../src/main/process'
import { linkDirSync, unlinkDirSync } from '../../symlinks'
import { check, dialogs, open } from './setup'

const start = { 'app.ts': 'old\n', 'web/page.tsx': 'old\n', 'lib/x.ts': 'old\n' }
const changed = { 'app.ts': 'turn\n', 'web/page.tsx': 'turn\n' }
const init = (dir: string) => execFileSync('git', ['init', '--quiet'], { cwd: dir })
const commitIn = (cwd: string) => {
  const who = ['-c', 'user.name=a', '-c', 'user.email=a@a']
  execFileSync('git', [...who, 'commit', '--quiet', '--allow-empty', '-m', 'one'], { cwd })
}

// The app that's open has a repository of its own in the project, as `create-next-app` makes.
await check('Undoing changes to an app with a repository of its own', async () => {
  const tab = await open('inner', start, null, undefined, 'web')
  init(join(tab.root, 'web'))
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
  init(join(tab.root, 'web'))
  const first = await tab.turn(changed)
  rmSync(join(tab.root, 'web/.git'), { recursive: true })
  const second = await tab.turn({ 'web/page.tsx': 'second\n' })
  init(join(tab.root, 'lib'))
  init(join(tab.root, 'web'))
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
  init(join(tab.root, 'web'))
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
      init(join(before.root, 'web'))
      const work = { ...changed, 'web/new.tsx': 'turn\n' }
      const id = await before.turn(by === 'turn' ? { ...work, 'web/.git': null } : work)
      before.put({ 'web/.git': null })
      await before.chat.restoreTurn(id)
      before.has({ ...start, 'web/new.tsx': null })
      const tab = await open(name, {}, await before.close(), undefined, 'web')
      init(join(tab.root, 'web'))
      await tab.chat.redo()
      tab.has({ ...start, ...work })
      assert.deepEqual(tab.chat.snapshot().meta.redoTurnIds, [])
      await tab.close()
    },
  )
}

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
      if (app) init(join(tab.root, 'web'))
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

// One Redo brings back every message undone so far, from the version made before the first Undo.
await check('Undo while that version has nothing of the folder', async () => {
  for (const commit of [true, false]) {
    const tab = await open(`inner-merged-${commit}`, start, null, undefined, 'web')
    init(join(tab.root, 'web'))
    if (commit) commitIn(join(tab.root, 'web'))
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
    if (repository) {
      init(join(tab.root, 'tools'))
      commitIn(join(tab.root, 'tools'))
    }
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
