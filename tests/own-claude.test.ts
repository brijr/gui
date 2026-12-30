import { expect, test } from 'bun:test'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'

test('Gui’s own Claude Code offers today’s models, uses the one that’s picked, and an older one starts', async () => {
  const result = await promisify(execFile)(process.execPath, [
    join(import.meta.dirname, 'fast', 'own-claude.ts'),
  ])
  expect(result.stdout).toContain('Gui’s own Claude Code passed.')
}, 120_000)
