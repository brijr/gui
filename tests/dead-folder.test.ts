import { expect, test } from 'bun:test'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'

// A process of its own: it stands in for the disk under everything Gui looks programs up with.
test('a folder on the PATH that doesn’t answer holds up neither the window nor other lookups', async () => {
  const file = join(import.meta.dirname, 'fast', 'dead-folder.ts')
  const { stdout } = await promisify(execFile)(process.execPath, [file])
  expect(stdout).toContain('dead folder: ok')
}, 30_000)
