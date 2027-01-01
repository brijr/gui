import { afterEach, expect, test } from 'bun:test'
import {
  ASK_FIRST_TOOLS,
  GUI_TOOL_TITLES,
  observeMcpRequests,
  type RunningMcpServer,
  sessionToolNames,
  startMcpServer,
} from '../src/main/mcp-server'

// Each tab serves Gui's tools to its agent over MCP on loopback (docs/architecture.md,
// "Preview tools for the agent"). The server listens before the MCP SDK has loaded, so a
// project opening doesn't wait the tens of milliseconds that takes; the first call does.

/** Nothing here calls a tool: the server only has to list them. */
const unused = {} as never

type McpConfig = ReturnType<ReturnType<RunningMcpServer['session']>['config']>

const servers: RunningMcpServer[] = []
async function start() {
  const server = await startMcpServer(unused, unused, unused)
  servers.push(server)
  return server.session().config()
}
afterEach(() => {
  observeMcpRequests(null)
  for (const server of servers.splice(0)) server.close()
})

/** Where the agent is told to call, and the token it's told to send. */
function endpoint(config: McpConfig) {
  if (!('url' in config)) throw new Error('Gui serves its tools over HTTP')
  const headers = Object.fromEntries(config.headers.map((header) => [header.name, header.value]))
  return { url: config.url, headers }
}

function call(
  config: McpConfig,
  method: string,
  headers: Record<string, string> = endpoint(config).headers,
  params: Record<string, unknown> = {},
) {
  return fetch(endpoint(config).url, {
    method: 'POST',
    headers: {
      ...headers,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method,
      params:
        method === 'initialize'
          ? {
              protocolVersion: '2025-06-18',
              capabilities: {},
              clientInfo: { name: 'test', version: '1' },
            }
          : params,
    }),
  })
}
test('the first call is answered, and lists the tools', async () => {
  const config = await start()
  const hello = await call(config, 'initialize')
  expect(hello.status).toBe(200)
  expect((await hello.json()).result.serverInfo.name).toBe('gui')

  const listed = await call(config, 'tools/list')
  const names = (await listed.json()).result.tools.map((tool: { name: string }) => tool.name)
  expect(names).toContain('preview_screenshot')
  expect(names).toContain('dev_server_logs')
  expect(names).not.toContain('dev_server_status')
  expect(names).not.toContain('canvas_list_frames')
})

test('calls arriving together while nothing has loaded yet are all answered', async () => {
  const config = await start()
  const answers = await Promise.all([1, 2, 3].map(() => call(config, 'tools/list')))
  expect(answers.map((answer) => answer.status)).toEqual([200, 200, 200])
})

test('only the token Gui gave its agent gets in', async () => {
  const config = await start()
  expect((await call(config, 'tools/list', {})).status).toBe(401)
  expect((await call(config, 'tools/list', { Authorization: 'Bearer nope' })).status).toBe(401)
  const { url, headers } = endpoint(config)
  expect((await fetch(url, { headers })).status).toBe(405)
})

async function listed(config: McpConfig) {
  const reply = await call(config, 'tools/list')
  return (await reply.json()).result.tools as {
    name: string
    title: string
    annotations?: Record<string, boolean>
    _meta?: Record<string, unknown>
  }[]
}

/** The tools Claude Code is told to have from the start, not look up first (LOADED_FIRST). */
const loadedFirst = (tools: { name: string; _meta?: Record<string, unknown> }[]) =>
  tools
    .filter((tool) => tool._meta?.['anthropic/alwaysLoad'] === true)
    .map((tool) => tool.name)
    .sort()

test('what nearly every chat calls is there from the start, and nothing else is', async () => {
  const project = await start()
  const tools = await listed(project)
  expect(loadedFirst(tools)).toEqual([
    'preview_console',
    'preview_inspect',
    'preview_screenshot',
    'preview_snapshot',
  ])
  // Agents other than Claude get the same list, so the rest of it carries no `_meta`.
  expect(tools.filter((tool) => tool._meta)).toHaveLength(4)
  // The SDK's own schema of a tool list, which a client checks it against.
  const { ListToolsResultSchema } = await import('@modelcontextprotocol/sdk/types.js')
  expect(ListToolsResultSchema.safeParse({ tools }).success).toBe(true)

  // A canvas's chat draws frames and looks at them; the preview is for one it opened.
  const canvas = await startMcpServer(unused, unused, unused, unused)
  servers.push(canvas)
  expect(loadedFirst(await listed(canvas.session().config()))).toEqual([
    'canvas_create_frame',
    'canvas_screenshot',
  ])
})

// Claude Code runs calls marked read-only side by side and any other alone, in order. An agent
// asks for a click, a wait and a look in one step: the look has to come after the wait.
test('a look asked for right after a wait comes after it, and looks still go together', async () => {
  const canvas = await startMcpServer(unused, unused, unused, unused)
  servers.push(canvas)
  for (const config of [await start(), canvas.session().config()]) {
    const marks = new Map((await listed(config)).map((tool) => [tool.name, tool.annotations]))
    // Nor is it marked as something to ask about first: it changes nothing.
    expect(marks.get('preview_wait')).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false,
    })
    for (const look of ['preview_screenshot', 'preview_snapshot', 'preview_inspect'])
      expect(marks.get(look)?.readOnlyHint).toBe(true)
  }
})

test('a canvas lists its own tools and none that need a dev server, rulers or websites', async () => {
  const project = await listed(await start())
  const canvasServer = await startMcpServer(unused, unused, unused, unused)
  servers.push(canvasServer)
  const canvas = await listed(canvasServer.session().config())

  // What each session is told it has is what it gets.
  expect(project.map((tool) => tool.name).sort()).toEqual(sessionToolNames(false).sort())
  expect(canvas.map((tool) => tool.name).sort()).toEqual(sessionToolNames(true).sort())
  for (const name of [
    'dev_server_logs',
    'dev_server_restart',
    'set_start_command',
    'preview_open_website',
    'preview_back',
    'preview_device',
    'preview_guides',
    'preview_variations',
  ]) {
    expect(canvas.map((tool) => tool.name)).not.toContain(name)
  }
  expect(project.map((tool) => tool.name)).toContain('preview_device')
  expect(ASK_FIRST_TOOLS.has('preview_device')).toBe(false)
  expect(canvas.map((tool) => tool.name)).toContain('canvas_list_frames')
  expect(canvas.map((tool) => tool.name)).toContain('preview_navigate')
  expect(canvas.map((tool) => tool.name)).toContain('preview_wait')
  expect(canvas.map((tool) => tool.name)).toContain('canvas_section')

  // Every tool registers under the title the chat labels it with.
  for (const tool of [...project, ...canvas]) {
    expect(tool.title).toBe(GUI_TOOL_TITLES[tool.name as keyof typeof GUI_TOOL_TITLES])
  }
})

test('opening a website is its own tool, which asks first', async () => {
  const names = (await listed(await start())).map((tool) => tool.name)
  expect(names).toContain('preview_open_website')
  expect(ASK_FIRST_TOOLS.has('preview_open_website')).toBe(true)
  expect(ASK_FIRST_TOOLS.has('preview_navigate')).toBe(false)
})

test("a session that can't open websites is served every tool but that one", async () => {
  const server = await startMcpServer(unused, unused, unused)
  servers.push(server)
  const session = server.session()
  const all = (await listed(session.config())).map((tool) => tool.name)
  const without = (await listed(session.config(false))).map((tool) => tool.name)
  expect(without.sort()).toEqual(sessionToolNames(false, false).sort())
  expect(without).not.toContain('preview_open_website')
  expect(all.filter((name) => name !== 'preview_open_website').sort()).toEqual(without)
  // The same token; only that session's own address.
  expect(endpoint(session.config(false)).headers).toEqual(endpoint(session.config()).headers)
  const elsewhere = {
    ...session.config(),
    url: endpoint(session.config()).url.replace('/mcp', '/other'),
  }
  expect((await call(elsewhere, 'tools/list')).status).toBe(401)
})

test("on a canvas, a session that can't open websites can't have one captured either", async () => {
  const captured: string[] = []
  const board = {
    screenshotUrl: async ({ url }: { url: string }) => {
      captured.push(url)
      throw new Error('captured')
    },
  } as never
  const server = await startMcpServer(unused, unused, unused, board)
  servers.push(server)
  const session = server.session()
  const names = async (websites: boolean) =>
    (await listed(session.config(websites))).map((tool) => tool.name).sort()
  const [all, without] = [await names(true), await names(false)]
  expect(all).toEqual(sessionToolNames(true).sort())
  expect(without).toEqual(sessionToolNames(true, false).sort())
  expect(all.filter((name) => !without.includes(name))).toEqual(['canvas_screenshot_url'])
  const capture = { name: 'canvas_screenshot_url', arguments: { url: 'https://example.com' } }
  await call(session.config(false), 'tools/call', undefined, capture)
  expect(captured).toEqual([])
  await call(session.config(true), 'tools/call', undefined, capture)
  expect(captured).toEqual(['https://example.com'])
})

test('an agent is told when a frame’s picture lacks a file that had not arrived', async () => {
  const shot = { data: 'AAAA', width: 400, height: 300 }
  const board = {
    screenshot: async (id: string) => ({ ...shot, whole: id === 'whole' }),
  } as never
  const server = await startMcpServer(unused, unused, unused, board)
  servers.push(server)
  const session = server.session()
  const says = async (id: string) => {
    const params = { name: 'canvas_screenshot', arguments: { id } }
    return (await call(session.config(), 'tools/call', undefined, params)).text()
  }
  expect(await says('whole')).not.toContain('had not arrived')
  expect(await says('waiting')).toContain('had not arrived')
})

test('each session has its own token, and tells only of its own first request', async () => {
  const server = await startMcpServer(unused, unused, unused)
  servers.push(server)
  const reached: string[] = []
  const one = server.session(() => reached.push('one'))
  const two = server.session(() => reached.push('two'))
  expect(endpoint(one.config()).headers).not.toEqual(endpoint(two.config()).headers)

  await listed(one.config())
  await listed(one.config())
  expect(reached).toEqual(['one'])

  // A token that's wrong, or revoked as its session stopped, reaches nothing.
  const wrong = { ...endpoint(two.config()).headers, Authorization: 'Bearer nope' }
  expect((await call(two.config(), 'tools/list', wrong)).status).toBe(401)
  two.close()
  expect((await call(two.config(), 'tools/list')).status).toBe(401)
  expect(reached).toEqual(['one'])
})

test('rejects browser Origin headers on MCP POST even with a valid bearer token', async () => {
  const config = await start()
  const { headers } = endpoint(config)
  const crossOrigin = await call(config, 'tools/list', {
    ...headers,
    Origin: 'https://evil.example',
  })
  expect(crossOrigin.status).toBe(403)
})

test('caps observed MCP request body size at 4 MiB', async () => {
  const seen: unknown[] = []
  observeMcpRequests((message) => seen.push(message))
  const config = await start()
  const { url, headers } = endpoint(config)
  const huge = 'a'.repeat(4 * 1024 * 1024 + 64)
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      ...headers,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { pad: huge } }),
  })
  expect(response.status).toBe(413)
  expect(seen).toHaveLength(0)
})

test('set_start_command supports mode: attach and validates required arguments', async () => {
  const { registerPreviewTools } = await import('../src/main/mcp-preview-tools')
  const registered = new Map<
    string,
    (args: Record<string, unknown>) => Promise<{ isError?: boolean; content: { text?: string }[] }>
  >()
  const fakeServer = {
    registerTool(
      name: string,
      _spec: unknown,
      handler: (args: Record<string, unknown>) => Promise<{
        isError?: boolean
        content: { text?: string }[]
      }>,
    ) {
      registered.set(name, handler)
    },
  }
  const calls: unknown[] = []
  registerPreviewTools(
    fakeServer as never,
    {
      setStartCommand: async (input: unknown) => {
        calls.push(input)
        return 'ok'
      },
    } as never,
    unused,
  )
  const setStart = registered.get('set_start_command')
  expect(setStart).toBeDefined()

  const missingUrl = await setStart?.({ mode: 'attach' })
  expect(missingUrl?.isError).toBe(true)
  expect(missingUrl?.content[0]?.text).toContain('url')

  const missingCmd = await setStart?.({ mode: 'spawn' })
  expect(missingCmd?.isError).toBe(true)
  expect(missingCmd?.content[0]?.text).toContain('command')

  const attached = await setStart?.({
    mode: 'attach',
    url: 'http://127.0.0.1:4006',
    logFile: 'log/dev.log',
  })
  expect(attached?.isError).not.toBe(true)
  expect(calls).toEqual([{ mode: 'attach', url: 'http://127.0.0.1:4006', logFile: 'log/dev.log' }])
})
