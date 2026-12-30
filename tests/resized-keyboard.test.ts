import { expect, test } from 'bun:test'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'

// Each system in a process of its own: which one it is is decided as the code loads.
test.each(['windows', 'mac'])(
  'the window made smaller than where the chat was: who has the keyboard (%s)',
  async (system) => {
    const result = await promisify(execFile)(process.execPath, [
      join(import.meta.dirname, 'fast', 'resized-keyboard.ts'),
      system,
    ])
    expect(result.stdout).toContain(`Smaller window on ${system} passed.`)
    expect(result.stderr).toBe('')
  },
  10_000,
)
