import type { SessionUpdate } from '@agentclientprotocol/sdk'
import type { Retrying } from '../shared/types'

// An agent whose model's server fails asks again by itself, for up to 3 minutes. Claude Code and
// Codex each say so in their own way. No Electron here, so tests can load it on its own.

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * What went wrong, from the server's HTTP status: null when there was no answer to have one. Short,
 * so that the line fits the chat as wide as it opens and nothing above it moves.
 */
function whyFrom(status: unknown) {
  switch (status) {
    case null:
      return 'The agent’s connection failed.'
    case 401:
    case 403:
      return 'Your sign-in or key failed.'
    case 429:
      return 'The agent hit a rate limit.'
    case 529:
      return BUSY
    default:
      return 'The agent’s servers failed.'
  }
}

const BUSY = 'The agent’s servers are busy.'

function retrying(why: string, attempt: unknown, of: unknown): Retrying | null {
  return Number.isInteger(attempt) && Number.isInteger(of)
    ? { why, attempt: attempt as number, of: of as number }
    : null
}

/** Claude Code's `api_retry`: its own model request failed, and it asks again. */
export function claudeRetry(message: Record<string, unknown>) {
  if (message.subtype !== 'api_retry') return null
  const why = message.no_response ? 'The agent got no answer.' : whyFrom(message.error_status)
  return retrying(why, message.attempt, message.max_retries)
}

/**
 * The same for a subagent Claude waits for, which comes with the progress of the `call` that
 * started it: which subagent, and its retry. Its next progress without one says that it goes on.
 * Of subagents left working in the background Claude Code says nothing.
 */
export function claudeSubagentRetry(message: Record<string, unknown>) {
  const { type, parent_tool_use_id: call, subagent_retry: retry } = message
  if (type !== 'tool_progress' || typeof call !== 'string') return null
  if (!isRecord(retry)) return { call, subagent: null, retry: null }
  const { agent_id: subagent, error_status, attempt, max_retries } = retry
  const said = retrying(whyFrom(error_status), attempt, max_retries)
  return said && typeof subagent === 'string' ? { call, subagent, retry: said } : null
}

/**
 * Codex's error that it `willRetry`, which codex-acp passes on beside the session's own news. Its
 * message is "Reconnecting... 2/5", and a server's 500 has no status, only Codex's words for it.
 */
export function codexRetry(update: SessionUpdate) {
  if (update.sessionUpdate !== 'session_info_update') return null
  const codex = update._meta?.codex
  const error = isRecord(codex) ? codex.error : null
  if (!isRecord(error) || error.willRetry !== true) return null
  const [, attempt, of] = /(\d+)\/(\d+)$/.exec(String(error.message)) ?? []
  const info = isRecord(error.codexErrorInfo) ? Object.values(error.codexErrorInfo)[0] : null
  const status = isRecord(info) ? (info.httpStatusCode ?? null) : undefined
  const busy = /experiencing high demand/.test(String(error.additionalDetails))
  return retrying(busy ? BUSY : whyFrom(status), Number(attempt), Number(of))
}
