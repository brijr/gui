import { expect, test } from 'bun:test'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'

// Half a narrow card had no room for "Don’t allow" beside Ctrl+Backspace: on Windows and Linux
// the refusal read "Don’t a…".
for (const system of ['mac', 'windows', 'linux'])
  test(`a permission card has room for the words and keys of its options on ${system}`, async () => {
    const file = join(import.meta.dirname, 'fast', 'permission-options.tsx')
    const { stdout } = await promisify(execFile)(process.execPath, [file, system])
    expect(stdout).toBe(`Permission options on ${system} passed.\n`)
  }, 20_000)
