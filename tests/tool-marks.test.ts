import { afterEach, expect, test } from 'bun:test'
import { execFile } from 'node:child_process'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { ASK_FIRST_TOOLS, sessionToolNames, startMcpServer } from '../src/main/mcp-server'
import { OUTSIDE_TOOL_NAMES, startOutsideMcpServer } from '../src/main/outside-mcp'
import type { AgentId } from '../src/shared/types'
import { asksCodex, listTools, type Marks } from './tool-marks'

// Agents decide what to ask about, or have reviewed, by the marks each tool carries. This holds
// every tool's marks by name, for each server that serves them, so none changes unnoticed.

const servers: { close(): void }[] = []
afterEach(() => {
  for (const server of servers.splice(0)) server.close()
})

const unused = {} as never

/** What a chat's agent is told in a project or on a canvas. */
async function inChat(canvas: boolean, websites: boolean, agentId: AgentId | null) {
  const server = await startMcpServer(unused, unused, unused, canvas ? unused : null)
  servers.push(server)
  return listTools(server.session().config(websites, agentId))
}

/** What agents outside Gui are told. */
async function outside() {
  const probe = createServer()
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const { port } = probe.address() as AddressInfo
  await new Promise((resolve) => probe.close(resolve))
  const token = 'a'.repeat(64)
  servers.push(
    await startOutsideMcpServer({
      port,
      enabled: () => true,
      token: () => token,
      signedIn: () => true,
      target: () => null,
      targetById: () => null,
      openTargets: () => [],
      closeTab: () => ({ ok: false, error: '' }),
      extraHosts: () => [],
      tailscaleHost: () => null,
      tailscaleIps: () => [],
      trustedTailscaleUser: () => null,
      serveSecret: () => null,
      host: () => 'test-mac.local',
      opener: { list: async () => [], open: () => Promise.reject(new Error('unused')) },
    }),
  )
  return listTools({
    url: `http://127.0.0.1:${port}/mcp`,
    headers: [{ name: 'Authorization', value: `Bearer ${token}` }],
  })
}

/** Marks in a word: what it may do, and `outside` when it can reach beyond Gui. */
const inWords = ({ readOnlyHint, destructiveHint, openWorldHint }: Marks) =>
  `${readOnlyHint ? 'reads' : destructiveHint ? 'destroys' : 'changes'}${openWorldHint ? ' outside' : ''}`

const PAGE_ACTIONS = [
  'preview_click',
  'preview_hover',
  'preview_motion',
  'preview_press',
  'preview_scroll',
  'preview_type',
]

const ASK_FIRST = PAGE_ACTIONS.map((name) => `${name}_ask_first`)

const MARKS: Record<string, string> = {
  ...Object.fromEntries(PAGE_ACTIONS.map((name) => [name, 'destroys outside'])),
  preview_screenshot: 'reads',
  preview_inspect: 'reads',
  preview_snapshot: 'reads',
  preview_console: 'reads',
  preview_wait: 'changes',
  preview_point: 'changes',
  preview_variations: 'changes',
  preview_guides: 'changes',
  preview_navigate: 'changes',
  preview_open_website: 'changes outside',
  preview_back: 'changes',
  preview_reload: 'changes',
  preview_device: 'changes',
  dev_server_logs: 'reads',
  dev_server_restart: 'changes',
  set_start_command: 'changes',
  recording_frames: 'reads',
  recording_timeline: 'reads',
  recording_narration: 'reads',
  chat_turns: 'reads',
  canvas_list_frames: 'reads',
  canvas_create_frame: 'changes',
  canvas_duplicate_frames: 'changes',
  canvas_arrange_frames: 'changes',
  canvas_delete_frames: 'destroys',
  canvas_screenshot: 'reads',
  canvas_screenshot_url: 'changes outside',
  canvas_open_frame: 'changes',
  canvas_section: 'destroys',
  gui_status: 'reads',
  gui_list: 'reads',
  gui_open: 'changes',
  gui_open_url: 'changes',
  gui_close_tab: 'changes',
  gui_selection: 'reads',
  gui_resolve_picks: 'changes',
  gui_wait_for_feedback: 'changes',
}

const expected = (names: readonly string[], codex = false) => ({
  ...Object.fromEntries(
    names.map((name) => [name, codex && PAGE_ACTIONS.includes(name) ? 'changes' : MARKS[name]]),
  ),
  // The same actions, as they were: for anywhere but the user's own app, and for what can't be
  // taken back there (own-app-only.test.ts).
  ...(codex ? Object.fromEntries(ASK_FIRST.map((name) => [name, 'destroys outside'])) : {}),
})
const words = (marks: Map<string, Marks>) =>
  Object.fromEntries([...marks].map(([name, mark]) => [name, inWords(mark)]))
const asked = (marks: Map<string, Marks>) =>
  [...marks].flatMap(([name, mark]) => (asksCodex(mark) ? [name] : [])).sort()

test('in Gui’s own chats Codex alone is told that acting on the page stays in the preview', async () => {
  for (const canvas of [false, true]) {
    const names = sessionToolNames(canvas)
    expect(words(await inChat(canvas, true, 'codex'))).toEqual(expected(names, true))
    for (const agentId of [null, 'claude', 'cursor', 'custom:codex', 'custom:Codex'] as AgentId[])
      expect(words(await inChat(canvas, true, agentId))).toEqual(expected(names))
    // One that can't be made to ask about websites is told what it always was.
    for (const agentId of [null, 'opencode', 'codex'] as AgentId[])
      expect(words(await inChat(canvas, false, agentId))).toEqual(
        expected(sessionToolNames(canvas, false)),
      )
  }
})

test('agents outside Gui are told what they always were, Codex too', async () => {
  const marks = await outside()
  expect(words(marks)).toEqual(expected(OUTSIDE_TOOL_NAMES))
  expect(asked(marks)).toEqual([...PAGE_ACTIONS, 'canvas_delete_frames', 'canvas_section'].sort())
})

test('Codex still asks before a website is loaded or acted on, and before anything on a canvas is deleted or replaced', async () => {
  const project = asked(await inChat(false, true, 'codex'))
  const canvas = asked(await inChat(true, true, 'codex'))
  expect(project).toEqual([...ASK_FIRST, 'preview_open_website'].sort())
  expect(canvas).toEqual([
    'canvas_delete_frames',
    'canvas_screenshot_url',
    'canvas_section',
    ...ASK_FIRST,
  ])
  for (const name of ASK_FIRST_TOOLS) expect([...project, ...canvas]).toContain(name)
  // What it asked about before, for comparison: those, and every action on the page.
  expect(asked(await inChat(false, true, null))).toEqual(
    [...PAGE_ACTIONS, 'preview_open_website'].sort(),
  )
})

test('each agent gets its own marks from its chat', async () => {
  const { stdout, stderr } = await promisify(execFile)(process.execPath, [
    join(import.meta.dirname, 'fast', 'chat-tool-marks.ts'),
  ])
  expect(stderr).toBe('')
  expect(stdout).toContain('Tool marks passed.')
}, 30_000)
