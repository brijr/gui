import { expect, mock, test } from 'bun:test'
import type { AgentId } from '../../src/shared/types'

// Opening a website asks the user first, which Gui can't make an agent whose own settings
// decide what it asks (Amp, fx, Kiro, OpenCode, Pi) do: such an agent isn't offered the
// website tools, in a project or on a canvas, nor told of them. Its own process: agents.ts needs Electron's `shell`, which
// other test files' Electron stubs leave out. Run by tests/ask-first.test.ts.

mock.module('electron', () => ({
  app: { getPath: () => '/nonexistent' },
  shell: { openExternal: async () => undefined },
}))

const { opensWebsites } = await import('../../src/main/agents')
const { ASK_FIRST_TOOLS, sessionToolNames } = await import('../../src/main/mcp-server')
const { buildPrompt } = await import('../../src/main/prompt')

/** Gui's instructions, as the agent's first message carries them. */
const preamble = (agentId: AgentId, canvas = false) =>
  buildPrompt({
    text: 'Hi',
    selection: [],
    viewport: null,
    board: canvas ? { name: 'Canvas', frames: [], selection: [], open: null } : null,
    problems: [],
    preamble: true,
    tools: true,
    websites: opensWebsites(agentId),
    images: true,
    attachments: [],
  })
    .flatMap((block) => (block.type === 'text' ? [block.text] : []))
    .join('\n')

test("an agent whose own settings decide what it asks isn't offered a website, nor told of one", () => {
  for (const agentId of ['amp', 'fx', 'kiro', 'opencode', 'pi'] as AgentId[]) {
    expect(opensWebsites(agentId)).toBe(false)
    const tools = sessionToolNames(false, opensWebsites(agentId))
    expect(tools).not.toContain('preview_open_website')
    expect(tools).toContain('preview_navigate')
    expect(preamble(agentId)).not.toContain('preview_open_website')
    expect(preamble(agentId)).toContain('preview_navigate')
    const canvasTools = sessionToolNames(true, opensWebsites(agentId))
    expect(canvasTools.filter((name) => ASK_FIRST_TOOLS.has(name))).toEqual([])
    expect(canvasTools).toContain('canvas_screenshot')
    expect(preamble(agentId, true)).not.toContain('canvas_screenshot_url')
    expect(preamble(agentId, true)).toContain('`canvas_screenshot`, `canvas_open_frame`')
  }
})

test('Claude, Codex and the agents Gui makes ask first still open websites', () => {
  for (const agentId of ['claude', 'codex', 'antigravity'] as AgentId[]) {
    expect(opensWebsites(agentId)).toBe(true)
    expect(sessionToolNames(false, opensWebsites(agentId))).toContain('preview_open_website')
    expect(preamble(agentId)).toContain('preview_open_website')
    expect(sessionToolNames(true, opensWebsites(agentId))).toContain('canvas_screenshot_url')
    expect(preamble(agentId, true)).toContain('inspect with `canvas_screenshot_url`')
  }
})
