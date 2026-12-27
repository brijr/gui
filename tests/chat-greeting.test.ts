import { expect, test } from 'bun:test'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'

test('what an agent says by itself as a chat starts is no part of its first reply', async () => {
  const result = await promisify(execFile)(process.execPath, [
    join(import.meta.dirname, 'fast', 'chat-greeting.ts'),
  ])
  expect(result.stdout).toContain('A greeting passed.')
  expect(result.stderr).toBe('')
}, 60_000)
