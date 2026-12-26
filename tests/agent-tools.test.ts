import { afterEach, describe, expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { BoardSession } from '../src/main/board-session'
import { createBoardTools } from '../src/main/board-tool-workflow'
import { registerBoardTools } from '../src/main/mcp-board-tools'
import { formatConsoleWarnings, registerPreviewTools } from '../src/main/mcp-preview-tools'
import { type RunningMcpServer, startMcpServer } from '../src/main/mcp-server'
import {
  type OutsideOpener,
  type RunningOutsideServer,
  startOutsideMcpServer,
} from '../src/main/outside-mcp'
import { PageArrival } from '../src/main/page-arrival'
import { PageTools, PreviewTools } from '../src/main/preview-tools'
import { Variations } from '../src/main/variations'

type RegisteredCall = (args: Record<string, unknown>) => Promise<{
  isError?: boolean
  content: { type: string; text?: string }[]
}>

type RegisteredConfig = {
  title?: string
  description?: string
  inputSchema?: Record<string, { safeParse(value: unknown): { success: boolean } }>
  annotations?: {
    readOnlyHint?: boolean
    destructiveHint?: boolean
    idempotentHint?: boolean
    openWorldHint?: boolean
  }
}

const servers: (RunningMcpServer | RunningOutsideServer)[] = []
afterEach(() => {
  for (const server of servers.splice(0)) server.close()
})

async function freePort() {
  const probe = createServer()
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const { port } = probe.address() as AddressInfo
  await new Promise((resolve) => probe.close(resolve))
  return port
}

describe('P1: tool schemas, website-clause gating, and MCP annotations', () => {
  test('omits website-only clauses when allowWebsites=false and provides MCP annotations on all tools', async () => {
    const server = await startMcpServer({} as never, {} as never, {} as never)
    servers.push(server)
    const session = server.session()
    const listTools = async (websites: boolean) => {
      const config = session.config(websites)
      if (!('url' in config)) throw new Error('expected HTTP MCP config')
      const headers = Object.fromEntries(config.headers.map((h) => [h.name, h.value]))
      const reply = await fetch(config.url, {
        method: 'POST',
        headers: {
          ...headers,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      })
      return (await reply.json()).result.tools as {
        name: string
        description: string
        annotations?: Record<string, unknown>
        inputSchema?: { properties?: Record<string, Record<string, unknown>> }
      }[]
    }

    const withWeb = await listTools(true)
    const withoutWeb = await listTools(false)

    // Website clauses only appear when websites=true.
    for (const name of ['preview_click', 'preview_type', 'preview_press', 'preview_inspect']) {
      expect(withWeb.find((t) => t.name === name)?.description).toContain('website')
      expect(withoutWeb.find((t) => t.name === name)?.description).not.toContain('website')
    }

    // Every tool exposes MCP readOnlyHint annotation.
    for (const tool of withWeb) {
      expect(typeof tool.annotations?.readOnlyHint, tool.name).toBe('boolean')
    }

    // preview_motion advertises numeric min/max bounds in JSON Schema.
    const motionProps = withWeb.find((t) => t.name === 'preview_motion')?.inputSchema?.properties
    expect(motionProps?.durationMs?.maximum).toBe(5000)
    expect(motionProps?.frames?.minimum).toBe(2)
    expect(motionProps?.frames?.maximum).toBe(12)
    expect(motionProps?.slowMotion?.minimum).toBe(1)
    expect(motionProps?.slowMotion?.maximum).toBe(10)

    // Compact description budget regression guard: all 26 project tools < 9,500 chars total.
    const totalChars = withWeb.reduce((sum, tool) => sum + (tool.description?.length ?? 0), 0)
    expect(totalChars).toBeLessThan(9500)
  })
})

describe('P2 & P4: preview_snapshot options, preview_type submit, world reuse, and preview_inspect compactness', () => {
  function makePreviewHarness(
    options: {
      website?: boolean
      targetError?: string
      /** A website the agent opened is showing, at this address as Gui knows it */
      shownWebsite?: string
      /** What the page's snapshot says its address is (`location.href`) */
      pageUrl?: string
    } = {},
  ) {
    const sent: { method: string; params?: Record<string, unknown> }[] = []
    let lastSnapshotExpr = ''
    let queryCount = 0
    const answers: Record<string, (params?: Record<string, unknown>) => unknown> = {
      'DOM.getDocument': () => ({ root: { nodeId: 1 } }),
      'DOM.querySelectorAll': (params) => {
        queryCount++
        if (params?.selector === '#missing') return { nodeIds: [] }
        if (params?.selector === '.many') return { nodeIds: [2, 3] }
        return { nodeIds: [2] }
      },
      'DOM.describeNode': () => ({ node: { backendNodeId: 7, localName: 'input' } }),
      'DOM.scrollIntoViewIfNeeded': () => ({}),
      'DOM.focus': () => ({}),
      'Page.getFrameTree': () => ({ frameTree: { frame: { id: 'main' } } }),
      'Page.createIsolatedWorld': () => ({ executionContextId: 42 }),
      'DOM.resolveNode': () => ({ object: { objectId: 'obj-1' } }),
      'Runtime.callFunctionOn': (params) => {
        const fn = String(params?.functionDeclaration ?? '')
        if (fn.includes('this.isConnected')) {
          return {
            result: {
              value: options.targetError
                ? { error: options.targetError }
                : {
                    x: 10,
                    y: 20,
                    tag: 'input',
                    readOnly: false,
                    submits: false,
                    disabled: false,
                    editable: true,
                  },
            },
          }
        }
        if (fn.includes('document.activeElement')) return { result: { value: true } }
        return { result: { value: false } }
      },
      'Runtime.releaseObject': () => ({}),
      'Input.dispatchMouseEvent': () => ({}),
      'Input.dispatchKeyEvent': () => ({}),
      'Input.insertText': () => ({}),
      'Runtime.evaluate': (params) => {
        const expr = String(params?.expression ?? '')
        if (expr.includes('Main document only')) {
          lastSnapshotExpr = expr
          if (expr.includes('"##bad"')) return { result: { value: { __error: 'invalid' } } }
          if (expr.includes('"#absent"')) return { result: { value: { __error: 'missing' } } }
          return {
            result: {
              value: {
                url: options.pageUrl ?? 'http://localhost:5173/',
                title: 'App',
                viewport: { width: 800, height: 600 },
                scroll: { x: 0, y: 0 },
                elements: [],
              },
            },
          }
        }
        if (expr.includes('document.activeElement')) {
          // KEY_SUBMITS check
          return { result: { value: options.website === true } }
        }
        return { result: { value: true } }
      },
      'DOM.getBoxModel': () => ({ model: { border: [10, 20, 110, 20, 110, 60, 10, 60] } }),
      'Page.getLayoutMetrics': () => ({
        cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 800, clientHeight: 600 },
        cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 800, clientHeight: 600 },
        cssContentSize: { width: 800, height: 600 },
      }),
    }
    const inspector = {
      exclusive: <T>(fn: (session: unknown) => Promise<T>) =>
        fn({
          querySelector: async () => 7,
          withoutHighlight: <R>(run: () => Promise<R>) => run(),
        }),
      command: async (method: string, params?: Record<string, unknown>) => {
        sent.push({ method, params })
        return answers[method]?.(params) ?? {}
      },
      querySelector: async () => 7,
    }
    const wc = {
      isDestroyed: () => false,
      getURL: () => 'http://localhost:5173/',
      getTitle: () => 'App',
      isLoading: () => false,
    }
    const { shownWebsite } = options
    const website = shownWebsite
      ? new PageTools({
          kind: 'website',
          wc: { ...wc, getURL: () => shownWebsite },
          inspector,
          viewScale: () => 1,
          restoreViewport: async () => {},
          guide: () => true,
          pointer: { paced: () => false, move: async () => {}, key: () => {} },
        } as unknown as ConstructorParameters<typeof PageTools>[0])
      : null
    const tools = new PreviewTools({
      wc,
      inspector,
      live: () => true,
      origins: () => ['http://localhost:5173'],
      inspectNode: async () => ({
        id: 'id-1',
        url: 'http://localhost:5173/',
        viewport: { width: 800, height: 600 },
        tag: 'button',
        selector: '#cta',
        text: '',
        attributes: {},
        outerHTML: '<button id="cta">Save</button>',
        rect: { x: 10, y: 20, width: 100, height: 40 },
        styles: { color: 'rgb(0, 0, 0)' },
        componentStack: [],
        source: null,
        screenshot: null,
        crop: null,
      }),
      viewScale: () => 1,
      restoreViewport: async () => {},
      guide: () => true,
      pointer: {
        paced: () => false,
        move: async () => {},
        key: () => {},
      },
      website: { shown: () => website, takeClosedNote: () => null, close: () => {} },
      problems: {
        list: () => [],
        recentConsole: () => [
          { level: 'warning', message: 'Hydration mismatch', source: '', at: 1 },
          { level: 'warning', message: 'Other warn', source: '', at: 2 },
          { level: 'warning', message: 'Hydration mismatch', source: '', at: 3 },
        ],
      },
      currentUrl: () => 'http://localhost:5173/',
    } as unknown as ConstructorParameters<typeof PreviewTools>[0])
    const calls = new Map<string, RegisteredCall>()
    const configs = new Map<string, RegisteredConfig>()
    registerPreviewTools(
      {
        registerTool: (name: string, config: RegisteredConfig, cb: RegisteredCall) => {
          calls.set(name, cb)
          configs.set(name, config)
        },
      } as never,
      tools,
      {} as never,
      true,
      true,
    )
    return {
      tools,
      sent,
      calls,
      configs,
      lastSnapshotExpr: () => lastSnapshotExpr,
      queryCount: () => queryCount,
    }
  }

  test('preview_snapshot passes scope selector, viewportOnly, and includeText, and handles missing/invalid scope', async () => {
    const { calls, lastSnapshotExpr } = makePreviewHarness()
    const snap = calls.get('preview_snapshot')
    if (!snap) throw new Error('missing preview_snapshot')

    const ok = await snap({ selector: '[role="dialog"]', viewportOnly: true, includeText: false })
    expect(ok.isError).toBeUndefined()
    expect(lastSnapshotExpr()).toContain('const scopeSelector = "[role=\\"dialog\\"]"')
    expect(lastSnapshotExpr()).toContain('const viewportOnly = true')
    expect(lastSnapshotExpr()).toContain('const includeText = false')
    expect(lastSnapshotExpr()).toContain('data-testid')

    const invalid = await snap({ selector: '##bad' })
    expect(invalid.isError).toBe(true)
    expect(invalid.content[0]?.text).toContain('Invalid selector: ##bad')

    const missing = await snap({ selector: '#absent' })
    expect(missing.isError).toBe(true)
    expect(missing.content[0]?.text).toContain('call preview_snapshot without selector')
  })

  test('preview_snapshot of a long page names what is on screen, however far down it is', async () => {
    const { calls, lastSnapshotExpr } = makePreviewHarness()
    await calls.get('preview_snapshot')?.({})
    // The script itself, over 300 buttons 100 px apart in a window 600 px high.
    const read = (count: number, scrollY: number) => {
      const buttons = Array.from({ length: count }, (_, i) => {
        const top = i * 100 - scrollY
        return {
          id: `b${i}`,
          localName: 'button',
          nodeType: 1,
          textContent: `Button ${i}`,
          getBoundingClientRect: () => ({
            top,
            bottom: top + 40,
            left: 0,
            right: 90,
            width: 90,
            height: 40,
          }),
          getAttribute: () => null,
          matches: () => false,
        }
      })
      const page = {
        document: {
          title: 'Long',
          body: { innerText: '' },
          querySelectorAll: (query: string) =>
            query.startsWith('#') ? buttons.filter(({ id }) => query === `#${id}`) : buttons,
        },
        location: { href: 'http://localhost:5173/' },
        getComputedStyle: () => ({ visibility: 'visible', display: 'block' }),
        CSS: { escape: (text: string) => text },
        innerWidth: 800,
        innerHeight: 600,
        scrollX: 0,
        scrollY,
      }
      const out = new Function(...Object.keys(page), `return ${lastSnapshotExpr()}`)(
        ...Object.values(page),
      ) as { elements: { selector: string; inViewport?: false }[]; omitted?: number }
      return { ...out, selectors: out.elements.map(({ selector }) => selector) }
    }
    const named = (from: number, to: number) =>
      Array.from({ length: to - from }, (_, i) => `#b${from + i}`)

    // Scrolled to buttons 200-205: they come with the page's first 94, in page order.
    const down = read(300, 20_000)
    expect(down.selectors).toEqual([...named(0, 94), ...named(200, 206)])
    expect(down.elements.filter((each) => each.inViewport !== false)).toHaveLength(6)
    expect(down.omitted).toBe(200)
    // At the top, and on a page that fits, it reads as it always did.
    expect(read(300, 0).selectors).toEqual(named(0, 100))
    const short = read(100, 5000)
    expect(short.selectors).toEqual(named(0, 100))
    expect(short.omitted).toBeUndefined()
  })

  test('preview_snapshot on a website gives the address Gui knows, not the one the page gives', async () => {
    // Chromium's error page, standing in for a page that didn't load, says it's at
    // chrome-error://chromewebdata/.
    const { calls } = makePreviewHarness({
      shownWebsite: 'https://shop.example/signup',
      pageUrl: 'chrome-error://chromewebdata/',
    })
    const snap = calls.get('preview_snapshot')
    if (!snap) throw new Error('missing preview_snapshot')

    const result = await snap({})
    expect(result.isError).toBeUndefined()
    const fenced = result.content[0]?.text ?? ''
    expect(fenced).toMatch(/<website_page_[0-9a-f]{8}>/)
    const page = JSON.parse(fenced.slice(fenced.indexOf('{'), fenced.lastIndexOf('}') + 1))
    expect(page.url).toBe('https://shop.example/signup')
    expect(fenced).not.toContain('chrome-error')
  })

  test('preview_type submit: true presses Enter atomically and reuses isolated world context', async () => {
    const { calls, sent } = makePreviewHarness()
    const typeTool = calls.get('preview_type')
    if (!typeTool) throw new Error('missing preview_type')

    const res = await typeTool({ selector: '#search', text: 'gui', submit: true })
    expect(res.isError).toBeUndefined()
    expect(res.content[0]?.text).toBe('Typed and pressed Enter.')
    const keys = sent
      .filter((c) => c.method === 'Input.dispatchKeyEvent')
      .map((c) => `${c.params?.type}:${c.params?.key}`)
    expect(keys).toContain('keyDown:Enter')
    expect(keys).toContain('keyUp:Enter')
    // Isolated world created once per exclusive call instead of 3-4 times.
    expect(sent.filter((c) => c.method === 'Page.createIsolatedWorld')).toHaveLength(1)
  })

  test('preview_click and preview_press surface actionable recovery hints and avoid redundant DOM queries', async () => {
    const { calls, queryCount } = makePreviewHarness()
    const click = calls.get('preview_click')
    const press = calls.get('preview_press')
    if (!click || !press) throw new Error('missing tools')

    const miss = await click({ selector: '#missing' })
    expect(miss.isError).toBe(true)
    expect(miss.content[0]?.text).toContain('call preview_snapshot to see current selectors')

    const multi = await click({ selector: '.many' })
    expect(multi.isError).toBe(true)
    expect(multi.content[0]?.text).toContain('matches 2 elements')
    expect(multi.content[0]?.text).toContain('preview_snapshot')

    const before = queryCount()
    const pressed = await press({ key: 'Enter', selector: '#ok' })
    expect(pressed.isError).toBeUndefined()
    expect(queryCount() - before).toBe(1)
  })

  test('preview_inspect omits outerHTML when includeHtml=false and omits empty metadata fields', async () => {
    const { tools } = makePreviewHarness()
    const compact = await tools.inspect('#cta', [], { includeHtml: false })
    expect(compact.outerHTML).toBeUndefined()
    expect(compact.text).toBeUndefined()
    expect(compact.attributes).toBeUndefined()
    expect(compact.componentStack).toBeUndefined()
    expect(compact.source).toBeUndefined()
    expect(compact.styles).toEqual({ color: 'rgb(0, 0, 0)' })

    const full = await tools.inspect('#cta')
    expect(full.outerHTML).toBe('<button id="cta">Save</button>')
  })

  test('preview_console deduplicates repeated warnings, caps output, and supports includeWarnings=false', async () => {
    const deduped = formatConsoleWarnings(
      [
        { message: 'Warning A' },
        { message: 'Warning B' },
        { message: 'Warning A' },
        { message: 'Warning A' },
      ],
      200,
    )
    expect(deduped.total).toBe(4)
    expect(deduped.omitted).toBe(0)
    expect(deduped.lines).toEqual(['- Warning B', '- Warning A (×3)'])

    const capped = formatConsoleWarnings(
      [{ message: 'a'.repeat(50) }, { message: 'b'.repeat(50) }, { message: 'c'.repeat(50) }],
      80,
    )
    expect(capped.lines).toHaveLength(1)
    expect(capped.omitted).toBe(2)

    const { calls } = makePreviewHarness()
    const consoleTool = calls.get('preview_console')
    if (!consoleTool) throw new Error('missing preview_console')
    const withWarns = await consoleTool({})
    expect(withWarns.content[0]?.text).toContain('Hydration mismatch (×2)')
    const errorsOnly = await consoleTool({ includeWarnings: false })
    expect(errorsOnly.content[0]?.text).not.toContain('Recent warnings')
  })
})

describe('P3 & P4: canvas_create_frame presets, partial unknown frame reporting, and active variations switch', () => {
  test('canvas_create_frame defaults to 1440×900 and resolves mobile/tablet presets', async () => {
    const created: { name: string; width: number; height: number }[] = []
    const calls = new Map<string, RegisteredCall>()
    registerBoardTools(
      {
        registerTool: (name: string, _config: unknown, cb: RegisteredCall) => {
          calls.set(name, cb)
        },
      } as never,
      {
        create: async (spec: { name: string; width: number; height: number }) => {
          created.push({ name: spec.name, width: spec.width, height: spec.height })
          return 'ok'
        },
      } as never,
      true,
    )
    const create = calls.get('canvas_create_frame')
    if (!create) throw new Error('missing canvas_create_frame')

    await create({ name: 'Default' })
    await create({ name: 'Phone', preset: 'mobile' })
    await create({ name: 'Tablet custom height', preset: 'tablet', height: 1400 })
    expect(created).toEqual([
      { name: 'Default', width: 1440, height: 900 },
      { name: 'Phone', width: 390, height: 844 },
      { name: 'Tablet custom height', width: 820, height: 1400 },
    ])
  })

  test('board-tool-workflow reports ignored unknown frame IDs and valid frame hints', async () => {
    const frames = [
      { id: 'hero', name: 'Hero', x: 0, y: 0, width: 1440, height: 900 },
      { id: 'pricing', name: 'Pricing', x: 1520, y: 0, width: 1440, height: 900 },
    ]
    const fakeBoard = {
      name: 'Board',
      root: '/tmp/board',
      frames,
      has: (id: string) => frames.some((f) => f.id === id),
      frame: (id: string) => frames.find((f) => f.id === id),
      arrange: async () => {},
      remove: async () => {},
      duplicate: async (ids: string[]) =>
        ids.filter((id) => id === 'hero').map((id) => ({ ...frames[0], id: `${id}-2` })),
      addSection: async (ids: string[], name: string) => ({ id: 's1', name, frames: ids }),
      section: () => undefined,
    } as unknown as BoardSession
    const tools = createBoardTools(fakeBoard, {
      prompt: () => null,
      open: async () => {},
      live: () => true,
      closed: new AbortController().signal,
    })

    const arranged = await tools.arrange([
      { id: 'hero', x: 10 },
      { id: 'typo', x: 20 },
    ])
    expect(arranged).toContain('Ignored unknown frame IDs: typo')
    expect(arranged).toContain('Valid frames: hero, pricing.')

    const removed = await tools.remove(['hero', 'ghost'])
    expect(removed).toContain('Deleted hero.')
    expect(removed).toContain('Ignored unknown frame IDs: ghost')

    await expect(tools.rename('nope', 'X')).rejects.toThrow(/Valid frames: hero, pricing/)
  })

  test('Variations allows switching show on the active set without repeating variants', async () => {
    let activeVariant = 'v1'
    const chat = { workingTurnId: 'turn-1' } as never
    const shownStates: unknown[] = []
    const variations = new Variations({
      inspector: {
        command: async (_method: string, params?: Record<string, unknown>) => {
          const expr = String(params?.expression ?? '')
          const match = /"variant":"([^"]+)"/.exec(expr)
          if (match) activeVariant = match[1]
          return { result: { value: activeVariant } }
        },
      } as never,
      chat: () => chat,
      generation: () => 1,
      stillCurrent: () => true,
      onApp: () => true,
      setShown: (shown) => shownStates.push(shown),
      send: async () => true,
    })

    await expect(variations.show({ set: 'hero', show: 'v1' })).rejects.toThrow(/first time/)
    const first = await variations.show({
      set: 'hero',
      variants: [
        { id: 'v1', name: 'Bold' },
        { id: 'v2', name: 'Minimal' },
      ],
    })
    expect(first).toContain('1 of 2 · Bold')

    const switched = await variations.show({ set: 'hero', show: 'v2' })
    expect(switched).toContain('2 of 2 · Minimal')
    expect(shownStates).toHaveLength(2)
  })
})

describe('Outside MCP security guard (#9 #8): *.ts.net requires verified tailnet & feedbackToken rejects CRLF', () => {
  test('rejects *.ts.net when tailscaleHost is null and rejects CRLF/NUL in feedbackToken', async () => {
    const port = await freePort()
    const token = 'd'.repeat(64)
    const opened: unknown[] = []
    const opener: OutsideOpener = {
      list: async () => [],
      open: async (req) => {
        opened.push(req)
        throw new Error('should not open')
      },
    }
    servers.push(
      await startOutsideMcpServer({
        port,
        enabled: () => true,
        token: () => token,
        signedIn: () => true,
        target: () => null,
        tailscaleHost: () => null,
        opener,
      }),
    )
    const call = async (name: string, args: Record<string, unknown>) => {
      const reply = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name, arguments: args },
        }),
      })
      const result = (await reply.json()).result as {
        isError?: boolean
        content: { text?: string }[]
      }
      return {
        isError: result.isError === true,
        text: result.content.map((c) => c.text).join('\n'),
      }
    }

    const tsNoSelf = await call('gui_open_url', {
      url: 'https://peer.other-tailnet.ts.net:5173/',
    })
    expect(tsNoSelf.isError).toBe(true)
    expect(tsNoSelf.text).toContain('Tailscale access')
    expect(opened).toEqual([])

    const crlfToken = await call('gui_open_url', {
      url: 'http://127.0.0.1:5173/',
      feedbackUrl: 'http://127.0.0.1:4310/hook',
      feedbackToken: 'bad\r\nX-Injected: 1',
    })
    expect(crlfToken.isError).toBe(true)
    expect(crlfToken.text).toContain('CR, LF, or NUL')
    expect(opened).toEqual([])

    const badOpen = await call('gui_open', {})
    expect(badOpen.isError).toBe(true)
    expect(badOpen.text).toContain('gui_list')
  })
})

describe('loopback origin equivalence', () => {
  const makeTools = (options: {
    pageUrl: string
    remoteOrigin?: string | null
    attached?: boolean
  }) => {
    const navigated: string[] = []
    const wc = Object.assign(new EventEmitter(), {
      isDestroyed: () => false,
      getURL: () => options.pageUrl,
      getTitle: () => 'App',
      isLoading: () => false,
    })
    const tools = new PreviewTools({
      wc,
      inspector: {
        arrival: new PageArrival(
          wc as never,
          async () => true,
          async () => true,
        ),
      } as never,
      live: () => true,
      origins: () => ['http://127.0.0.1:4006'],
      loopbackAliases: () => options.attached ?? false,
      remoteOrigin: () => options.remoteOrigin ?? null,
      devOrigin: () => 'http://127.0.0.1:4006',
      currentUrl: () => options.pageUrl,
      navigate: async (url: string) => {
        navigated.push(url)
      },
      loaded: async () => null,
      viewScale: () => 1,
      restoreViewport: async () => {},
      guide: () => true,
      pointer: { paced: () => false, move: async () => {}, key: () => {} },
      website: { shown: () => null, takeClosedNote: () => null, close: () => {} },
      problems: { list: () => [], recentConsole: () => [] },
    } as unknown as ConstructorParameters<typeof PreviewTools>[0])
    return { tools, navigated }
  }

  test('local attached previews allow localhost when configured on 127.0.0.1 and preserve alias on relative navigate', async () => {
    const { tools, navigated } = makeTools({
      pageUrl: 'http://localhost:4006/marketplace/funds',
      attached: true,
    })
    // Passes assertLoaded() (same check preview_screenshot runs).
    expect(await tools.point(undefined, undefined)).toBe('Shown.')
    expect(await tools.navigate('/marketplace/funds')).toBe(
      'http://localhost:4006/marketplace/funds',
    )
    expect(await tools.navigate('http://localhost:4006/settings')).toBe(
      'http://localhost:4006/marketplace/funds',
    )
    expect(navigated).toEqual([
      'http://localhost:4006/marketplace/funds',
      'http://localhost:4006/settings',
    ])
    await expect(tools.navigate('http://localhost:3000/')).rejects.toThrow(
      "That isn't the user's app",
    )
  })

  test('beside a server Gui started, the same port on another loopback address is another app', async () => {
    const elsewhere = makeTools({ pageUrl: 'http://[::1]:4006/' })
    await expect(elsewhere.tools.screenshot({})).rejects.toThrow('not showing')
    const { tools, navigated } = makeTools({ pageUrl: 'http://127.0.0.1:4006/' })
    await expect(tools.navigate('http://[::1]:4006/')).rejects.toThrow("That isn't the user's app")
    expect(await tools.navigate('/settings')).toBe('http://127.0.0.1:4006/')
    expect(navigated).toEqual(['http://127.0.0.1:4006/settings'])
  })

  test('remote previews keep exact origin matching for loopback origins', async () => {
    const { tools, navigated } = makeTools({
      pageUrl: 'http://localhost:4006/marketplace/funds',
      remoteOrigin: 'http://127.0.0.1:4006',
    })
    await expect(tools.screenshot({})).rejects.toThrow('approved remote dev server')
    await expect(tools.navigate('http://localhost:4006/settings')).rejects.toThrow(
      "That isn't the user's app",
    )
    expect(navigated).toEqual([])
  })
})
