import { describe, expect, test } from 'bun:test'
import { REACT_INFO } from '../src/main/inspector'

interface Fiber {
  child: object | null
  alternate?: Fiber | null
  _debugOwner?: object
}
type Fake = Record<string, unknown> & { parentElement: Fake | null }

// biome-ignore lint/suspicious/noExplicitAny: React's internals, made up
type Any = Record<string, any>

const CHILD = {}

/** Fake elements, outermost first, each inside the one before; returns the innermost. */
function nested(...elements: Record<string, unknown>[]): Fake {
  let parent: Fake | null = null
  for (const props of elements) {
    parent = { nodeType: 1, localName: 'div', children: [], ...props, parentElement: parent }
  }
  if (!parent) throw new Error('no elements')
  return parent
}

const react = (fiber: Fiber, key = '__reactFiber$x1') => ({ [key]: fiber })

/**
 * Runs REACT_INFO on the element as the page would, on a Next.js page unless `page` says
 * otherwise, loaded `loaded` ms ago (null: still loading). `waits` counts its 100 ms waits, and `onWait` is what the page does in one.
 */
async function run(
  el: Fake,
  {
    wait = true,
    page = { __NEXT_DATA__: {} },
    loaded = 60_000 as number | null,
    onWait = () => {},
  } = {},
) {
  let waits = 0
  let now = 90_000
  const loadEventEnd = loaded === null ? 0 : now - loaded
  const setTimeout = (done: () => void) => {
    waits++
    now += 100
    onWait()
    done()
  }
  const script = new Function('self', 'performance', 'setTimeout', `return ${REACT_INFO}`)(
    page,
    { now: () => now, getEntriesByType: () => [{ loadEventEnd }] },
    setTimeout,
  ) as (
    this: Fake,
    wait: boolean,
  ) => Promise<{
    componentStack: string[]
    debugStack: string | null
    servedStack: string | null
    drawn: object | null
  }>
  const info = await script.call(el, wait)
  return { waits, ...info }
}

const FULL = 30

describe("REACT_INFO's wait for hydration", () => {
  test('none for HTML React was handed, or a script drew: nothing of React’s is inside', async () => {
    const childless = react({ child: null })
    expect((await run(nested(react({ child: CHILD }), childless, {}))).waits).toBe(0)
    // Deeper in it, with React 16's key, and once React has rendered the parent again.
    expect((await run(nested(childless, {}, {}, {}))).waits).toBe(0)
    const old = react({ child: null }, '__reactInternalInstance$x1')
    expect((await run(nested(old, {}))).waits).toBe(0)
    const again = react({ child: null, alternate: { child: null } })
    expect((await run(nested(again, {}))).waits).toBe(0)
  })

  test('an element React reaches late is waited for, and gets its component', async () => {
    const el = nested({ id: '' }, {})
    let left = 5
    const { waits, componentStack } = await run(el, {
      onWait: () => {
        if (--left === 0) Object.assign(el, react({ child: null, _debugOwner: { name: 'Hero' } }))
      },
    })
    expect(waits).toBe(5)
    expect(componentStack).toEqual(['Hero'])
  })

  test('it ends as soon as React has hydrated around the element', async () => {
    const parent = nested({})
    const el = nested({})
    el.parentElement = parent
    let left = 3
    const onWait = () => {
      if (--left === 0) Object.assign(parent, react({ child: null }))
    }
    expect((await run(el, { onWait })).waits).toBe(3)
  })

  test('kept while the element may still be React’s', async () => {
    // A boundary still to hydrate, or anything else of React's, is a child of the parent.
    expect((await run(nested(react({ child: CHILD }), {}))).waits).toBe(FULL)
    // The parent's fiber is the stale copy, from before it had children.
    const stale = react({ child: null, alternate: { child: CHILD } })
    expect((await run(nested(stale, {}))).waits).toBe(FULL)
    // No React around it yet.
    expect((await run(nested({}, {}))).waits).toBe(FULL)
  })

  test('kept until the page has been loaded for 3 s: a script may start another root', async () => {
    const childless = react({ child: null })
    expect((await run(nested(childless, {}), { loaded: null })).waits).toBe(FULL)
    expect((await run(nested(childless, {}), { loaded: 0 })).waits).toBe(FULL)
    expect((await run(nested(childless, {}), { loaded: 2000 })).waits).toBe(10)
  })

  test('kept in another root that is still hydrating inside HTML React was handed', async () => {
    const outer = react({ child: null })
    const root = { __reactContainer$x2: {} }
    expect((await run(nested(outer, root, {}))).waits).toBe(FULL)
    expect((await run(nested(outer, { _reactRootContainer: {} }, {}))).waits).toBe(FULL)
    // The root's container is itself an element of the outer root.
    expect((await run(nested({ ...outer, ...root }, {}))).waits).toBe(FULL)
    // That root has hydrated, and was handed HTML of its own.
    expect((await run(nested(outer, root, react({ child: null }), {}))).waits).toBe(0)
  })

  test('none when told not to, or on a page React didn’t render on the server', async () => {
    expect((await run(nested({}, {}), { wait: false })).waits).toBe(0)
    expect((await run(nested({}, {}), { page: {} as never })).waits).toBe(0)
  })
})

describe('REACT_INFO’s facts about the place', () => {
  const APP = 'http://localhost:5173/src/App.jsx'
  const stack = (line: number) => ({ stack: `Error\n    at App (${APP}:${line}:3)` })

  /** The facts for an element with `fiber`, on a page that got its script 500 ms in. */
  async function facts(fiber: Any) {
    const info = new Function('performance', `return ${REACT_INFO}`)({
      timeOrigin: 1000,
      getEntriesByType: () => [
        { name: APP, startTime: 500, decodedBodySize: 70 },
        { name: 'http://localhost:5173/src/Other.jsx', startTime: 900 },
      ],
    })
    return (await info.call(nested({ __reactFiber$x: fiber }), false)) as Any
  }

  /** A root over `parent` over `fiber`, as React has them after `draws` drawings in place. */
  function tree(parent: Any, fiber: Any, draws = 1) {
    const root: Any = { return: null }
    root.stateNode = { current: root }
    Object.assign(parent, { return: root })
    Object.assign(fiber, { return: parent })
    root.child = parent
    parent.child = { type: 'i', return: parent, sibling: fiber }
    if (draws === 1) return fiber
    // The element keeps pointing to the first copy; the page has the other one.
    const now: Any = { ...parent, return: root, alternate: parent }
    parent.alternate = now
    const { props } = parent.memoizedProps.children[1] ?? { props: {} }
    const copy: Any = { ...fiber, return: now, memoizedProps: props, alternate: fiber }
    fiber.alternate = copy
    now.child = { type: 'i', return: now, sibling: copy }
    root.child = now
    return fiber
  }

  test('React 19: the place of the element its parent holds now, not the first drawing’s', async () => {
    const drawn = { className: 'new', children: 'Now' }
    const parent = {
      type: 'main',
      memoizedProps: { children: [null, { props: drawn, _debugStack: stack(9) }] },
    }
    const old = { type: 'p', _debugStack: stack(2), memoizedProps: { className: 'old' } }
    const { debugStack, facts: got } = await facts(tree(parent, old, 2))
    expect(debugStack).toContain('App.jsx:9:3')
    expect(got).toMatchObject({
      since: 1000,
      scripts: [{ url: APP, at: 1500, size: 70 }],
      last: true,
      look: { tag: 'p', props: { className: 'new' }, text: 'Now' },
    })
  })

  test('the code of the component that drew it, and of those around that', async () => {
    const [Page, Card, List] = [() => 'page', () => 'card', () => 'list']
    const root = { type: Page, tag: 0 }
    const card = { type: Card, tag: 0, _debugOwner: root }
    const list = { type: { render: List }, tag: 11, _debugOwner: card }
    const drawn = (_debugOwner: Any) =>
      facts(
        tree(
          { type: 'main', memoizedProps: {} },
          { type: 'p', _debugStack: stack(2), memoizedProps: {}, _debugOwner },
        ),
      )
    const { drawnBy, facts: got } = await drawn(list)
    expect(drawnBy).toEqual([List, Card, Page])
    expect([got.code, ...got.around]).toEqual([List, Card, Page].map(String))
    // A server component around it is a plain record; what's further out isn't looked at.
    const served = { name: 'Page', env: 'Server' }
    expect((await drawn({ ...card, _debugOwner: served })).drawnBy).toEqual([Card])
    expect((await drawn(served)).facts).toMatchObject({ code: null, around: [] })
    // The first is always the one that drew it.
    const long = { type: new Function(`/*${'x'.repeat(200_000)}*/`), tag: 0, _debugOwner: card }
    expect((await drawn(long)).facts).toMatchObject({ code: null, around: [] })
  })

  test('an element nothing holds: its place is the last only while it was drawn once', async () => {
    const root = () => ({ type: 'p', _debugStack: stack(2), memoizedProps: {} })
    const parent = () => ({ type: () => 0, memoizedProps: { children: [null, null] } })
    expect((await facts(tree(parent(), root()))).facts.last).toBe(true)
    const { debugStack, facts: got } = await facts(tree(parent(), root(), 2))
    expect(debugStack).toContain('App.jsx:2:3')
    expect(got.last).toBe(false)
    // Taken off the page meanwhile: nothing is known.
    const gone = tree(parent(), root())
    gone.return.child = null
    expect((await facts(gone)).facts.last).toBe(false)
  })

  test('React 18: both copies’ places, or the held element’s, and those around it', async () => {
    const source = (lineNumber: number, fileName = '/x/src/App.jsx') => ({
      _source: { fileName, lineNumber, columnNumber: 5 },
    })
    const at = (line: number) => ({ _debugSource: source(line)._source })
    const drawn = { children: 'x' }
    const held = { type: 'p', props: drawn, ...source(9) }
    const deep = { type: 'b', props: {}, ...source(8) }
    const parent = {
      type: 'main',
      memoizedProps: {
        children: [
          { type: () => 0, props: { children: [deep, 'text'] }, ...source(7) },
          held,
          { type: 'u', props: {}, ...source(3, '/x/src/Other.jsx') },
        ],
      },
    }
    const first = await facts(tree(parent, { type: 'p', memoizedProps: {}, ...at(2) }, 2))
    expect(first.debugSource).toEqual({
      fileName: '/x/src/App.jsx',
      lineNumber: 9,
      columnNumber: 5,
    })
    expect(first.facts.places).toEqual([{ line: 9, column: 5, tag: 'p' }])
    expect(first.facts.near).toEqual([
      { line: 7, column: 5, tag: null },
      { line: 9, column: 5, tag: 'p' },
      { line: 8, column: 5, tag: 'b' },
    ])
    const lone = tree(
      { type: () => 0, memoizedProps: { children: [null, null] } },
      { type: 'p', memoizedProps: {}, ...at(2) },
      2,
    )
    lone.alternate._debugSource = at(6)._debugSource
    expect((await facts(lone)).facts.places.map(({ line }: Any) => line)).toEqual([6, 2])
  })

  test('the component’s own code, through memo and forwardRef; none for a server component', async () => {
    function App() {}
    const p = (owner: Any) => ({
      type: 'p',
      _debugStack: stack(2),
      memoizedProps: {},
      _debugOwner: owner,
    })
    const code = async (type: unknown) =>
      (await facts(tree({ type: 'main' }, p({ tag: 0, return: null, type })))).facts.code
    expect(await code(App)).toBe(App.toString())
    expect(await code({ type: { render: App } })).toBe(App.toString())
    expect(await code({ $$typeof: 'lazy' })).toBeNull()
    expect((await facts(tree({ type: 'main' }, p({ name: 'Page' })))).facts.code).toBeNull()
  })

  test('values that aren’t text are named but not told, and a huge look not at all', async () => {
    const look = async (memoizedProps: Any) =>
      (await facts(tree({ type: 'main' }, { type: 'p', _debugStack: stack(2), memoizedProps })))
        .facts.look
    expect(await look({ id: 'a', onClick: () => 0, style: {}, ref: 1, children: [1] })).toEqual({
      tag: 'p',
      props: { id: 'a', onClick: null, style: null },
      text: null,
    })
    expect(await look({ children: 'x'.repeat(30_000) })).toBeNull()
  })

  test('what can’t be read costs the facts, not the place or the component', async () => {
    const trap = new Proxy([], {
      get() {
        throw new Error('no')
      },
    })
    const p = { type: 'p', _debugStack: stack(2), _debugOwner: { name: 'App' }, memoizedProps: {} }
    const info = await facts(tree({ type: 'main', memoizedProps: { children: trap } }, p))
    expect(info.facts).toBeNull()
    expect(info.debugStack).toContain('App.jsx:2:3')
    expect(info.componentStack).toEqual(['App'])
  })
})

describe('where an element was written', () => {
  const at = (line: number) => ({
    stack: `Error\n at Card (about://React/Server/file:///a.js?1:${line}:1)`,
  })
  /** An element React drew: its place, and what its parent holds. */
  function drawn(first: number, holds: (props: object) => unknown, more: object = {}) {
    const props = { className: 'note', children: 'Hi' }
    const parent = { memoizedProps: holds(props) }
    const fiber = { child: null, _debugStack: at(first), return: parent, ...more }
    return { ...react(fiber), __reactProps$x1: props }
  }
  const element = (props: object, line: number) => ({ $$typeof: 1, props, _debugStack: at(line) })
  const again = { alternate: { child: null, return: null } }
  /** Where React drew it last; `debugStack`, which Gui has always read, stays the first. */
  const place = async (el: Record<string, unknown>) => {
    const { debugStack, servedStack } = await run(nested(el))
    expect(debugStack).toBe(at(1).stack)
    return servedStack
  }

  test('drawn once: where React first drew it', async () => {
    expect(await place(drawn(1, () => null))).toBe(at(1).stack)
  })

  test('drawn again in place: where the element its parent holds now was written', async () => {
    const other = { className: 'note', children: 'Hi' }
    const holds: ((props: object) => unknown)[] = [
      (props) => ({ children: element(props, 2) }),
      (props) => ({ children: [element(other, 3), null, 'text', [element(props, 2)]] }),
      (props) => element(props, 2),
      (props) => [element(other, 3), element(props, 2)],
      (props) => ({ children: { _payload: { value: element(props, 2) } } }),
    ]
    for (const held of holds) expect(await place(drawn(1, held, again))).toBe(at(2).stack)
    // React's page node can keep the older of the two; the newer has the parent that's shown.
    const props = { children: 'Hi' }
    const parent = { memoizedProps: { children: element(props, 2) } }
    const older = {
      child: null,
      _debugStack: at(1),
      return: { memoizedProps: { children: element({ children: 'Hi' }, 1) } },
      alternate: { child: null, return: parent },
    }
    expect(await place({ ...react(older), __reactProps$x1: props })).toBe(at(2).stack)
  })

  test('drawn again and not found there: nowhere, not where it was', async () => {
    const other = { className: 'note', children: 'Hi' }
    const owner = { _debugStack: at(9), name: 'Page' }
    for (const held of [() => null, () => ({ children: element(other, 3) })])
      expect(await place(drawn(1, held, { ...again, _debugOwner: owner }))).toBeNull()
    expect(await place(drawn(1, () => ({ children: element(other, 3) }), again))).toBeNull()
    const loop: unknown[] = []
    loop.push(loop, loop)
    expect(await place(drawn(1, () => loop, again))).toBeNull()
  })

  test('of code the browser runs: only what was read before', async () => {
    const stack = 'Error\n at Card (http://localhost:3000/a.js:1:1)'
    const el = drawn(1, () => null, { ...again, _debugStack: { stack } })
    const info = await run(nested(el))
    expect(info.debugStack).toBe(stack)
    expect([info.servedStack, info.drawn]).toEqual([null, null])
  })

  test('comes with what React drew, not what the page shows', async () => {
    const { drawn: known } = await run(nested({ ...drawn(1, () => null), textContent: 'Typed' }))
    expect(known).toEqual({ id: null, className: 'note', text: 'Hi' })
    const many = { ...drawn(1, () => null), __reactProps$x1: { id: 'a', children: ['Hi', 1] } }
    expect((await run(nested(many))).drawn).toEqual({ id: 'a', className: null, text: null })
  })

  test('that can’t be read leaves the rest as it was', async () => {
    const trap = new Proxy([], {
      get() {
        throw new Error('no')
      },
    })
    const { __reactProps$x1: _, ...without } = drawn(1, () => null) as Record<string, unknown>
    for (const el of [drawn(1, () => ({ children: trap }), again), without]) {
      const info = await run(nested(el))
      expect(info.debugStack).toBe(at(1).stack)
      expect(info.servedStack).toBeNull()
    }
  })
})

test('Vue’s unchanging HTML: the look has the words from before an edit in the page', async () => {
  // Drawn as one piece of HTML, so only the element itself says what it holds.
  const el = nested({ localName: 'main' }, { localName: 'p' }) as Any
  Object.assign(el, { attributes: [{ name: 'class', value: 'a' }], childNodes: [{ data: 'New' }] })
  el.contains = (node: unknown) => node === el
  const type = { __file: '/app/src/App.vue' }
  const component: Any = { type, render: () => null, vnode: { ctx: null }, parent: null }
  const html = { type: Symbol('Static'), children: '<p>Old</p>', el, anchor: el, ctx: component }
  component.subTree = { el: el.parentElement, type: 'main', children: [html] }
  el.parentElement.__vueParentComponent = component
  const page = { timeOrigin: 0, getEntriesByType: () => [] }
  const info = new Function('performance', `return ${REACT_INFO}`)(page)
  const look = async (said?: string) => (await info.call(el, false, said)).facts.look
  expect(await look('Old')).toMatchObject({ tag: 'p', props: { class: 'a' }, text: 'Old' })
  expect(await look()).toMatchObject({ text: 'New' })
})
