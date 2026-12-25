import { expect, test } from 'bun:test'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'

test('neither a damaged recent-projects.json nor a drive that doesn’t answer stops the start screen', async () => {
  const result = await promisify(execFile)(process.execPath, [
    join(import.meta.dirname, 'fast', 'recent.ts'),
  ])
  expect(result.stdout).toContain('Damaged recent projects passed.')
  expect(result.stdout).toContain('Recent projects on a dead drive passed.')
  expect(result.stderr).toBe('')
}, 10_000)
