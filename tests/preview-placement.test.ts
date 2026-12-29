import { expect, test } from 'bun:test'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'

test('the preview keeps moving with a page that is slow to lay itself out', async () => {
  const result = await promisify(execFile)(process.execPath, [
    join(import.meta.dirname, 'fast', 'preview-placement.ts'),
  ])
  expect(result.stdout).toContain('A preview that keeps moving with a slow page passed.')
  expect(result.stdout).toContain('Another view, or none, passed.')
  expect(result.stderr).toBe('')
}, 30_000)
