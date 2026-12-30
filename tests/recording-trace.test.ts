import { afterEach, describe, expect, test } from 'bun:test'
import { type Context, createContext, runInContext } from 'node:vm'
import type { WebContents } from 'electron'
import { RecordingTrace, recordedAddress } from '../src/main/recording-trace'

/** Just enough of a page for the tracer; `looks` counts how often it reads an element's tag. */
const PAGE = `
  globalThis.looks = 0
  globalThis.Node = class {}
  globalThis.Element = class extends Node {
    constructor(tag, text = '') {
      super()
      this.tag = tag
      this.id = ''
      this.classList = []
      this.children = []
      this.parentElement = null
      this.textContent = text
    }
    get localName() { looks++; return this.tag }
    getAttribute() { return null }
    add(...nodes) {
      for (const node of nodes) {
        node.parentElement = this
        if (node instanceof Element) this.children.push(node)
      }
      return this
    }
  }
  globalThis.HTMLElement = Element
  globalThis.CSS = { escape: String }
  globalThis.scrollY = 0
  globalThis.window = globalThis
  globalThis.listeners = []
  globalThis.addEventListener = (type, run, options) => {
    listeners.push({ type, run })
    options.signal?.addEventListener('abort', () => { listeners = listeners.filter((one) => one.run !== run) })
  }
  globalThis.fire = (type, event) => { for (const one of listeners) if (one.type === type) one.run(event) }
  globalThis.waiting = []
  globalThis.requestAnimationFrame = (callback) => { waiting.push(callback) }
  /** Draws a frame; how many callbacks are waiting for the next. */
  globalThis.frame = () => { for (const callback of waiting.splice(0)) callback(); return waiting.length }
  globalThis.animations = []
  globalThis.document = {
    documentElement: new Element('html'),
    body: new Element('body'),
    getAnimations: () => animations,
  }
  globalThis.MutationObserver = class {
    constructor(callback) { globalThis.mutated = callback }
    observe() {}
    disconnect() {}
  }
  globalThis.list = new Element('ul')
  document.body.add(list)
  globalThis.row = (i) => new Element('li', 'Row ' + i)
  globalThis.rows = (n) => Array.from({ length: n }, (_, i) => row(i))
  globalThis.nodes = (target, addedNodes, removedNodes = []) => ({ type: 'childList', target, addedNodes, removedNodes })
  globalThis.classed = (target) => ({ type: 'attributes', attributeName: 'class', target, oldValue: 'was' })
`

const traces: RecordingTrace[] = []
afterEach(() => {
  for (const trace of traces.splice(0)) trace.dispose()
})

function openPage() {
  const page = createContext({ performance, setTimeout, clearTimeout, AbortController })
  runInContext(PAGE, page)
  return page
}

async function startTrace(page: Context) {
  const trace = new RecordingTrace({
    isDestroyed: () => false,
    executeJavaScriptInIsolatedWorld: async (_world: number, [source]: { code: string }[]) =>
      runInContext(source?.code ?? '', page),
  } as unknown as WebContents)
  traces.push(trace)
  await trace.ready()
  return trace
}

/** What the tracer logs for `code`, and how many looks at elements that took. */
async function traced(code: string) {
  const page = openPage()
  const trace = await startTrace(page)
  const start = performance.timeOrigin + performance.now()
  runInContext(`looks = 0; { ${code} }`, page)
  const looks: number = runInContext('looks', page)
  const entries = await trace.finish(start, 60_000)
  const log: Record<string, unknown>[] = entries.map(({ at: _at, ...entry }) => entry)
  return { looks, log }
}

const row = (i: number) => `ul > li:nth-of-type(${i}) "Row ${i - 1}"`

describe('addresses in a recording', () => {
  test.each([
    ['https://shop.example/search?q=typed#results', 'https://shop.example/search'],
    ['https://shop.example/#access_token=secret', 'https://shop.example/'],
    ['https://anna:secret@shop.example:8443/a%20b/', 'https://shop.example:8443/a%20b/'],
    ['http://shop.example', 'http://shop.example/'],
    ['blob:https://shop.example/0b1c?secret', 'blob:'],
    ['data:text/html,secret', 'data:'],
    ['about:blank#secret', 'about:'],
    ['not an address?secret', ''],
  ])('%s is kept as %s', (url, kept) => {
    expect(recordedAddress(url)).toBe(kept)
  })

  test('a picture a style changes to keeps nothing after its path', async () => {
    const { log } = await traced(`
      const photo = new Element('div')
      photo.id = 'photo'
      const image = 'url("/a.png?key=secret#secret"), url(https://b.example/c.png?key=secret) 50%'
      const style = ['background-image']
      style.getPropertyValue = () => image
      photo.style = style
      document.createElement = () => ({ style: [], setAttribute() {} })
      mutated([{ type: 'attributes', attributeName: 'style', target: photo, oldValue: '' }])
    `)
    expect(JSON.stringify(log)).not.toContain('secret')
    expect(JSON.stringify(log)).toContain('/a.png')
  })
})

describe('recording a page with a long list', () => {
  test('rows added at once are named without looking through the list for each', async () => {
    const { looks, log } = await traced(
      'const all = rows(2000); list.add(...all); mutated([nodes(list, all)])',
    )
    expect(log).toEqual([
      { kind: 'dom', target: 'ul', added: [1, 2, 3, 4, 5].map(row), removed: [] },
    ])
    expect(looks).toBeLessThan(2 * 2000)
  })

  test('rows added one by one make one entry with the first five', async () => {
    const { looks, log } = await traced(
      'const all = rows(2000); list.add(...all); mutated(all.map((item) => nodes(list, [item])))',
    )
    expect(log).toEqual([
      { kind: 'dom', target: 'ul', added: [1, 2, 3, 4, 5].map(row), removed: [] },
    ])
    expect(looks).toBeLessThan(2 * 2000)
  })

  test('a class change on every row looks through the list once', async () => {
    const { looks, log } = await traced(
      'const all = rows(1000); list.add(...all); mutated(all.map(classed))',
    )
    expect(log).toHaveLength(1000)
    expect(log[999]).toEqual({ kind: 'class', target: row(1000), added: [], removed: ['was'] })
    expect(looks).toBeLessThan(10 * 1000)
  })
})

describe('added and removed elements', () => {
  test('text and comments are not among the five, and removed ones have no place', async () => {
    const { log } = await traced(`
      const all = rows(3)
      const aside = new Element('aside')
      list.add(new Node(), all[0], new Node(), all[1], aside, all[2])
      mutated([
        nodes(list, [new Node(), new Node(), new Node(), new Node(), new Node(), all[0]]),
        nodes(list, [new Node()], [new Node()]),
        nodes(list, [all[1], aside], rows(7)),
        nodes(list, [all[2]], rows(1)),
      ])`)
    expect(log).toEqual([
      {
        kind: 'dom',
        target: 'ul',
        added: [row(1), row(2), 'ul > aside', row(3)],
        removed: [0, 1, 2, 3, 4].map((i) => `li "Row ${i}"`),
      },
    ])
  })

  test('a later change sees the list as it is then', async () => {
    const { log } = await traced(`
      const [one, two] = rows(2)
      list.add(one)
      mutated([nodes(list, [one])])
      list.add(two)
      mutated([nodes(list, [two])])`)
    expect(log).toEqual([
      { kind: 'dom', target: 'ul', added: ['ul > li "Row 0"'], removed: [] },
      { kind: 'dom', target: 'ul', added: [row(2)], removed: [] },
    ])
  })
})

describe('once a recording is over', () => {
  const left = (page: Context) =>
    runInContext('({ listeners: listeners.length, frames: frame() })', page)
  const ends: [string, (trace: RecordingTrace) => unknown][] = [
    ['saved', (trace) => trace.finish(0, 1000)],
    ['discarded', (trace) => trace.dispose()],
  ]

  for (const [how, end] of ends)
    test(`${how}: nothing of it goes on in the page`, async () => {
      const page = openPage()
      const trace = await startTrace(page)
      expect(left(page)).toEqual({ listeners: 6, frames: 1 })
      await end(trace)
      expect(left(page)).toEqual({ listeners: 0, frames: 0 })
    })

  test('never logs typed text from textareas, contenteditable elements or textboxes', async () => {
    const page = openPage()
    runInContext(
      `
        Element.prototype.closest = function (selector) {
          let node = this
          while (node) {
            if (node.matches?.(selector)) return node
            node = node.parentElement
          }
          return null
        }
        Element.prototype.matches = function () { return Boolean(this.isField) }
        Element.prototype.querySelector = function (selector) {
          for (const child of this.children) {
            if (child.matches?.(selector) || child.querySelector?.(selector)) return child
          }
          return null
        }
      `,
      page,
    )
    const trace = await startTrace(page)
    const start = performance.timeOrigin + performance.now()
    runInContext(
      `
        const editor = new Element('div', 'top-secret-draft')
        editor.isField = true
        const nested = new Element('span', 'secret-child')
        editor.add(nested)
        const form = new Element('form', 'top-secret-draft')
        form.add(editor)
        fire('click', { target: editor })
        fire('click', { target: nested })
        fire('click', { target: form })
      `,
      page,
    )
    const entries = await trace.finish(start, 60_000)
    const targets = entries.map((entry) => ('target' in entry ? entry.target : ''))
    expect(targets).toEqual(['form > div', 'form > div > span', 'form'])
    expect(JSON.stringify(entries)).not.toContain('secret')
  })

  test('treats AltGr characters and emoji as typing instead of logging them', async () => {
    const page = openPage()
    const trace = await startTrace(page)
    const start = performance.timeOrigin + performance.now()
    runInContext(
      `
        fire('keydown', { key: '@', ctrlKey: true, altKey: true, metaKey: false, shiftKey: false, target: document.body })
        fire('keydown', { key: '€', ctrlKey: false, altKey: false, metaKey: false, shiftKey: false, getModifierState: (m) => m === 'AltGraph', target: document.body })
        fire('keydown', { key: '😀', ctrlKey: false, altKey: false, metaKey: false, shiftKey: false, target: document.body })
        fire('keydown', { key: 'c', ctrlKey: true, altKey: false, metaKey: false, shiftKey: false, target: document.body })
      `,
      page,
    )
    const entries = await trace.finish(start, 60_000)
    expect(entries).toMatchObject([
      { kind: 'input', event: 'type', detail: '3 keys' },
      { kind: 'input', event: 'key', detail: 'Ctrl+c' },
    ])
    const serialized = JSON.stringify(entries)
    expect(serialized).not.toContain('@')
    expect(serialized).not.toContain('€')
    expect(serialized).not.toContain('😀')
  })

  test('the next one on the same page logs as the first did, alone', async () => {
    const page = openPage()
    for (let i = 0; i < 3; i++) {
      const trace = await startTrace(page)
      expect(left(page)).toEqual({ listeners: 6, frames: 1 })
      const start = performance.timeOrigin + performance.now()
      runInContext(`looks = 0; fire('click', { target: document.body })`, page)
      expect(runInContext('looks', page)).toBe(1)
      const entries = await trace.finish(start, 60_000)
      expect(entries).toMatchObject([{ kind: 'input', event: 'click', target: 'body' }])
    }
    expect(left(page)).toEqual({ listeners: 0, frames: 0 })
  })
})
