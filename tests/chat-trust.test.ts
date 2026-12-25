import { expect, test } from 'bun:test'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'

test('a canvas the user hasn’t trusted asks at each message and starts no agent until they agree', async () => {
  const result = await promisify(execFile)(process.execPath, [
    join(import.meta.dirname, 'fast', 'chat-trust.ts'),
  ])
  expect(result.stdout).toContain('A canvas’s chat asks before its agent starts passed.')
  expect(result.stderr).toBe('')
}, 10_000)
