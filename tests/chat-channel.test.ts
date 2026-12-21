import { expect, test } from 'bun:test'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'

test('a channel message gets a turn of its own, and nothing in it is approved for the user', async () => {
  const result = await promisify(execFile)(process.execPath, [
    join(import.meta.dirname, 'fast', 'chat-channel.ts'),
  ])
  expect(result.stdout).toContain('Channel turn passed.')
  expect(result.stdout).toContain('Channel message during a turn passed.')
}, 15_000)
