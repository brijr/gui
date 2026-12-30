import { expect, test } from 'bun:test'
import type { SessionUpdate } from '@agentclientprotocol/sdk'
import { claudeRetry, claudeSubagentRetry, codexRetry } from '../src/main/agent-retry'
import type { AgentDefinition } from '../src/main/agents'
import { sessionMeta } from '../src/main/session-meta'

// What Claude Code 2.1.358 and Codex 0.180.0 sent when a local server failed in each of these ways.

const NO_CONNECTION = 'The agent’s connection failed.'
const REFUSED = 'Your sign-in or key failed.'
const LIMITING = 'The agent hit a rate limit.'
const BUSY = 'The agent’s servers are busy.'
const PROBLEM = 'The agent’s servers failed.'

test('Claude is asked to tell of its retries, and of what says that it goes on', () => {
  const meta = sessionMeta({ id: 'claude' } as AgentDefinition, 'auto', null) as {
    claudeCode: { emitRawSDKMessages: unknown[] }
  }
  const asked = meta.claudeCode.emitRawSDKMessages
  expect(asked).toContainEqual({ type: 'system', subtype: 'api_retry' })
  expect(asked).toContainEqual({ type: 'system', subtype: 'thinking_tokens' })
  expect(asked).toContainEqual({ type: 'tool_progress' })
})

const claude = (error_status: unknown, more: object = {}) => ({
  type: 'system',
  subtype: 'api_retry',
  attempt: 2,
  max_retries: 10,
  retry_delay_ms: 1100,
  error_status,
  ...more,
})

test('why Claude asks again is told from its server’s answer', () => {
  const causes: [unknown, string][] = [
    [null, NO_CONNECTION],
    [401, REFUSED],
    [403, REFUSED],
    [408, PROBLEM],
    [429, LIMITING],
    [500, PROBLEM],
    [503, PROBLEM],
    [529, BUSY],
    [undefined, PROBLEM],
  ]
  for (const [status, why] of causes)
    expect(claudeRetry(claude(status))).toEqual({ why, attempt: 2, of: 10 })
  expect(claudeRetry(claude(null, { no_response: { waited_ms: 60_000 } }))?.why).toBe(
    'The agent got no answer.',
  )
})

test('only a retry of Claude’s with its count is one', () => {
  expect(claudeRetry(claude(500, { subtype: 'status' }))).toBeNull()
  expect(claudeRetry(claude(500, { attempt: undefined }))).toBeNull()
  expect(claudeRetry(claude(500, { max_retries: '10' }))).toBeNull()
})

const progress = (more: object = {}) => ({
  type: 'tool_progress',
  tool_use_id: 'agent_msg_3',
  tool_name: 'Agent',
  parent_tool_use_id: 'toolu_3_0',
  elapsed_time_seconds: 0,
  ...more,
})

test('a subagent’s retry is told apart from its going on, and from anything else', () => {
  const subagent_retry = {
    agent_id: 'a6289af6b8e337a42',
    attempt: 1,
    max_retries: 10,
    retry_delay_ms: 554,
    error_status: 529,
  }
  expect(claudeSubagentRetry(progress({ subagent_retry }))).toEqual({
    call: 'toolu_3_0',
    subagent: 'a6289af6b8e337a42',
    retry: { why: BUSY, attempt: 1, of: 10 },
  })
  expect(claudeSubagentRetry(progress())).toEqual({
    call: 'toolu_3_0',
    subagent: null,
    retry: null,
  })
  // One that can't be read isn't a sign that it goes on.
  expect(claudeSubagentRetry(progress({ subagent_retry: { agent_id: 'a' } }))).toBeNull()
  expect(claudeSubagentRetry(progress({ parent_tool_use_id: null }))).toBeNull()
  expect(claudeSubagentRetry({ ...progress(), type: 'system' })).toBeNull()
})

const codex = (httpStatusCode: number | null, additionalDetails: string, more: object = {}) =>
  ({
    sessionUpdate: 'session_info_update',
    _meta: {
      codex: {
        error: {
          message: 'Reconnecting... 2/5',
          codexErrorInfo: { responseStreamDisconnected: { httpStatusCode } },
          additionalDetails,
          willRetry: true,
          ...more,
        },
      },
    },
  }) as SessionUpdate

test('why Codex asks again is told from its error', () => {
  const lost = 'stream disconnected before completion: error sending request'
  const demand = 'We’re currently experiencing high demand, which may cause temporary errors.'
  const causes: [number | null, string, string][] = [
    [null, lost, NO_CONNECTION],
    [null, demand, BUSY],
    [429, 'exceeded retry limit, last status: 429 Too Many Requests', LIMITING],
    [503, 'unexpected status 503 Service Unavailable', PROBLEM],
    [529, 'unexpected status 529 <unknown status code>', BUSY],
  ]
  for (const [status, details, why] of causes)
    expect(codexRetry(codex(status, details))).toEqual({ why, attempt: 2, of: 5 })
  // An error of a kind that has no server's answer in it.
  expect(codexRetry(codex(null, 'x', { codexErrorInfo: 'other' }))?.why).toBe(PROBLEM)
})

test('an error Codex gives up on, and any other news of its session, is no retry', () => {
  expect(codexRetry(codex(500, 'x', { willRetry: false }))).toBeNull()
  expect(codexRetry(codex(500, 'x', { message: 'Reconnecting...' }))).toBeNull()
  expect(codexRetry({ sessionUpdate: 'session_info_update', title: 'A name' })).toBeNull()
  const elsewhere = { ...codex(500, 'x'), sessionUpdate: 'usage_update' } as SessionUpdate
  expect(codexRetry(elsewhere)).toBeNull()
})
