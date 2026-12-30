import type { ToolCall } from '@agentclientprotocol/sdk'
import type { AgentId } from '../shared/types'
import { GUI_TOOL_NAMES, GUI_TOOL_TITLES, type GuiTool, MCP_SERVER_NAME } from './mcp-server'
import { ASK_FIRST } from './preview-interactions'

/**
 * Readable labels for Gui's own tools, which agents report by raw MCP name: each tool's
 * title, so a new tool has one too. A turn keeps the label it was shown with, so chats saved
 * before a tool was renamed or merged still read the same.
 */
export const GUI_TOOL_LABELS: Record<GuiTool, string> = GUI_TOOL_TITLES

const PREVIEW_TOOLS = GUI_TOOL_NAMES.join('|')
/**
 * Exact MCP identities for Gui's tools, anchored at both ends: shell command titles
 * are model-written text and must never be mistaken for a preview tool. Claude names a call's
 * tool beside its title: `mcp__gui__<tool>`. Codex reports every MCP call as an `execute` titled
 * `mcp.gui.<tool>`. Either only labels a call: nothing is ever approved by it. Codex's tools that
 * ask first (ASK_FIRST) read as the ones they stand in for.
 */
const CLAUDE_TOOL = new RegExp(`^mcp__${MCP_SERVER_NAME}__(${PREVIEW_TOOLS})$`)
const CODEX_TOOL = new RegExp(`^mcp\\.${MCP_SERVER_NAME}\\.(${PREVIEW_TOOLS})(?:${ASK_FIRST})?$`)
const ANY_TOOL = new RegExp(
  `^(?:mcp__${MCP_SERVER_NAME}__|mcp\\.${MCP_SERVER_NAME}\\.|${MCP_SERVER_NAME}[_.])(${PREVIEW_TOOLS})$`,
)

export function previewTool(
  agentId: AgentId,
  { title, kind, name }: Pick<ToolCall, 'title' | 'kind' | 'name'>,
): GuiTool | undefined {
  if (agentId === 'claude') return name?.match(CLAUDE_TOOL)?.[1] as GuiTool | undefined
  if (agentId === 'codex') return title.match(CODEX_TOOL)?.[1] as GuiTool | undefined
  // Other agents name MCP calls their own way, but a shell command (`execute`) is never one.
  if (kind === 'execute') return undefined
  return title.match(ANY_TOOL)?.[1] as GuiTool | undefined
}
