import { afterEach, expect, test } from 'bun:test'
import { GUI_TOOL_LABELS, previewTool } from '../src/main/chat-tools'
import { type RunningMcpServer, startMcpServer } from '../src/main/mcp-server'
import type { PreviewInteractions } from '../src/main/preview-interactions'
import { PageTools, PreviewTools } from '../src/main/preview-tools'
import type { AgentId } from '../src/shared/types'

// Codex isn't asked about what it does on the user's own app (tool-marks.test.ts). A website, a
// phone or another site's frame in the app takes a tool that it is asked about.

const servers: RunningMcpServer[] = []
afterEach(() => {
  for (const server of servers.splice(0)) server.close()
})

/** An element, as far as the check for another site's frame looks at one. */
interface El {
  frame?: boolean
  contentDocument?: { querySelectorAll(): El[] } | null
  shadowRoot?: { elementFromPoint(): El | null; activeElement: El | null } | null
}
const element = (el: El = {}) => ({ ...el, matches: () => el.frame ?? false })
const frame = (inside: El[] | null) =>
  element({ frame: true, contentDocument: inside && { querySelectorAll: () => inside } })
const inShadow = (el: El) =>
  element({ shadowRoot: { elementFromPoint: () => el, activeElement: el } })

const button = element()
const TARGET = { x: 10, y: 20, disabled: false, editable: true, submits: false }
const otherSite = frame(null)

/** A page whose click would reach `hit`, with the keyboard in `focus`; what reached it. */
function page(kind: 'app' | 'website') {
  const at = { hit: button as El, focus: button as El, moved: () => {} }
  const reached: string[] = []
  const command = async (method: string, params: Record<string, unknown> = {}) => {
    switch (method) {
      case 'DOM.getDocument':
        return { root: { nodeId: 1 } }
      case 'DOM.querySelectorAll':
        return { nodeIds: [2] }
      case 'DOM.describeNode':
        return { node: { backendNodeId: 7 } }
      case 'Page.getFrameTree':
        return { frameTree: { frame: { id: 'main' } } }
      case 'Page.createIsolatedWorld':
        return { executionContextId: 3 }
      case 'DOM.resolveNode':
        return { object: { objectId: 'node' } }
      case 'Runtime.callFunctionOn': {
        const script = String(params.functionDeclaration)
        // Where the target is; whether it's a secret field; whether it has the keyboard.
        if (script.includes('innerWidth')) return { result: { value: TARGET } }
        return { result: { value: !script.includes('autocomplete') } }
      }
      case 'Page.getLayoutMetrics':
        return { cssVisualViewport: { clientWidth: 800, clientHeight: 600 } }
      case 'Runtime.evaluate': {
        const script = String(params.expression)
        if (script.includes('visibilityState')) return { result: { value: 'visible' } }
        // Whether Enter there would send a form.
        if (!script.includes('fencedframe')) return { result: { value: false } }
        const document = { elementFromPoint: () => at.hit, activeElement: at.focus }
        return { result: { value: new Function('document', `return ${script}`)(document) } }
      }
      case 'Input.insertText':
        reached.push('text')
        return {}
      case 'Input.dispatchKeyEvent':
        if (params.type !== 'keyUp') reached.push(String(params.key))
        return {}
      case 'Input.dispatchMouseEvent':
        if (params.type === 'mouseMoved') at.moved()
        if (params.type !== 'mouseReleased') reached.push(String(params.type))
        return {}
    }
    return {}
  }
  const url = kind === 'app' ? 'http://localhost:5173/' : 'https://shop.example/'
  const deps = {
    kind,
    wc: { isDestroyed: () => false, getURL: () => url, getTitle: () => '' },
    inspector: {
      exclusive: (run: () => unknown) => run(),
      whileDrawing: (_unseen: boolean, run: () => unknown) => run(),
      command,
    },
    origins: () => [new URL(url).origin],
    elsewhere: 'Elsewhere.',
    viewScale: () => 1,
    pointer: { paced: () => false, move: async () => {}, key: () => {} },
  }
  return { at, reached, deps }
}

/** The preview a chat's tools act on: the app, a website over it, or a phone in its place. */
async function preview(agentId: AgentId) {
  const app = page('app')
  const site = page('website')
  const showing = { website: false, phone: false }
  const website = new PageTools(site.deps as never)
  const touched: string[] = []
  const phone = {
    name: 'iPhone',
    tap: async () => touched.push('tap'),
    type: async () => touched.push('type'),
    press: async () => touched.push('press'),
    scroll: async () => touched.push('scroll'),
  }
  const tools = new PreviewTools({
    ...app.deps,
    website: { shown: () => (showing.website ? website : null), takeClosedNote: () => null },
  } as never)
  Object.assign(tools, { phone: () => (showing.phone ? phone : null) })
  const filmed: boolean[] = []
  Object.assign(tools, {
    motion: async (_request: unknown, ownAppOnly: boolean) => {
      filmed.push(ownAppOnly)
      return { image: { data: '', mimeType: 'image/png' }, summary: 'Filmed.', timeline: '' }
    },
  })
  const server = await startMcpServer(tools, {} as never, {} as never)
  servers.push(server)
  const { url, headers } = server.session().config(true, agentId) as {
    url: string
    headers: { name: string; value: string }[]
  }
  const call = async (name: string, args: object) => {
    const reply = await fetch(url, {
      method: 'POST',
      headers: {
        ...Object.fromEntries(headers.map((header) => [header.name, header.value])),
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
    const { result } = await reply.json()
    return String(result.content.find((item: { text?: string }) => item.text)?.text)
  }
  const outside = (tool: string, args: object) => call(`${tool}_outside_app`, args)
  return { app, site, touched, filmed, showing, call, outside }
}

const ACTIONS: [name: string, args: object, reaches: string[]][] = [
  ['preview_click', { selector: '#a' }, ['mouseMoved', 'mousePressed']],
  ['preview_hover', { selector: '#a' }, ['mouseMoved']],
  [
    'preview_type',
    { selector: '#a', text: 'x', replace: false, submit: true },
    ['mouseMoved', 'mousePressed', 'text', 'Enter'],
  ],
  ['preview_press', { key: 'Tab' }, ['Tab']],
  ['preview_scroll', { deltaY: 100 }, ['mouseWheel']],
]
const REFUSED = 'call the tool of this name ending in _outside_app'

test('Codex acts on the app at once, and on a website only through the tools it is asked about', async () => {
  const { app, site, showing, call, outside } = await preview('codex')
  // The two take turns within one chat, as the agent opens a website and goes back.
  for (const [name, args, reaches] of ACTIONS) {
    for (const each of [app, site]) each.reached.length = 0
    showing.website = false
    expect(await call(name, args)).not.toContain('Not done')
    expect(app.reached).toEqual(reaches)

    showing.website = true
    expect(await call(name, args)).toContain(REFUSED)
    expect(site.reached).toEqual([])
    expect(await outside(name, args)).toContain('on the website shop.example')
    expect(site.reached).toEqual(reaches)
    expect(app.reached).toEqual(reaches)
  }
})

test('other agents act wherever the preview is, as they did', async () => {
  const { app, site, touched, showing, call, outside } = await preview('claude')
  app.at.hit = otherSite
  app.at.focus = otherSite
  for (const [name, args, reaches] of ACTIONS) {
    app.reached.length = 0
    site.reached.length = 0
    showing.website = false
    await call(name, args)
    expect(app.reached).toEqual(reaches)
    showing.website = true
    await call(name, args)
    expect(site.reached).toEqual(reaches)
  }
  showing.phone = true
  await call('preview_click', { x: 1, y: 1 })
  expect(touched).toEqual(['tap'])
  expect(await outside('preview_click', { x: 1, y: 1 })).toContain('not found')
})

test('a phone, which may show anything, takes the tools Codex is asked about', async () => {
  const { touched, showing, call, outside } = await preview('codex')
  showing.phone = true
  const actions: [string, object][] = [
    ['preview_click', { x: 1, y: 1 }],
    ['preview_type', { text: 'x' }],
    ['preview_press', { key: 'Enter' }],
    ['preview_scroll', { deltaY: 100 }],
  ]
  for (const [name, args] of actions) expect(await call(name, args)).toContain(REFUSED)
  expect(touched).toEqual([])
  for (const [name, args] of actions) await outside(name, args)
  expect(touched).toEqual(['tap', 'type', 'press', 'scroll'])
})

test('no click or key goes into another site’s frame in the app', async () => {
  const { app, call, outside } = await preview('codex')
  const click = () => call('preview_click', { selector: '#a' })
  const press = () => call('preview_press', { key: 'Enter' })
  for (const theirs of [otherSite, frame([otherSite]), inShadow(otherSite)]) {
    app.at.hit = theirs
    app.at.focus = button
    expect(await click()).toContain(REFUSED)
    app.at.hit = button
    app.at.focus = theirs
    expect(await press()).toContain(REFUSED)
    // Typed into the app's own field, which then hands the keyboard over: no Enter there.
    const typed = await call('preview_type', { selector: '#a', text: 'x', submit: true })
    expect(typed).toContain(REFUSED)
    expect(app.reached).not.toContain('Enter')
    app.reached.length = 0
  }
  // The app's own pages in a frame, and its own components, are the app.
  for (const own of [frame([]), frame([frame([])]), inShadow(button)]) {
    app.at.hit = own
    app.at.focus = own
    expect(await click()).toBe('Clicked.')
    expect(await press()).toBe('Pressed Enter.')
  }

  // The page puts a frame under the pointer as it comes.
  app.at.hit = button
  app.at.moved = () => {
    app.at.hit = otherSite
  }
  app.reached.length = 0
  expect(await click()).toContain(REFUSED)
  expect(app.reached).toEqual(['mouseMoved'])
  await outside('preview_click', { selector: '#a' })
  expect(app.reached).toContain('mousePressed')
})

test('filming clicks and presses by the same rule', async () => {
  const { app, filmed, call, outside } = await preview('codex')
  await call('preview_motion', { play: 'click', selector: '#a' })
  await outside('preview_motion', { play: 'click', selector: '#a' })
  expect(filmed).toEqual([true, false])
  // What preview_motion clicks with (PreviewTools.motion).
  app.at.hit = otherSite
  const tools = new PreviewTools(app.deps as never)
  const click = (interactions: PreviewInteractions) => interactions.click('#a')
  await expect(tools.input(click, { atOnce: true, ownAppOnly: true })).rejects.toThrow(REFUSED)
  await tools.input(click, { atOnce: true })
})

test('the chat, and what it asks, say what is done outside the app', () => {
  const label = (title: string) => {
    const tool = previewTool('codex', title, 'execute')
    return tool && GUI_TOOL_LABELS[tool]
  }
  expect(label('mcp.gui.preview_click')).toBe('Click in the preview')
  expect(label('mcp.gui.preview_click_outside_app')).toBe('Click outside the app')
  expect(label('mcp.gui.preview_type_outside_app')).toBe('Type outside the app')
  expect(label('mcp.other.preview_type_outside_app')).toBeUndefined()
})
