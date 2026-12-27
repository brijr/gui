import type { AgentDefinition, PermissionPolicy } from './agents'
import { ASK_FIRST_TOOLS, GUI_TOOL_NAMES, MCP_SERVER_NAME } from './mcp-server'

/**
 * `_meta` for session/new and session/load. Claude asks before calling MCP tools; Gui's
 * own tools work inside the preview or wait for the user (a new start command, a proposed
 * commit), so allow them up front by exact name, all but ASK_FIRST_TOOLS, which an `ask`
 * rule keeps asking about in Claude's own Auto mode too (a page's address can carry data
 * out), so Ask leaves them to the user. Other agents ask Gui as they do for any tool (chat.ts
 * `autoAnswer`); Codex goes by the tools' marks (mcp-server.ts, PAGE_ACTIONS). Agents that take
 * Ask or Auto only as a session starts (Grok) get it here.
 */
export function sessionMeta(agent: AgentDefinition, policy: PermissionPolicy | undefined) {
  const permissions = policy ? agent.permissions?.sessionMeta?.[policy] : undefined
  if (agent.id !== 'claude') return permissions
  const named = (tool: string) => `mcp__${MCP_SERVER_NAME}__${tool}`
  const allowedTools = GUI_TOOL_NAMES.filter((tool) => !ASK_FIRST_TOOLS.has(tool)).map(named)
  const ask = [...ASK_FIRST_TOOLS].map(named)
  return {
    ...permissions,
    claudeCode: {
      // Whether Claude is working or idle, as Claude Code itself says (agent.ts `working`): it also
      // goes on by itself, once a command it left running ends, and nothing else says when that's over.
      // `status` says when it asks its model, and `init` which Claude Code it is.
      emitRawSDKMessages: ['session_state_changed', 'status', 'init'].map((subtype) => ({
        type: 'system',
        subtype,
      })),
      options: {
        allowedTools,
        settings: { permissions: { ask } },
        // Claude Code's adapter asks for a guess at the user's next message after every turn. The
        // model reads the whole conversation again for it, and Gui doesn't show it.
        promptSuggestions: false,
      },
    },
  }
}
