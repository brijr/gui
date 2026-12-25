import { expect, test } from 'bun:test'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'

test('writing a message starts its agent, once, and only where Send would', async () => {
  const result = await promisify(execFile)(process.execPath, [
    join(import.meta.dirname, 'fast', 'chat-early-start.ts'),
  ])
  expect(result.stdout).toContain('Early start passed.')
  expect(result.stderr).toBe('')
}, 30_000)
