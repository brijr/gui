import { expect, test } from 'bun:test'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'

test('a package.json changed while Gui installs or starts the app is acted on, once', async () => {
  const result = await promisify(execFile)(process.execPath, [
    join(import.meta.dirname, 'fast', 'late-change.ts'),
  ])
  expect(result.stdout).toContain('late change: ok')
}, 60_000)
