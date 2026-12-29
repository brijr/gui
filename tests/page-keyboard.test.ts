import { expect, test } from 'bun:test'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'

// Each system in a process of its own: which one it is is decided as the code loads.
test.each(['windows', 'mac'])(
  'the page gone, stopped or crashed: who has the keyboard (%s)',
  async (system) => {
    const result = await promisify(execFile)(process.execPath, [
      join(import.meta.dirname, 'fast', 'page-keyboard.ts'),
      system,
    ])
    expect(result.stdout).toContain(`Keyboard on ${system} passed.`)
    expect(result.stderr).toBe('')
  },
  10_000,
)
