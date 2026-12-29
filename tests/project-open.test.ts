import { expect, test } from 'bun:test'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'

test('a project opens without the login shell unless nothing says its package manager, and without the recent projects', async () => {
  const result = await promisify(execFile)(process.execPath, [
    join(import.meta.dirname, 'fast', 'project-open.ts'),
  ])
  expect(result.stdout).toContain('Opening without the login shell passed.')
  expect(result.stdout).toContain('Opening with the default package manager passed.')
  expect(result.stdout).toContain('Opening while the recent projects can’t be read passed.')
  expect(result.stderr).toBe('')
}, 10_000)
