import { expect, test } from 'bun:test'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'

test('what a running command prints stays out of the chat, its messages and its saves', async () => {
  const result = await promisify(execFile)(process.execPath, [
    join(import.meta.dirname, 'fast', 'unseen-output.ts'),
  ])
  expect(result.stdout).toContain('Unseen output passed.')
  expect(result.stderr).toBe('')
}, 10_000)
