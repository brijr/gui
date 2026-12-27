import assert from 'node:assert/strict'
import { cleanUp, scene } from './agent-chat'

// Pi's adapter says hello (its version, what's new) by itself as a chat starts, which is inside
// the first message's turn: it would open the reply.
const GREETING = 'pi v0.80.0\nWhat’s new: a lot'

try {
  await scene({ greets: GREETING, says: 'The reply.' }, async ({ controller, turn, over }) => {
    controller.send('Do it')
    await over()
    assert.deepEqual(
      turn()?.items.flatMap((item) => (item.kind === 'text' ? [item.text] : [])),
      ['The reply.'],
    )
  })
  console.log('A greeting passed.')
} finally {
  await cleanUp()
}
process.exit(process.exitCode ?? 0)
