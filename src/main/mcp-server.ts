import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { McpServer as AcpMcpServer } from '@agentclientprotocol/sdk'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import type { AgentId } from '../shared/types'
import { APP_TOOL_TITLES, type AppTools, registerAppTools } from './mcp-app-tools'
import {
  BOARD_TOOL_TITLES,
  type BoardTools,
  boardToolNames,
  registerBoardTools,
} from './mcp-board-tools'
import { PREVIEW_TOOL_TITLES, previewToolNames, registerPreviewTools } from './mcp-preview-tools'
import type { ToolServer } from './mcp-results'
import { OUTSIDE_APP } from './preview-interactions'
import type { PreviewActivityOptions } from './preview-presence'
import type { PreviewTools } from './preview-tools'
import type { Recordings } from './recordings'

export const MCP_SERVER_NAME = 'gui'

/**
 * Every tool Gui exposes, with the title it registers under: the preview's
 * (mcp-preview-tools.ts), Gui's own (mcp-app-tools.ts) and, in a canvas, the canvas's
 * (mcp-board-tools.ts). The chat labels each call with its title (chat-tools.ts).
 */
export const GUI_TOOL_TITLES = {
  ...PREVIEW_TOOL_TITLES,
  ...APP_TOOL_TITLES,
  ...BOARD_TOOL_TITLES,
} as const

export type GuiTool = keyof typeof GUI_TOOL_TITLES

export const GUI_TOOL_NAMES = Object.keys(GUI_TOOL_TITLES) as GuiTool[]

/**
 * The tools a session lists: a project's, or a canvas's (no dev server, websites or rulers).
 * Without `websites`, none that loads one (`previewToolNames`, `boardToolNames`).
 */
export function sessionToolNames(canvas: boolean, websites = true): GuiTool[] {
  return [
    ...previewToolNames(!canvas, websites),
    ...(Object.keys(APP_TOOL_TITLES) as GuiTool[]),
    ...(canvas ? boardToolNames(websites) : []),
  ]
}

/**
 * Gui's tools that reach outside Gui (loading any website): a page's address can carry data
 * out, so the agent asks each call. Claude isn't allowed them up front (session-meta.ts), so
 * it asks in its own Auto mode too; in Ask the user decides, in Auto Gui answers (chat.ts).
 */
export const ASK_FIRST_TOOLS: ReadonlySet<string> = new Set<GuiTool>([
  'preview_open_website',
  'canvas_screenshot_url',
])

/**
 * What acts on the page in the preview. A page's own code decides what a click does, so these are
 * marked as able to destroy and to reach outside. Codex goes by that: in Auto its reviewer, a
 * second request to a model, judges each one, and in Ask the user does. Claude is allowed them up
 * front (session-meta.ts). Codex has no setting for it that Gui can send with a session, so in
 * Gui's own chats with Codex, and nowhere else, they go without those two marks, and act on the
 * user's own app only: a website, a phone or another site's frame takes OUTSIDE_APP_TITLES, which
 * have the marks. By name, so that a new tool asks until it's added here.
 */
const PAGE_ACTIONS = [
  'preview_motion',
  'preview_click',
  'preview_hover',
  'preview_type',
  'preview_press',
  'preview_scroll',
] as const satisfies readonly GuiTool[]

const isPageAction = (name: string) => PAGE_ACTIONS.some((action) => action === name)

/**
 * The page actions where the user's own app isn't, which only Codex has, each with its title. Not
 * in GUI_TOOL_TITLES, which every agent is allowed. One for each action, so that allowing one
 * for good, which Codex offers, allows no other.
 */
export const OUTSIDE_APP_TITLES = {
  preview_motion_outside_app: 'Watch motion outside the app',
  preview_click_outside_app: 'Click outside the app',
  preview_hover_outside_app: 'Hover outside the app',
  preview_type_outside_app: 'Type outside the app',
  preview_press_outside_app: 'Press a key outside the app',
  preview_scroll_outside_app: 'Scroll outside the app',
} as const satisfies Record<`${(typeof PAGE_ACTIONS)[number]}${typeof OUTSIDE_APP}`, string>

/** What a page action is marked as for Codex: it changes something, in the preview. */
const IN_PREVIEW = { readOnlyHint: false, destructiveHint: false, openWorldHint: false }

/**
 * What nearly every chat calls, so Claude Code should have it from the start. It holds other
 * MCP tools back by name, and spends a whole step looking them up before the first call
 * (docs/architecture.md, "Preview tools for the agent"). Each one here is in every request of
 * every chat, used or not, so the rest stay looked up. On a canvas the preview's tools only
 * matter once a frame is open.
 */
export const LOADED_FIRST: Record<'project' | 'canvas', ReadonlySet<GuiTool>> = {
  project: new Set<GuiTool>([
    'preview_screenshot',
    'preview_snapshot',
    'preview_inspect',
    'preview_console',
  ]),
  canvas: new Set<GuiTool>(['canvas_create_frame', 'canvas_screenshot']),
}

/** Claude Code's own mark for a tool it shouldn't hold back; other agents ignore `_meta`. */
const ALWAYS_LOAD = { 'anthropic/alwaysLoad': true }

/** `server`, marking the tools in `first` as they register, and for Codex the page actions. */
function marking(server: McpServer, first: ReadonlySet<string>, codex: boolean): ToolServer {
  const register = server.registerTool.bind(server) as (
    name: string,
    config: object,
    callback: unknown,
  ) => unknown
  return {
    registerTool: ((name: string, config: object, callback: unknown) =>
      register(
        name,
        {
          ...config,
          ...(first.has(name) ? { _meta: ALWAYS_LOAD } : {}),
          ...(codex && isPageAction(name) ? { annotations: IN_PREVIEW } : {}),
        },
        callback,
      )) as unknown as McpServer['registerTool'],
  }
}

/**
 * `server`, taking the page actions alone, each as its OUTSIDE_APP_TITLES tool: as other agents
 * have it, marks and all, so Codex asks about it as they would.
 */
function outsideApp(server: McpServer): ToolServer {
  return {
    registerTool: ((name: string, config: object, callback: never) => {
      if (!isPageAction(name)) return
      const outside = `${name}${OUTSIDE_APP}` as keyof typeof OUTSIDE_APP_TITLES
      const description = `${name} where the user's own app isn't: a website you opened, a phone preview, or a frame from another site in the app.`
      server.registerTool(
        outside,
        { ...config, title: OUTSIDE_APP_TITLES[outside], description },
        callback,
      )
    }) as unknown as McpServer['registerTool'],
  }
}

export interface Sdk {
  McpServer: typeof McpServer
  StreamableHTTPServerTransport: typeof StreamableHTTPServerTransport
}

let sdk: Promise<Sdk> | null = null

/** Sees every JSON-RPC message an agent sends to the server; only dev builds set one (dev-flags.ts). */
let observer: ((message: unknown) => void) | null = null

/** Reports each message agents send Gui's MCP servers to `observe`, from now on. */
export function observeMcpRequests(observe: ((message: unknown) => void) | null) {
  observer = observe
}

/** Matches the MCP SDK's 4 MiB JSON request body cap when the dev observer buffers bodies. */
const MAX_OBSERVED_BODY_BYTES = 4 * 1024 * 1024

/** The request's JSON body, or a rejection status when malformed or over the size cap. */
async function readJson(
  req: IncomingMessage,
): Promise<{ ok: true; body: unknown } | { ok: false; status: 400 | 413 }> {
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
    bytes += buf.length
    if (bytes > MAX_OBSERVED_BODY_BYTES) return { ok: false, status: 413 }
    chunks.push(buf)
  }
  try {
    return { ok: true, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }
  } catch {
    return { ok: false, status: 400 }
  }
}

/**
 * The MCP SDK, loaded when an agent first calls a tool (or just after the first window
 * shows, by `preloadMcpSdk`) rather than before the first window or while a project opens:
 * it holds the main thread for tens of milliseconds as it loads.
 */
function loadSdk(): Promise<Sdk> {
  sdk ??= Promise.all([
    import('@modelcontextprotocol/sdk/server/mcp.js'),
    import('@modelcontextprotocol/sdk/server/streamableHttp.js'),
  ]).then(
    ([mcp, http]) => ({
      McpServer: mcp.McpServer,
      StreamableHTTPServerTransport: http.StreamableHTTPServerTransport,
    }),
    (error: unknown) => {
      // The next project tries again.
      sdk = null
      throw error
    },
  )
  return sdk
}

/** Loads the SDK ahead of the first project, once Gui is idle. */
export function preloadMcpSdk() {
  loadSdk().catch((error: unknown) => console.error('[gui] MCP SDK failed to load', error))
}

function buildServer(
  { McpServer }: Sdk,
  { tools, recordings, app, board, onActivity }: McpBackends,
  { websites, codex }: { websites: boolean; codex: boolean },
) {
  const server = new McpServer({ name: 'gui', version: '0.2.0' })
  // Here, not where each tool registers: Gui's server for other agents (outside-mcp.ts)
  // registers them too, and is there in chats that have nothing to do with Gui.
  const marked = marking(server, board ? LOADED_FIRST.canvas : LOADED_FIRST.project, codex)
  const preview = (target: ToolServer, ownAppOnly: boolean) =>
    registerPreviewTools(
      target,
      tools,
      recordings,
      board === null,
      websites,
      onActivity ? (options) => onActivity({ ...options, outside: false }) : undefined,
      ownAppOnly,
    )
  preview(marked, codex)
  if (codex) preview(outsideApp(server), false)
  registerAppTools(marked, app)
  if (board) registerBoardTools(marked, board, websites)
  return server
}

/** What an opening's tools act on: its preview, recordings, chat and, on a canvas, board. */
export interface McpBackends {
  tools: PreviewTools
  recordings: Recordings
  app: AppTools
  board: BoardTools | null
  onActivity?: (options: PreviewActivityOptions) => () => void
}

export interface RunningMcpServer {
  /**
   * Access for one agent session, under a token of its own: its `config` goes in ACP
   * `session/new` / `session/load`, and `onReach` runs once, at the first request carrying
   * that token, so Gui knows whether the agent ever connected (tool-reach.ts). `close`
   * revokes the token once the session is gone.
   */
  session(onReach?: () => void): McpSessionAccess
  /** The opening's tools, which Gui's server for other agents also serves (outside-mcp.ts) */
  readonly backends: McpBackends
  close(): void
}

export interface McpSessionAccess {
  /**
   * Without `websites`, no tool of the session loads one (`sessionToolNames`). `agentId` is
   * the agent it's for: Codex is told less to ask about (PAGE_ACTIONS).
   */
  config(websites?: boolean, agentId?: AgentId | null): AcpMcpServer
  close(): void
}

/**
 * Where a session's tools are served: at the second, without those that load a website; at the
 * third, marked for Codex (PAGE_ACTIONS).
 */
const PATHS = { websites: '/mcp', noWebsites: '/mcp/no-websites', codex: '/mcp/codex' } as const

/** Whether `header` is `Bearer <token>`, compared in constant time. */
export function bearerMatches(header: string | undefined, token: string) {
  const expected = Buffer.from(`Bearer ${token}`)
  const given = Buffer.from(header ?? '')
  return given.length === expected.length && timingSafeEqual(given, expected)
}

/**
 * Answers one authorized MCP POST, statelessly: a new McpServer (from `build`) and transport
 * for each request, as the SDK's server holds one transport at a time and stateless calls
 * arrive in parallel, so one shared server would cross their replies. The server listens
 * without the SDK, so a project opening doesn't wait for it to load; the first call does, if
 * it comes before `preloadMcpSdk` has.
 */
export function answerMcp(
  req: IncomingMessage,
  res: ServerResponse,
  build: (sdk: Sdk) => McpServer,
  allowedHosts: string[],
) {
  if (req.method !== 'POST') {
    // Stateless server: no standalone SSE stream to resume.
    res.writeHead(405, { Allow: 'POST' }).end()
    return
  }
  // Native MCP clients never send an Origin header; rejecting browser origins closes cross-origin
  // CSRF/DNS-rebinding defense-in-depth on both the per-tab and outside-agents MCP servers.
  if (req.headers.origin !== undefined) {
    res.writeHead(403).end()
    return
  }
  loadSdk()
    .then((loaded) => {
      // Hung up while the SDK loaded: nothing to answer, and no `close` left to wait for.
      if (res.destroyed) return
      const server = build(loaded)
      const transport = new loaded.StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
        allowedHosts,
        enableDnsRebindingProtection: true,
      })
      res.on('close', () => {
        void transport.close()
        void server.close()
      })
      if (!observer) {
        return server.connect(transport).then(() => transport.handleRequest(req, res))
      }
      // A POST carries the messages: its body is read here to see them, so the transport is
      // handed it parsed.
      const observe = observer
      return readJson(req).then(async (parsed) => {
        if (!parsed.ok) {
          res.writeHead(parsed.status).end()
          return
        }
        const { body } = parsed
        for (const message of Array.isArray(body) ? body : [body]) observe(message)
        await server.connect(transport)
        await transport.handleRequest(req, res, body)
      })
    })
    .catch((error: unknown) => {
      console.error('[gui] MCP request failed', error)
      if (!res.headersSent) res.writeHead(500).end()
    })
}

/**
 * Serves Gui's tools over MCP Streamable HTTP on loopback, stateless, behind bearer tokens
 * made for each agent session this opening of the project starts, so only they can call
 * them, and each session's first request tells which session connected.
 */
export async function startMcpServer(
  tools: PreviewTools,
  recordings: Recordings,
  app: AppTools,
  board: BoardTools | null = null,
  onActivity?: (options: PreviewActivityOptions) => () => void,
): Promise<RunningMcpServer> {
  const backends: McpBackends = { tools, recordings, app, board, onActivity }
  /** Each live session's token, with what to tell on its first request (cleared once told). */
  const sessions = new Map<string, { onReach: (() => void) | null }>()

  let allowedHosts: string[] = []
  const http: Server = createServer((req, res) => {
    const header = req.headers.authorization
    const session = Object.values<string | undefined>(PATHS).includes(req.url)
      ? [...sessions].find(([token]) => bearerMatches(header, token))?.[1]
      : undefined
    if (!session) {
      res.writeHead(401).end()
      return
    }
    const reach = session.onReach
    session.onReach = null
    reach?.()
    const websites = req.url !== PATHS.noWebsites
    const codex = req.url === PATHS.codex
    answerMcp(
      req,
      res,
      (loaded) => buildServer(loaded, backends, { websites, codex }),
      allowedHosts,
    )
  })

  await new Promise<void>((resolve, reject) => {
    http.once('error', reject)
    http.listen(0, '127.0.0.1', () => resolve())
  })
  const { port } = http.address() as AddressInfo
  allowedHosts = [`127.0.0.1:${port}`]

  return {
    backends,
    session: (onReach) => {
      const token = randomBytes(24).toString('hex')
      sessions.set(token, { onReach: onReach ?? null })
      return {
        config: (websites = true, agentId = null) => ({
          type: 'http',
          name: MCP_SERVER_NAME,
          url: `http://127.0.0.1:${port}${!websites ? PATHS.noWebsites : agentId === 'codex' ? PATHS.codex : PATHS.websites}`,
          headers: [{ name: 'Authorization', value: `Bearer ${token}` }],
        }),
        close: () => {
          sessions.delete(token)
        },
      }
    },
    // Calls still in flight hang up with it; their work checks the opening is still current
    // before it touches the preview (PreviewTools `live`).
    close: () => {
      sessions.clear()
      http.close()
      http.closeAllConnections()
    },
  }
}
