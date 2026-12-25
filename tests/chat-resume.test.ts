import { expect, test } from 'bun:test'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { describeFollowUp } from '../src/main/prompt'
import type { Turn } from '../src/shared/types'

test('a chat reopened after Gui closed mid-reply offers Resume, which follows up on that turn', async () => {
  const result = await promisify(execFile)(process.execPath, [
    join(import.meta.dirname, 'fast', 'chat-resume.ts'),
  ])
  expect(result.stdout).toContain('Resume passed.')
  expect(result.stdout).toContain('Resume while the agent needs setting up passed.')
  expect(result.stdout).toContain('Saving a streaming reply passed.')
  expect(result.stderr).toBe('')
}, 10_000)

test('a follow-up on a turn Gui closing cut short tells the agent it stopped partway', () => {
  const turn: Turn = {
    id: 't1',
    index: 1,
    prompt: 'Make the header blue',
    context: [],
    items: [{ kind: 'text', id: 'a', text: 'Changing the header.' }],
    status: 'cancelled',
    error: null,
    startedAt: 0,
    endedAt: 0,
    changes: null,
    changesUnknown: true,
    reverted: false,
  }
  const said = (blocks: ReturnType<typeof describeFollowUp>) =>
    blocks.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n')
  const partway = 'Gui closed while you were working on it, so you stopped partway.'
  expect(said(describeFollowUp({ ...turn, interrupted: true }, false))).toContain(
    `You replied:\n> Changing the header.\n${partway}`,
  )
  // Stopped by the user, it's an ordinary follow-up.
  expect(said(describeFollowUp(turn, false))).not.toContain('Gui closed')
})
