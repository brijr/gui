import type { SessionUpdate } from '@agentclientprotocol/sdk'

/**
 * Which of Claude's messages broke off and is written again from its start, so that the chat
 * doesn't show that start twice. When the connection is lost in the middle of a message, Claude
 * Code asks for it again only if no part of it was finished: else it keeps what there is and has
 * Claude go on from there. So a message goes only if none of its parts was reported finished
 * (`assistant`), nothing else was asked of the model since its words (`requesting`), and another
 * message has begun in its place. Whatever else happens, it stays: losing an answer is far worse
 * than showing its start twice. Codex says the same for a finished message, so its words all stay.
 */
export class BrokenAnswer {
  /** The message whose words come now, no part of which is finished */
  private open: string | null = null
  /** That one, once Claude Code asks for it again */
  private again: string | null = null
  /** The last message with a part that's finished: its words can still be on their way here */
  private whole: string | null = null

  /** Claude Code's own messages, in order. */
  hear(message: Record<string, unknown>) {
    if (typeof message.parent_tool_use_id === 'string') return
    if (message.type === 'assistant') {
      const { id } = message.message as { id?: string }
      this.whole = id ?? null
      if (this.open === this.whole) this.settle()
    } else if (message.status === 'requesting') this.settle()
    else if (message.subtype === 'api_retry') this.again = this.open
  }

  /** The agent's own next update: the message whose words go now, before it, or null. */
  before(update: SessionUpdate): string | null {
    const { sessionUpdate: kind } = update
    if (kind === 'tool_call' || kind === 'tool_call_update') this.settle()
    if (kind !== 'agent_message_chunk' && kind !== 'agent_thought_chunk') return null
    const id = update.messageId ?? null
    const broken = id !== null && id !== this.again ? this.again : null
    if (broken) this.settle()
    if (id !== this.open)
      this.open = kind === 'agent_message_chunk' && id !== this.whole ? id : null
    return broken
  }

  private settle() {
    this.open = null
    this.again = null
  }
}
