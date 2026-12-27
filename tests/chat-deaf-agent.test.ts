import { expect, test } from 'bun:test'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'

test('Stop and New chat end a reply whose agent no longer reads', async () => {
  const result = await promisify(execFile)(process.execPath, [
    join(import.meta.dirname, 'fast', 'chat-deaf-agent.ts'),
  ])
  expect(result.stdout).toContain('An agent that no longer reads passed.')
  expect(result.stderr).toBe('')
  for (const left of result.stdout.match(/^Left behind: .*/gm) ?? []) console.warn(left)
}, 120_000)
