import { expect, test } from 'bun:test'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'

test('an answer that broke off and is written again shows once, and nothing else goes', async () => {
  const result = await promisify(execFile)(process.execPath, [
    join(import.meta.dirname, 'fast', 'chat-broken-answer.ts'),
  ])
  expect(result.stdout).toContain('An answer that broke off passed.')
  expect(result.stderr).toBe('')
  for (const left of result.stdout.match(/^Left behind: .*/gm) ?? []) console.warn(left)
}, 120_000)
