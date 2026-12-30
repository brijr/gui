import { meetsVersion } from './agent-binaries'
import type { AgentDefinition, PermissionPolicy } from './agents'
import { ASK_FIRST_TOOLS, GUI_TOOL_NAMES, MCP_SERVER_NAME } from './mcp-server'

/** The first Claude Code that reads a session's settings (and, from 2.1.326, its tools) from stdin */
const READS_FROM_STDIN = '2.1.327'

/**
 * `_meta` for session/new and session/load. Claude asks before calling MCP tools; Gui's
 * own tools work inside the preview or wait for the user (a new start command, a proposed
 * commit), so allow them up front by exact name, all but ASK_FIRST_TOOLS, which an `ask`
 * rule keeps asking about in Claude's own Auto mode too (a page's address can carry data
 * out), so Ask leaves them to the user. Other agents ask Gui as they do for any tool (chat.ts
 * `autoAnswer`); Codex goes by the tools' marks (mcp-server.ts, PAGE_ACTIONS). Agents that take
 * Ask or Auto only as a session starts (Grok) get it here. `cliVersion` is that of the Claude Code
 * it runs on; null when Gui doesn't know it.
 */
export function sessionMeta(
  agent: AgentDefinition,
  policy: PermissionPolicy | undefined,
  cliVersion: string | null,
) {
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
      // `status` says when it asks its model, and `init` which Claude Code it is. What it refused
      // without asking says whether its Auto works here at all (agent.ts `NO_CHECK`), and its
      // warnings come with a mark only here (`NO_CHECK_WARNING`).
      // That its model's server failed and it asks again comes as `api_retry`, for a subagent with
      // `tool_progress`; its thinking, which isn't shown, says that it goes on (agent-retry.ts).
      // `assistant` is a finished part of its answer (broken-answer.ts).
      emitRawSDKMessages: [
        ...[
          'session_state_changed',
          'status',
          'init',
          'permission_denied',
          'informational',
          'api_retry',
          'thinking_tokens',
        ].map((subtype) => ({ type: 'system', subtype })),
        { type: 'tool_progress' },
        { type: 'assistant' },
      ],
      options: {
        allowedTools,
        settings: {
          permissions: { ask },
          // While Claude plans, in Manual too, its safety check decides instead of the user, or
          // refuses everything where it can't run. In Ask the user decides.
          ...(policy === 'ask' && { useAutoModeDuringPlan: false }),
        },
        // Claude Code's adapter asks for a guess at the user's next message after every turn. The
        // model reads the whole conversation again for it, and Gui doesn't show it.
        promptSuggestions: false,
        // Where its safety check doesn't run, Claude would ask instead of refusing. Auto says yes to
        // what it asks, so everything would run unchecked. Refused, the chat goes over to Ask
        // (agent.ts `NO_CHECK`).
        askWhenAutoModeCannotCheck: false,
        // The adapter hands both over on stdin, which an older Claude Code of the user's can't take:
        // it wouldn't start. It gets them on its command line, as it always did.
        ...(cliVersion !== null &&
          !meetsVersion(cliVersion, READS_FROM_STDIN) && {
            settingsDelivery: 'argv',
            mcpServersDelivery: 'argv',
          }),
      },
    },
  }
}
