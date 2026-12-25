import { describe, expect, test } from 'bun:test'
import { registerPreviewTools } from '../src/main/mcp-preview-tools'
import { OUTSIDE_TOOL_NAMES } from '../src/main/outside-mcp'
import { PreviewTools } from '../src/main/preview-tools'

function makeFakeServer() {
  const handlers = new Map<
    string,
    (args: Record<string, unknown>) => Promise<{ isError?: boolean; content: { text?: string }[] }>
  >()
  const specs = new Map<string, { description?: string }>()
  const server = {
    registerTool(
      name: string,
      spec: { description?: string },
      handler: (args: Record<string, unknown>) => Promise<{
        isError?: boolean
        content: { text?: string }[]
      }>,
    ) {
      handlers.set(name, handler)
      specs.set(name, spec)
    },
  }
  return { server, handlers, specs }
}

function makeTools(
  addViewportPreset: (input: {
    name: string
    width: number
    height: number
    scope: 'project' | 'global'
  }) => Promise<string>,
) {
  return new PreviewTools({
    wc: {} as never,
    inspector: {} as never,
    problems: {} as never,
    live: () => true,
    origins: () => [],
    elsewhere: '',
    inspectNode: async () => ({}) as never,
    devOrigin: () => null,
    currentUrl: () => null,
    navigate: async () => {},
    loaded: async () => null,
    logs: () => '',
    viewScale: () => 1,
    restoreViewport: async () => {},
    atWidth: (_w, run) => run(),
    shownWidth: () => null,
    serverStatus: () => '',
    restartServer: async () => '',
    setStartCommand: async () => '',
    guide: () => true,
    pointer: {} as never,
    variations: async () => '',
    guides: {} as never,
    website: {
      shown: () => null,
      open: async () => '',
      close: () => {},
      takeClosedNote: () => null,
    },
    phone: () => ({ name: 'iPhone', shown: true }) as never,
    addViewportPreset,
  })
}

describe('preview_add_viewport MCP tool', () => {
  test('is internal-only (not in OUTSIDE_TOOL_NAMES)', () => {
    expect((OUTSIDE_TOOL_NAMES as readonly string[]).includes('preview_add_viewport')).toBe(false)
  })

  test('defaults scope to project, supports global, and works even when phone preview is active', async () => {
    const { server, handlers, specs } = makeFakeServer()
    const calls: unknown[] = []
    registerPreviewTools(
      server as never,
      makeTools(async (input) => {
        calls.push(input)
        return 'Added viewport preset'
      }),
      {} as never,
    )

    const handler = handlers.get('preview_add_viewport')
    expect(handler).toBeDefined()
    expect(specs.get('preview_add_viewport')?.description).toContain('375×667')

    const r1 = await handler?.({ name: 'TV', width: 1920, height: 1080 })
    expect(r1?.isError).not.toBe(true)
    const r2 = await handler?.({ name: 'Wide', width: 2560, height: 1080, scope: 'global' })
    expect(r2?.isError).not.toBe(true)
    const r3 = await handler?.({ width: 1024, height: 768 })
    expect(r3?.isError).not.toBe(true)

    expect(calls).toEqual([
      { name: 'TV', width: 1920, height: 1080, scope: 'project' },
      { name: 'Wide', width: 2560, height: 1080, scope: 'global' },
      { name: '', width: 1024, height: 768, scope: 'project' },
    ])
  })

  test('propagates errors and is omitted for non-project (canvas) sessions', async () => {
    const errServer = makeFakeServer()
    registerPreviewTools(
      errServer.server as never,
      makeTools(async () => {
        throw new Error('boom')
      }),
      {} as never,
    )
    const res = await errServer.handlers.get('preview_add_viewport')?.({
      name: 'TV',
      width: 1920,
      height: 1080,
    })
    expect(res?.isError).toBe(true)
    expect(res?.content[0]?.text).toContain('boom')

    const canvasServer = makeFakeServer()
    registerPreviewTools(
      canvasServer.server as never,
      makeTools(async () => 'ok'),
      {} as never,
      false,
    )
    expect(canvasServer.handlers.has('preview_add_viewport')).toBe(false)
  })
})
