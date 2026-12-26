import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { Checkpoints, check, dialogs, holdCheckout, open, userData } from './setup'

const { pullFastForward } = await import('../../../src/main/pull')

// A pull never overlaps a turn, undo or redo in its checkout: not in a tab on a folder of it,
// nor in one opened meanwhile.
await check('A pull between turns', async () => {
  const start = { 'app.ts': 'old\n', 'b.ts': 'old\n' }
  const tab = await open('pull', start)
  const top = join(userData, 'pull')
  const inner = await open('pull/site', start)
  const beside = await open('pull-too', start)
  const [first, there] = [await tab.turn({ 'b.ts': 'turn\n' }), await inner.turn(start)]
  const release = holdCheckout(top)
  assert.ok(release)
  // Two pulls at once: the second doesn't wait.
  assert.equal(holdCheckout(top), null)
  const later = await open('pull/lib', start)
  const edit = { before: 'old', after: 'new' }
  for (const { chat } of [tab, inner, later]) {
    assert.equal(await chat.writeTextEdit(edit, 'app.ts', async () => true), false)
  }
  for (const undo of [tab.chat.restoreTurn(first), inner.chat.restoreTurn(there)]) {
    await assert.rejects(undo, /Wait for the new commits/)
  }
  await beside.turn({ 'b.ts': 'beside\n' })
  // A message sent meanwhile starts once the new commits are in.
  const store = join(userData, 'store')
  const slot = new Checkpoints(join(top, 'lib'), store, process.env).turnSlot()
  let ready = false
  void slot.ready.then(() => {
    ready = true
  })
  await sleep(20)
  assert.equal(ready, false)
  release()
  await sleep(20)
  assert.equal(ready, true)
  assert.equal(holdCheckout(top), null)
  slot.release()
  await sleep(20)

  const write = async () => {
    assert.equal(holdCheckout(top), null)
    return true
  }
  assert.equal(await inner.chat.writeTextEdit(edit, 'app.ts', write), true)
  await sleep(20)
  holdCheckout(top)?.()
  await tab.chat.restoreTurn(first)
  tab.has(start)
  for (const each of [tab, inner, beside, later]) await each.close()
})

// New commits that came in between two messages, with a newer version of a file the first one
// changed: going back to before that one would take it away, so Undo asks.
await check('The question about new commits between two messages', async () => {
  const start = { 'app.ts': 'old\n', 'b.ts': 'old\n' }
  const tab = await open('pulled', start)
  const [mine, theirs] = [join(userData, 'pulled'), join(userData, 'theirs')]
  const remote = join(userData, 'pulled.git')
  const config = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
  const env = { PATH: process.env.PATH, HOME: userData, ...config }
  const git = (cwd: string, ...args: string[]) => {
    const user = ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid']
    const own = ['-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false']
    execFileSync('git', [...user, ...own, ...args], { cwd, env, stdio: 'pipe' })
  }
  const commit = (cwd: string) => {
    git(cwd, 'add', '--all')
    git(cwd, 'commit', '--quiet', '--message', 'Changes')
  }
  git(mine, 'init', '--quiet', '--initial-branch=main')
  commit(mine)
  git(userData, 'clone', '--quiet', '--bare', mine, remote)
  git(mine, 'remote', 'add', 'origin', remote)

  const first = await tab.turn({ 'app.ts': 'first\n' })
  commit(mine)
  git(mine, 'push', '--quiet', '--set-upstream', 'origin', 'main')
  git(userData, 'clone', '--quiet', remote, theirs)
  writeFileSync(join(theirs, 'app.ts'), 'newer\n')
  commit(theirs)
  git(theirs, 'push', '--quiet')
  const outcome = await pullFastForward(mine, env, {
    alone: (top, work) => {
      const release = holdCheckout(top)
      return release && work().finally(release)
    },
  })
  assert.deepEqual(outcome, { ok: true, got: true })
  tab.has({ ...start, 'app.ts': 'newer\n' })

  const second = await tab.turn({ 'b.ts': 'second\n' })
  dialogs.answer = 1
  await tab.chat.restoreTurn(first)
  assert.deepEqual(dialogs.asked.splice(0), [['app.ts']])
  tab.has({ 'app.ts': 'newer\n', 'b.ts': 'second\n' })
  // The second message has nothing of theirs.
  await tab.chat.restoreTurn(second)
  assert.deepEqual(dialogs.asked, [])
  tab.has({ 'app.ts': 'newer\n', 'b.ts': 'old\n' })
  await tab.chat.redo()
  // While the question is open, no pull starts under it (`ProjectTab.pullBranch`).
  let busy = false
  dialogs.whileAsked = () => {
    busy = tab.chat.busy
  }
  dialogs.answer = 0
  await tab.chat.restoreTurn(first)
  dialogs.whileAsked = () => {}
  assert.equal(busy, true)
  assert.deepEqual(dialogs.asked.splice(0), [['app.ts']])
  tab.has(start)
  await tab.close()
})
