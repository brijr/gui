/** Marks an MCP tool carries, which agents go by (tool-marks.test.ts). */
export interface Marks {
  readOnlyHint?: boolean
  destructiveHint?: boolean
  openWorldHint?: boolean
}

/**
 * Whether Codex asks before a tool with these marks, or has its reviewer judge it: its
 * `requires_mcp_tool_approval` (codex-rs/core/src/mcp_tool_call.rs), the same in 0.166 and 0.180
 * for marks that don't contradict each other.
 */
export const asksCodex = ({ readOnlyHint, destructiveHint, openWorldHint }: Marks) =>
  !readOnlyHint && ((destructiveHint ?? true) || (openWorldHint ?? true))

/** Every tool the server at `config` lists, with its marks. */
export async function listTools(config: object) {
  const { url, headers } = config as { url: string; headers: { name: string; value: string }[] }
  const reply = await fetch(url, {
    method: 'POST',
    headers: {
      ...Object.fromEntries(headers.map((header) => [header.name, header.value])),
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  })
  const { tools } = (await reply.json()).result as { tools: { name: string; annotations: Marks }[] }
  return new Map(tools.map((tool) => [tool.name, tool.annotations]))
}
