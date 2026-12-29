import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { Checkpoints, check, dialogs, open, userData } from './setup'

const WAIT = /Wait for the agent in another tab on this folder/

// Two tabs on one folder. What an undo changes while the other tab's agent works would count as that
// agent's work, and undoing that would bring it back.
await check('Undo and Redo beside a turn in another tab', async () => {
  const start = { 'app.ts': 'old\n', 'b.ts': 'old\n' }
  const [tab, other] = [await open('shared', start), await open('shared', start)]
  await tab.turn({ 'app.ts': 'one\n' })
  const first = await tab.turn({ 'app.ts': 'two\n' })

  /** A turn in the other tab, with `during` in the middle of it */
  const turnBeside = async (text: string, during: () => Promise<void>) => {
    const write = async () => {
      other.put({ 'b.ts': text })
      await during()
      return true
    }
    const edit = { before: 'old', after: 'new' }
    const file = join(userData, 'shared', 'b.ts')
    assert.equal(await other.chat.writeTextEdit(edit, file, write), true)
    return other.chat.snapshot().turns.at(-1)
  }
  const beside = await turnBeside('beside\n', () =>
    assert.rejects(tab.chat.restoreTurn(first), WAIT),
  )
  tab.has({ 'app.ts': 'two\n', 'b.ts': 'beside\n' })
  assert.deepEqual(
    beside?.changes?.map(({ path }) => path),
    ['b.ts'],
  )
  assert.equal(tab.chat.busy, false)
  // Over, it goes, and undoing the other turn leaves it so.
  await tab.chat.restoreTurn(first)
  tab.has({ 'app.ts': 'one\n', 'b.ts': 'beside\n' })
  await other.chat.restoreTurn(beside?.id ?? '')
  tab.has({ 'app.ts': 'one\n', 'b.ts': 'old\n' })

  await turnBeside('again\n', () => assert.rejects(tab.chat.redo(), WAIT))
  tab.has({ 'app.ts': 'one\n', 'b.ts': 'again\n' })
  await tab.chat.redo()
  tab.has({ 'app.ts': 'two\n', 'b.ts': 'again\n' })

  // Nor does a turn in the other tab begin under an undo, for as long as its question is open.
  const store = new Checkpoints(join(userData, 'shared'), join(userData, 'store'), process.env)
  const turnBegins = () => {
    const slot = store.turnSlot()
    let begun = false
    void slot.ready.then(() => {
      begun = true
      slot.release()
    })
    return () => sleep(20).then(() => begun)
  }
  const askedToUndo = async () => {
    let answer = () => {}
    const open = new Promise<void>((resolve) => {
      dialogs.whileAsked = () => {
        resolve()
        return new Promise<void>((done) => {
          answer = done
        })
      }
    })
    const undoing = tab.chat.restoreTurn(first)
    await open
    assert.deepEqual(dialogs.asked.splice(0), [['app.ts']])
    return { undoing, answer }
  }
  writeFileSync(join(userData, 'shared', 'app.ts'), 'mine\n')
  const question = await askedToUndo()
  const waits = turnBegins()
  assert.equal(await waits(), false)
  // New chat and back under the question: the next undo waits for the first, and each lets go.
  await tab.chat.reset()
  await tab.chat.openArchived(tab.chat.meta.archived?.id ?? '')
  await assert.rejects(tab.chat.restoreTurn(first), WAIT)
  assert.equal(await waits(), false)
  question.answer()
  await question.undoing
  assert.equal(await waits(), true)
  // A tab closed under the question doesn't keep the folder.
  await askedToUndo()
  const waitsAgain = turnBegins()
  assert.equal(await waitsAgain(), false)
  await tab.close()
  assert.equal(await waitsAgain(), true)
  tab.has({ 'app.ts': 'mine\n', 'b.ts': 'again\n' })
  await other.close()
})
