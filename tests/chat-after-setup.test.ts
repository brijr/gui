import { expect, test } from 'bun:test'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'

test('a message that failed for want of an agent goes out once there is one, and only then', async () => {
  const result = await promisify(execFile)(process.execPath, [
    join(import.meta.dirname, 'fast', 'chat-after-setup.ts'),
  ])
  expect(result.stdout).toContain('After setup passed.')
  expect(result.stderr).toBe('')
}, 60_000)
