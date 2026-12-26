import { describe, expect, test } from 'bun:test'
import { execFile } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'

const folder = join(import.meta.dirname, 'fast', 'chat-undo')
const files = readdirSync(folder).filter((file) => file !== 'setup.ts')

// Each is a process of its own, most of whose time goes to waiting for git: see setup.ts.
describe('undo and redo from the chat keep what no version holds, and say so', () => {
  test.concurrent.each(files)(
    '%s',
    async (file) => {
      const result = await promisify(execFile)(process.execPath, [join(folder, file)])
      expect(result.stdout).toContain(' passed.')
      expect(result.stderr).toBe('')
    },
    60_000,
  )
})
