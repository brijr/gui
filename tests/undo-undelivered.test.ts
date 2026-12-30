import { expect, test } from 'bun:test'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'

test('an undo point leaves out files a cloud folder doesn’t deliver, and says so, without asking git for each', async () => {
  const { stdout } = await promisify(execFile)(process.execPath, [
    join(import.meta.dirname, 'fast', 'undo-undelivered.ts'),
  ])
  expect(stdout).toContain('Undo points with undelivered files passed.')
}, 60_000)
