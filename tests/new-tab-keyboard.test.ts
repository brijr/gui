import { expect, test } from 'bun:test'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'

// Real keys, on Windows and Linux: after New Tab no shortcut worked until a click. On a Mac, Tab
// and Esc went to the hidden chat.
// Each system in a process of its own: which one it is is decided as the code loads.
test.each(['windows', 'mac'])(
  'whether a new tab’s chat, which loads out of sight, takes the keyboard (%s)',
  async (system) => {
    const result = await promisify(execFile)(process.execPath, [
      join(import.meta.dirname, 'fast', 'new-tab-keyboard.ts'),
      system,
    ])
    expect(result.stdout).toContain(`New tab on ${system} passed.`)
    expect(result.stderr).toBe('')
  },
  10_000,
)
