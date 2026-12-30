import { expect, test } from 'bun:test'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'

// "/clear the hero" made Claude forget the chat, and with a newer adapter failed with
// "Invalid request: /clear would start a new conversation that this session can't follow."
test('a request that starts like /clear reaches Claude as a request', async () => {
  const result = await promisify(execFile)(process.execPath, [
    join(import.meta.dirname, 'fast', 'chat-clear.ts'),
  ])
  expect(result.stdout).toContain('A request that starts like /clear passed.')
}, 120_000)
