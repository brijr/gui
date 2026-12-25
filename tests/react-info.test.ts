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
  ) as (this: Fake, wait: boolean) => Promise<{ componentStack: string[] }>
  const { componentStack } = await script.call(el, wait)
  return { waits, componentStack }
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
