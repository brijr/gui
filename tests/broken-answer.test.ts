import { expect, test } from 'bun:test'
import type { SessionUpdate } from '@agentclientprotocol/sdk'
import type { AgentDefinition } from '../src/main/agents'
import { BrokenAnswer } from '../src/main/broken-answer'
import { sessionMeta } from '../src/main/session-meta'

// The orders things came in from Claude Code 2.1.358 and 2.1.296, against a local server that
// broke off at each of these places. A letter is a message, whose words come a piece at a time.

type Heard = Record<string, unknown>
const FAILS: Heard = { type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 10 }
const ASKS: Heard = { type: 'system', subtype: 'status', status: 'requesting' }
const part = (id: string, parent: string | null = null): Heard => ({
  type: 'assistant',
  message: { id },
  parent_tool_use_id: parent,
})
const words = (messageId?: string) =>
  ({
    sessionUpdate: 'agent_message_chunk',
    messageId,
    content: { type: 'text', text: 'word ' },
  }) as SessionUpdate
const thinks = (messageId: string) =>
  ({ ...words(messageId), sessionUpdate: 'agent_thought_chunk' }) as SessionUpdate
const STEP = { sessionUpdate: 'tool_call', toolCallId: '1', title: 'Look' } as SessionUpdate

/** The messages that went, in order. */
function gone(...events: (Heard | SessionUpdate)[]) {
  const answer = new BrokenAnswer()
  return events.flatMap((event) => {
    if ('sessionUpdate' in event) return answer.before(event as SessionUpdate) ?? []
    answer.hear(event)
    return []
  })
}

test('Claude is asked to say which parts of its answer are finished', () => {
  const meta = sessionMeta({ id: 'claude' } as AgentDefinition, 'auto', null) as {
    claudeCode: { emitRawSDKMessages: unknown[] }
  }
  expect(meta.claudeCode.emitRawSDKMessages).toContainEqual({ type: 'assistant' })
})

test('a message that broke off goes as it’s written again', () => {
  expect(gone(ASKS, words('a'), words('a'), FAILS, words('b'))).toEqual(['a'])
  // Again and again, also when asking fails before it says anything.
  expect(
    gone(ASKS, words('a'), FAILS, FAILS, words('b'), FAILS, words('c'), part('c'), words('d')),
  ).toEqual(['a', 'b'])
  // Written again it can begin with thinking.
  expect(gone(ASKS, words('a'), FAILS, thinks('b'), words('b'))).toEqual(['a'])
  // Its last words can come just after the news that it broke off.
  expect(gone(ASKS, words('a'), FAILS, words('a'), words('b'))).toEqual(['a'])
  expect(gone(ASKS, words('a'), FAILS, words('a'))).toEqual([])
})

test('a message stays until another begins in its place', () => {
  expect(gone(ASKS, words('a'), FAILS, FAILS)).toEqual([])
  expect(gone(ASKS, words('a'), FAILS, words(undefined))).toEqual([])
  expect(gone(ASKS, words('a'), FAILS, words(undefined), FAILS, words('b'))).toEqual([])
})

test('nothing finished ever goes', () => {
  // A paragraph is whole and the next breaks off: Claude Code keeps both and goes on from there.
  expect(gone(ASKS, words('a'), part('a'), words('a'), ASKS, words('b'))).toEqual([])
  // The same, should it say that it asks again.
  expect(gone(ASKS, words('a'), part('a'), words('a'), FAILS, words('b'))).toEqual([])
  expect(gone(ASKS, words('a'), FAILS, part('a'), words('b'))).toEqual([])
  // Its words can come just after the news that they're whole.
  expect(gone(ASKS, part('a'), words('a'), FAILS, words('b'))).toEqual([])
  // Words before a step, and a retry before any words of the next message.
  expect(gone(ASKS, words('a'), part('a'), STEP, ASKS, FAILS, words('b'))).toEqual([])
  // Were no part ever said to be whole, a step or the next question would still tell.
  expect(gone(ASKS, words('a'), STEP, FAILS, words('b'))).toEqual([])
  expect(gone(ASKS, words('a'), ASKS, FAILS, words('b'))).toEqual([])
  expect(gone(ASKS, words('a'), FAILS, STEP, words('b'))).toEqual([])
  expect(gone(ASKS, words('a'), FAILS, ASKS, words('b'))).toEqual([])
  // Another message begins with thinking, and breaks off.
  expect(gone(ASKS, words('a'), thinks('b'), FAILS, words('c'))).toEqual([])
})

test('thinking that broke off stays, and a subagent’s messages say nothing of the agent’s', () => {
  expect(gone(ASKS, thinks('a'), FAILS, thinks('b'), words('b'))).toEqual([])
  expect(gone(ASKS, words('a'), part('a', 'call'), FAILS, words('b'))).toEqual(['a'])
  expect(gone(ASKS, words('a'), { ...FAILS, parent_tool_use_id: 'call' }, words('b'))).toEqual([])
})
