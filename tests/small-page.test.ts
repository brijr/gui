import { expect, test } from 'bun:test'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'

test('tooltips, Linux menus and the dock outline come back once their page’s process ended', async () => {
  const result = await promisify(execFile)(process.execPath, [
    join(import.meta.dirname, 'fast', 'small-pages.ts'),
  ])
  expect(result.stdout).toContain('Small pages passed.')
  expect(result.stderr).toBe('')
}, 30_000)
