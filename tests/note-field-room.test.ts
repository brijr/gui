import { expect, test } from 'bun:test'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'

// "Enter Send · Shift Enter New line · Esc Close" was wider than the note field in Design mode,
// whose trash button then stood outside it on Windows and Linux.
for (const system of ['mac', 'windows', 'linux'])
  test(`the note field has room for its keys on ${system}`, async () => {
    const file = join(import.meta.dirname, 'fast', 'note-field-room.tsx')
    const { stdout } = await promisify(execFile)(process.execPath, [file, system])
    expect(stdout).toBe(`Note field on ${system} passed.\n`)
  }, 20_000)
