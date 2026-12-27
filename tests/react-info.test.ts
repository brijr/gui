import { describe, expect, test } from 'bun:test'
import { REACT_INFO } from '../src/main/inspector'

interface Fiber {
  child: object | null
  alternate?: Fiber | null
  _debugOwner?: object
}
type Fake = Record<string, unknown> & { parentElement: Fake | null }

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
