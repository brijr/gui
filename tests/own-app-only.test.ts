import { afterEach, expect, test } from 'bun:test'
import { GUI_TOOL_LABELS, previewTool } from '../src/main/chat-tools'
import { type RunningMcpServer, startMcpServer } from '../src/main/mcp-server'
import type { PreviewInteractions } from '../src/main/preview-interactions'
import { PageTools, PreviewTools } from '../src/main/preview-tools'
import type { AgentId } from '../src/shared/types'

// Codex isn't asked about what it does on the user's own app (tool-marks.test.ts). A website, a
// phone, another site's frame in the app, or a click that can't be taken back takes a tool that it
// is asked about.

const servers: RunningMcpServer[] = []
afterEach(() => {
  for (const server of servers.splice(0)) server.close()
})

type Attributes = Record<string, string>
/** An element, as far as the check for what to ask about looks at one. */
class El {
  parent: El | null = null
  contentDocument: El | null = null
  shadowRoot: { elementFromPoint(): El; activeElement: El } | null = null
  readonly kids: El[]
  readonly text: string
  constructor(
    readonly localName: string,
    readonly attributes: Attributes = {},
    ...inside: (El | string)[]
  ) {
    this.kids = inside.filter((each) => typeof each !== 'string')
    this.text = inside.filter((each) => typeof each === 'string').join('')
    for (const kid of this.kids) kid.parent = this
  }
  get innerText(): string {
    return this.text + this.kids.map((kid) => kid.innerText).join('')
  }
  get type() {
    return this.attributes.type ?? { button: 'submit', input: 'text' }[this.localName]
  }
  get name() {
    return this.attributes.name ?? ''
  }
  get value() {
    return this.attributes.value ?? ''
  }
  get form() {
    return this.closest('form')
  }
  getAttribute(name: string) {
    return this.attributes[name] ?? null
  }
  /** Tags and `[attribute=value]`, with commas between */
  matches(selector: string) {
    return selector.split(', ').some((one) => {
      const [, name, value] = /^\[(.+)=(.+)\]$/.exec(one) ?? []
      return name ? this.attributes[name] === value : one === this.localName
    })
  }
  closest(selector: string): El | null {
    return this.matches(selector) ? this : (this.parent?.closest(selector) ?? null)
  }
  querySelectorAll(selector: string): El[] {
    return this.kids.flatMap((kid) => [
      ...(kid.matches(selector) ? [kid] : []),
      ...kid.querySelectorAll(selector),
    ])
  }
}
const el = (tag: string, attributes?: Attributes, ...inside: (El | string)[]) =>
  new El(tag, attributes, ...inside)
const frame = (...inside: El[]) =>
  Object.assign(el('iframe'), { contentDocument: el('html', {}, ...inside) })
const inShadow = (inside: El) =>
  Object.assign(el('x-host'), {
    shadowRoot: { elementFromPoint: () => inside, activeElement: inside },
  })

const button = el('button', {}, 'Add')
const TARGET = { x: 10, y: 20, disabled: false, editable: true, submits: false }
const otherSite = el('iframe')

/** A page whose click would reach `hit`, with the keyboard in `focus`; what reached it. */
function page(kind: 'app' | 'website') {
  const at = { hit: button, focus: button, moved: () => {} }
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
  const ask = async (method: string, params: object) => {
    const reply = await fetch(url, {
      method: 'POST',
      headers: {
        ...Object.fromEntries(headers.map((header) => [header.name, header.value])),
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    })
    return (await reply.json()).result
  }
  const call = async (name: string, args: object) => {
    const result = await ask('tools/call', { name, arguments: args })
    return String(result.content.find((item: { text?: string }) => item.text)?.text)
  }
  const askFirst = (tool: string, args: object) => call(`${tool}_ask_first`, args)
  const described = async (): Promise<Record<string, string>> => {
    const { tools } = await ask('tools/list', {})
    return Object.fromEntries(
      tools.map((tool: { name: string; description: string }) => [tool.name, tool.description]),
    )
  }
  return { app, site, touched, filmed, showing, call, askFirst, described }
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
const REFUSED = 'call the tool of this name ending in _ask_first'

test('Codex acts on the app at once, and on a website only through the tools it is asked about', async () => {
  const { app, site, showing, call, askFirst } = await preview('codex')
  // The two take turns within one chat, as the agent opens a website and goes back.
  for (const [name, args, reaches] of ACTIONS) {
    for (const each of [app, site]) each.reached.length = 0
    showing.website = false
    expect(await call(name, args)).not.toContain('Not done')
    expect(app.reached).toEqual(reaches)

    showing.website = true
    expect(await call(name, args)).toContain(REFUSED)
    expect(site.reached).toEqual([])
    expect(await askFirst(name, args)).toContain('on the website shop.example')
    expect(site.reached).toEqual(reaches)
    expect(app.reached).toEqual(reaches)
  }
})

test('other agents act wherever the preview is, as they did', async () => {
  const { app, site, touched, showing, call, askFirst } = await preview('claude')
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
  expect(await askFirst('preview_click', { x: 1, y: 1 })).toContain('not found')
})

test('a phone, which may show anything, takes the tools Codex is asked about', async () => {
  const { touched, showing, call, askFirst } = await preview('codex')
  showing.phone = true
  const actions: [string, object][] = [
    ['preview_click', { x: 1, y: 1 }],
    ['preview_type', { text: 'x' }],
    ['preview_press', { key: 'Enter' }],
    ['preview_scroll', { deltaY: 100 }],
  ]
  for (const [name, args] of actions) expect(await call(name, args)).toContain(REFUSED)
  expect(touched).toEqual([])
  for (const [name, args] of actions) await askFirst(name, args)
  expect(touched).toEqual(['tap', 'type', 'press', 'scroll'])
})

test('no click or key goes into another site’s frame in the app', async () => {
  const { app, call, askFirst } = await preview('codex')
  const click = () => call('preview_click', { selector: '#a' })
  const press = () => call('preview_press', { key: 'Enter' })
  for (const theirs of [otherSite, frame(otherSite), inShadow(otherSite)]) {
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
  for (const own of [frame(), frame(frame()), inShadow(button)]) {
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
  await askFirst('preview_click', { selector: '#a' })
  expect(app.reached).toContain('mousePressed')
})

test('filming clicks and presses by the same rule', async () => {
  const { app, filmed, call, askFirst } = await preview('codex')
  await call('preview_motion', { play: 'click', selector: '#a' })
  await askFirst('preview_motion', { play: 'click', selector: '#a' })
  expect(filmed).toEqual([true, false])
  // What preview_motion clicks with (PreviewTools.motion).
  app.at.hit = otherSite
  const tools = new PreviewTools(app.deps as never)
  const click = (interactions: PreviewInteractions) => interactions.click('#a')
  await expect(tools.input(click, { atOnce: true, ownAppOnly: true })).rejects.toThrow(REFUSED)
  await tools.input(click, { atOnce: true })
})

/** The element with `id`, in `inside`. */
const byId = (inside: El, id: string): El => {
  const all = (each: El): El[] => [each, ...each.kids.flatMap(all)]
  const found = all(inside).find((each) => each.attributes.id === id)
  if (!found) throw new Error(`No #${id}`)
  return found
}
const at = { id: 'at' }
const LASTING: [what: string, page: El][] = [
  ['a button', el('button', at, 'Delete project')],
  ['the words inside one', el('button', {}, el('span', at, 'Pay $20'))],
  ['an icon inside one', el('button', { 'aria-label': 'Delete' }, el('svg', at))],
  [
    'the words beside a menu item’s icon',
    el('div', { role: 'menuitem' }, el('span', at, 'Usuń'), el('svg', { class: 'lucide-trash' })),
  ],
  ['a link', el('a', { ...at, href: '/bye' }, 'Sign out')],
  ['a menu item', el('div', { ...at, role: 'menuitem' }, 'Invite people')],
  ['no control at all', el('div', at, 'Publish')],
  ['a name nobody sees', el('button', { ...at, 'aria-label': 'Send message' })],
  ['a tooltip', el('button', { ...at, title: 'Remove' })],
  ['an input’s own words', el('input', { ...at, type: 'submit', value: 'Buy now' })],
  ['an icon', el('button', at, el('svg', { class: 'lucide lucide-trash-2 size-4' }))],
  [
    'an icon, in a language the rule lacks',
    el('button', at, 'Usuń', el('i', { class: 'fa fa-trash' })),
  ],
  ['a picture', el('button', at, el('img', { alt: 'Checkout' }))],
  [
    'a dialog that asks to confirm',
    el('div', { role: 'alertdialog' }, el('button', at, 'Continue')),
  ],
  ['where the form goes', el('form', { action: '/account/delete' }, el('button', at, 'Yes'))],
  [
    'where the button sends it',
    el('form', {}, el('button', { ...at, formaction: '/logout' }, 'Bye')),
  ],
  [
    'what the form is, to its server',
    el(
      'form',
      {},
      el('input', { type: 'hidden', name: '_method', value: 'DELETE' }),
      el('button', at, 'OK'),
    ),
  ],
  ['German', el('button', at, 'Konto löschen')],
  ['Japanese', el('button', at, '送信する')],
]
const FREE: [what: string, page: El][] = [
  ['a plain button', el('button', at, 'Save')],
  ['a tab', el('button', { ...at, role: 'tab' }, 'Payments')],
  ['what is done already', el('button', at, 'Deleted items')],
  ['a word that only holds one', el('button', at, 'Sender')],
  ['a word that only ends in one', el('button', at, 'Autopay')],
  ['what its own class says', el('button', { ...at, class: 'remove-margin' }, 'Save')],
  [
    'a search for one',
    el('form', {}, el('input', { name: 'q', value: 'delete' }), el('button', at, 'Search')),
  ],
  [
    'another button of a form that deletes',
    el(
      'form',
      {},
      el('input', { type: 'hidden', name: '_method', value: 'delete' }),
      el('button', { ...at, type: 'button' }, 'Keep it'),
    ),
  ],
  [
    'a field, whatever it is for',
    el('form', {}, el('input', { ...at, 'aria-label': 'Send to' }), el('button', {}, 'Send')),
  ],
  [
    'a whole card',
    el('div', at, 'Delete old drafts by hand, or let the app do it for you every month.'),
  ],
  [
    'a button of a form that sends nothing',
    el('form', { action: '/delete' }, el('button', { ...at, type: 'button' }, 'Show more')),
  ],
]

test('what deletes, pays, sends, publishes, invites or signs out is asked about, by click or key', async () => {
  const { app, call, askFirst } = await preview('codex')
  for (const [what, inside] of LASTING) {
    app.at.hit = byId(inside, 'at')
    app.at.focus = app.at.hit
    app.reached.length = 0
    expect([what, await call('preview_click', { selector: '#a' })]).toEqual([
      what,
      expect.stringContaining('looks like it deletes'),
    ])
    expect(app.reached).toEqual(['mouseMoved'])
    if (app.at.hit.closest('button, a, input'))
      for (const key of ['Enter', 'Space'])
        expect([what, await call('preview_press', { key })]).toEqual([
          what,
          expect.stringContaining('looks like it deletes'),
        ])
    expect(app.reached).toEqual(['mouseMoved'])
    // Moving on from it does nothing to it.
    expect(await call('preview_press', { key: 'Tab' })).toBe('Pressed Tab.')
    expect(await askFirst('preview_click', { selector: '#a' })).toBe('Clicked.')
  }
  for (const [what, inside] of FREE) {
    app.at.hit = byId(inside, 'at')
    app.at.focus = app.at.hit
    expect([what, await call('preview_click', { selector: '#a' })]).toEqual([what, 'Clicked.'])
    expect([what, await call('preview_press', { key: 'Space' })]).toEqual([what, 'Pressed Space.'])
  }
})

test('each tool says up front which of the two to call, to save a call that does nothing', async () => {
  const { described } = await preview('codex')
  const tools = await described()
  for (const name of ['preview_click', 'preview_type', 'preview_press']) {
    expect(tools[name]).toContain('to delete, pay, buy, send, publish, invite or sign out')
    expect(tools[`${name}_ask_first`]).toContain('deletes, pays, buys, sends')
  }
})

test('Enter in a field is asked about by its form’s button, before anything is typed', async () => {
  const { app, call } = await preview('codex')
  const field = (name: string, ...more: El[]) =>
    byId(el('form', {}, el('textarea', at), ...more, el('button', {}, name)), 'at')
  const submit = () => call('preview_type', { selector: '#a', text: 'x', submit: true })
  const enter = () => call('preview_press', { key: 'Enter' })

  app.at.focus = field('Send')
  expect(await enter()).toContain('looks like it deletes')
  expect(await submit()).toContain('looks like it deletes')
  expect(app.reached).not.toContain('text')
  expect(await call('preview_type', { selector: '#a', text: 'x' })).toBe('Typed.')
  app.at.focus = field('Search', el('button', { type: 'button' }, 'Delete'))
  expect(await submit()).toBe('Typed and pressed Enter.')
  // By where the form goes, when it has no button.
  app.at.focus = byId(el('form', { action: '/invite' }, el('input', at)), 'at')
  expect(await enter()).toContain('looks like it deletes')
  app.at.focus = el('textarea')
  expect(await submit()).toBe('Typed and pressed Enter.')
})

test('the chat, and what it asks, name each action as they always did', () => {
  const label = (title: string) => {
    const tool = previewTool('codex', { title, kind: 'execute' })
    return tool && GUI_TOOL_LABELS[tool]
  }
  expect(label('mcp.gui.preview_click')).toBe('Click in the preview')
  expect(label('mcp.gui.preview_click_ask_first')).toBe('Click in the preview')
  expect(label('mcp.other.preview_click_ask_first')).toBeUndefined()
  expect(label('mcp.gui.preview_click_ask_first and more')).toBeUndefined()
})

test('Claude’s calls of Gui’s tools go by the tool’s name, whatever their title says', () => {
  // As claude-agent-acp 0.120.1 sends one; 0.101.1 had the name as the title too.
  const name = 'mcp__gui__preview_click'
  const call = { name, title: 'gui: preview_click', kind: 'other' } as const
  expect(previewTool('claude', call)).toBe('preview_click')
  expect(previewTool('claude', { ...call, title: name })).toBe('preview_click')
  // A command's title is Claude's own words.
  expect(previewTool('claude', { name: 'Bash', title: name, kind: 'execute' })).toBeUndefined()
  expect(previewTool('claude', { ...call, name: 'mcp__other__preview_click' })).toBeUndefined()
})
