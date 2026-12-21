/**
 * Claude Code channels (research preview): plugins that push messages, say from Telegram,
 * into a running session. Opt-in by `GUI_CLAUDE_CHANNELS`, a space or comma separated list
 * of `plugin:<name>@<marketplace>`. Anyone a channel lets through can prompt the agent, so
 * Gui never answers a permission request by itself in a turn a channel message is part of.
 */
export function claudeChannels(value = process.env.GUI_CLAUDE_CHANNELS): string[] {
  return (value ?? '').split(/[\s,]+/).filter((id) => /^plugin:[\w-]+@[\w.-]+$/.test(id))
}

export type ChannelEvent =
  | { type: 'message'; from: string; text: string }
  | { type: 'done'; failed: boolean }

/** The raw SDK messages that say a channel turn began or ended. */
export const CHANNEL_SDK_MESSAGES = [
  { type: 'user', origin: 'channel' },
  { type: 'result', origin: 'channel' },
]

interface SdkMessage {
  type?: unknown
  is_error?: unknown
  origin?: { kind?: unknown; server?: unknown }
  message?: { content?: unknown }
}

/** Reads the adapter's `_claude/sdkMessage`; null for anything that isn't a channel's. */
export function channelEvent(params: unknown): ChannelEvent | null {
  const message = (params as { message?: SdkMessage } | null)?.message
  if (message?.origin?.kind !== 'channel') return null
  if (message.type === 'result') return { type: 'done', failed: message.is_error === true }
  if (message.type !== 'user') return null
  const content = message.message?.content
  const raw = Array.isArray(content)
    ? content.map((block: { text?: unknown }) => block.text ?? '').join('')
    : String(content ?? '')
  // The CLI wraps the body in <channel source="…">; the chat shows only the body.
  const body = /^\s*<channel\b[^>]*>\n?([\s\S]*?)\n?<\/channel>\s*$/.exec(raw)?.[1] ?? raw
  const server = String(message.origin.server ?? 'channel')
  return {
    type: 'message',
    from: server.split(':').at(-1) ?? server,
    text: body.trim(),
  }
}
