import assert from 'node:assert/strict'
import { cleanUp } from './agent-chat'
import { next, texts, withClaude } from './claude-chat'

try {
  // The stand-in refuses these at the start of a message, as Claude Code's adapter does.
  await withClaude([], async ({ controller, over, turn }) => {
    for (const text of ['/clear the hero', '/new header please', '/reset the form']) {
      next(['writes:a=Sure.'])
      controller.send(text)
      await over()
      assert.equal(turn()?.error, null)
      assert.deepEqual(texts(turn()), ['Sure.'])
      assert.equal(turn()?.prompt, text)
    }
  })
  console.log('A request that starts like /clear passed.')
} finally {
  await cleanUp()
}
