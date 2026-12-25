import { afterEach, describe, expect, test } from 'bun:test'
import { createContext, runInContext } from 'node:vm'
import type { WebContents } from 'electron'
import { RecordingTrace } from '../src/main/recording-trace'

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
  globalThis.addEventListener = () => {}
  globalThis.requestAnimationFrame = () => {}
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

/** What the tracer logs for `code`, and how many looks at elements that took. */
async function traced(code: string) {
  const page = createContext({ performance, setTimeout, clearTimeout })
  runInContext(PAGE, page)
  const trace = new RecordingTrace({
    isDestroyed: () => false,
    executeJavaScriptInIsolatedWorld: async (_world: number, [source]: { code: string }[]) =>
      runInContext(source?.code ?? '', page),
  } as unknown as WebContents)
  traces.push(trace)
  await trace.ready()
  const start = performance.timeOrigin + performance.now()
  runInContext(`looks = 0; { ${code} }`, page)
  const looks: number = runInContext('looks', page)
  const entries = await trace.finish(start, 60_000)
  const log: Record<string, unknown>[] = entries.map(({ at: _at, ...entry }) => entry)
  return { looks, log }
}

const row = (i: number) => `ul > li:nth-of-type(${i}) "Row ${i - 1}"`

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
