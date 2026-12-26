import { expect, test } from 'bun:test'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'

// A process of its own: it stands in for the login shell of everything Gui starts.
test('a program installed while Gui is open is found on coming back, with one read at most', async () => {
  const file = join(import.meta.dirname, 'fast', 'installed-program.ts')
  const { stdout } = await promisify(execFile)(process.execPath, [file])
  expect(stdout).toContain('installed program: ok')
}, 60_000)
