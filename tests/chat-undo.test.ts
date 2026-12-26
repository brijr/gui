import { expect, test } from 'bun:test'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'

test('undo and redo from the chat keep what no version holds, and say so', async () => {
  const result = await promisify(execFile)(process.execPath, [
    join(import.meta.dirname, 'fast', 'chat-undo.ts'),
  ])
  expect(result.stdout).toContain('Undoing a turn that un-ignored a folder passed.')
  expect(result.stdout).toContain('Undoing a turn that made a folder of a file passed.')
  expect(result.stdout).toContain('The question before an overwrite passed.')
  expect(result.stdout).toContain('The question about changes between two messages passed.')
  expect(result.stdout).toContain('Which changes between messages Undo asks about passed.')
  expect(result.stdout).toContain('Moving frames between messages passed.')
  expect(result.stdout).toContain('The question in a chat opened again passed.')
  expect(result.stdout).toContain('An undo that can’t tell what it would take passed.')
  expect(result.stderr).toBe('')
}, 60_000)
