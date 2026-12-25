import { expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import type { WebContents } from 'electron'
import { Inspector } from '../src/main/inspector'
import { PreviewInteractions } from '../src/main/preview-interactions'

/**
 * A page that hands out node ids as Chromium does: none before `DOM.getDocument`, which takes
 * back every earlier one, and from then on each change to the page is reported, until the DOM
 * domain is turned off or another page loads.
 */
function fakePage() {
  const asked: string[] = []
  const shown = { highlight: null as unknown }
  const page = { on: false, bound: false, reports: 0, lastId: 0, valid: new Set<unknown>() }
  const bind = () => {
    if (!page.bound) throw new Error('Document needs to be requested first')
    page.valid.add(++page.lastId)
    return page.lastId
  }
  const known = (nodeId: unknown) => {
    if (!page.valid.has(nodeId)) throw new Error('Could not find node with given id')
  }
  const answers: Record<string, (params: Record<string, unknown>) => unknown> = {
    'DOM.enable': () => {
      page.on = true
    },
    'DOM.disable': () => {
      page.on = page.bound = false
      page.valid.clear()
    },
    'Overlay.enable': () => {
      if (!page.on) throw new Error('DOM should be enabled first')
    },
    'DOM.getDocument': () => {
      page.bound = true
      page.valid.clear()
      return { root: { nodeId: bind() } }
    },
    'DOM.querySelector': ({ nodeId, selector }) => {
      known(nodeId)
      return { nodeId: selector === '.missing' ? 0 : bind() }
    },
    'DOM.querySelectorAll': ({ nodeId, selector }) => {
      known(nodeId)
      return { nodeIds: selector === '.missing' ? [] : [bind()] }
    },
    'DOM.pushNodesByBackendIdsToFrontend': () => ({ nodeIds: [bind()] }),
    'DOM.getNodeForLocation': () => {
      if (page.bound) bind()
      return { backendNodeId: 7 }
    },
    'DOM.describeNode': ({ nodeId }) => {
      if (nodeId !== undefined) known(nodeId)
      return { node: { backendNodeId: 7, localName: 'button' } }
    },
    'DOM.getOuterHTML': () => ({ outerHTML: '<button>Save</button>' }),
    'DOM.getBoxModel': () => ({ model: { border: [0, 0, 9, 0, 9, 9, 0, 9] } }),
    'DOM.resolveNode': () => ({ object: { objectId: 'node' } }),
    'CSS.forcePseudoState': ({ nodeId }) => known(nodeId),
    'CSS.getMatchedStylesForNode': ({ nodeId }) => known(nodeId),
    'CSS.getPlatformFontsForNode': ({ nodeId }) => {
      known(nodeId)
      return { fonts: [{ familyName: 'Inter', glyphCount: 4, isCustomFont: false }] }
    },
    'CSS.getComputedStyleForNode': ({ nodeId }) => {
      known(nodeId)
      return { computedStyle: [{ name: 'color', value: 'rgb(1, 2, 3)' }] }
    },
    'Overlay.highlightNode': ({ backendNodeId }) => {
      shown.highlight = backendNodeId
    },
    'Overlay.hideHighlight': () => {
      shown.highlight = null
    },
    'Page.getLayoutMetrics': () => {
      const size = { pageX: 0, pageY: 0, clientWidth: 100, clientHeight: 100 }
      return { cssLayoutViewport: size, cssVisualViewport: size }
    },
    'Page.getFrameTree': () => ({ frameTree: { frame: { id: 'main' } } }),
    'Page.createIsolatedWorld': () => ({ executionContextId: 1 }),
    // The target's facts, and `true` for whether it has the focus.
    'Runtime.callFunctionOn': ({ functionDeclaration }) =>
      String(functionDeclaration).includes('activeElement')
        ? { result: { value: true } }
        : { result: { value: { x: 4, y: 4, tag: 'input', editable: true } } },
  }
  const dbg = Object.assign(new EventEmitter(), {
    attached: true,
    isAttached: () => dbg.attached,
    attach: () => {
      dbg.attached = true
    },
    detach: () => {
      dbg.attached = false
    },
    sendCommand: async (method: string, params: Record<string, unknown> = {}) => {
      asked.push(method)
      if (!dbg.attached) throw new Error('No target available')
      return answers[method]?.(params) ?? {}
    },
  })
  const wc = Object.assign(new EventEmitter(), {
    debugger: dbg,
    isDestroyed: () => false,
    getURL: () => 'http://localhost:3000/',
  })
  const inspector = new Inspector(wc as unknown as WebContents, () => 1)
  const interactions = new PreviewInteractions(
    inspector,
    () => 1,
    () => {},
  )
  /** What the debugger hears when the page changes 300 nodes. */
  const change = () => {
    page.reports = page.bound ? 300 : 0
    return page.reports
  }
  const pick = () => inspector.inspect(7, null, null, { screenshot: false, waitForReact: false })
  const releases = () => asked.filter((method) => method === 'DOM.disable').length
  return { inspector, interactions, dbg, page, shown, asked, answers, change, pick, releases }
}

type Fake = ReturnType<typeof fakePage>
const uses: Record<string, (fake: Fake) => Promise<unknown>> = {
  'a pick': (fake) => fake.pick(),
  "a pick's design details": ({ inspector }) => inspector.designDetails(7, {}, true),
  'reading a hover style': ({ inspector }) => inspector.stateStyles(7, 'hover'),
  'finding an element by selector': ({ inspector }) => inspector.querySelector('.save'),
  "an agent's click": ({ interactions }) => interactions.click('.save'),
  "an agent's hover": ({ interactions }) => interactions.hover('.save'),
  "an agent's typing": ({ interactions }) => interactions.type('.name', 'Ada'),
  "an agent's key press": ({ interactions }) => interactions.press('Enter', '.name'),
  "a walkthrough's step": ({ interactions }) => interactions.locate('.save'),
  'a selector that matches nothing': async ({ inspector, interactions }) => {
    await expect(inspector.querySelector('.missing')).rejects.toThrow('No element matches')
    await expect(interactions.click('.missing')).rejects.toThrow('No element matches')
  },
}

for (const [name, use] of Object.entries(uses))
  test(`page changes aren't reported to Gui after ${name}`, async () => {
    const fake = fakePage()
    await use(fake)
    expect(fake.asked).toContain('DOM.getDocument')
    expect(fake.change()).toBe(0)
    // On again, for what comes next.
    expect(fake.page.on).toBe(true)
  })

test('pointing at elements after a pick reports nothing either', async () => {
  const fake = fakePage()
  await fake.pick()
  expect(await fake.inspector.nodeAt({ x: 4, y: 4 })).toBe(7)
  await fake.inspector.label(7)
  expect(fake.change()).toBe(0)
})

test('the outline stays on the picked element', async () => {
  const fake = fakePage()
  await fake.inspector.highlight(7)
  await fake.pick()
  await fake.inspector.querySelector('.save')
  expect(fake.shown.highlight).toBe(7)
  expect(fake.change()).toBe(0)
})

test('picks, clicks and pointing at once each keep the node ids they use', async () => {
  const fake = fakePage()
  const [first, details, styles, , , node, second] = await Promise.all([
    fake.pick(),
    fake.inspector.designDetails(7, {}, false),
    fake.inspector.stateStyles(7, 'focus'),
    fake.interactions.click('.save'),
    fake.interactions.type('.name', 'Ada'),
    fake.inspector.nodeAt({ x: 4, y: 4 }),
    fake.pick(),
  ])
  expect(first.styles).toEqual({ color: 'rgb(1, 2, 3)' })
  expect(second.styles).toEqual(first.styles)
  expect(details.renderedFonts).toHaveLength(1)
  expect(styles).toEqual({ color: 'rgb(1, 2, 3)' })
  expect(node).toBe(7)
  expect(fake.change()).toBe(0)
  // Nothing got in between off and on.
  fake.asked.forEach((method, i) => {
    if (method === 'DOM.disable') expect(fake.asked[i + 1]).toBe('DOM.enable')
  })
})

test('nothing is turned off when no node ids were asked for', async () => {
  const fake = fakePage()
  await fake.inspector.highlight(7)
  await fake.inspector.nodeAt({ x: 4, y: 4 })
  await fake.interactions.press('Tab')
  expect(fake.releases()).toBe(0)
  await fake.pick()
  await fake.inspector.highlight(7)
  expect(fake.releases()).toBe(1)
})

test('a page that never answers does not hold up the next one in line', async () => {
  const fake = fakePage()
  const stuck = new Promise(() => {})
  fake.answers['DOM.disable'] = () => stuck
  fake.answers['DOM.enable'] = () => {
    fake.page.on = true
    return fake.releases() ? stuck : undefined
  }
  await fake.inspector.querySelector('.save')
  expect(await fake.inspector.exclusive(async () => 'next')).toBe('next')
})

test('a debugger that went away, or a project that closed, is left alone', async () => {
  const fake = fakePage()
  await fake.inspector.exclusive(async (session) => {
    await session.querySelector('.save')
    fake.dbg.detach()
  })
  expect(fake.releases()).toBe(0)
  // Attached again by the next use, which lets go of its own.
  await fake.inspector.querySelector('.save')
  expect(fake.releases()).toBe(1)
  expect(fake.change()).toBe(0)

  await fake.inspector.exclusive(async (session) => {
    await session.querySelector('.save')
    fake.inspector.dispose()
  })
  expect(fake.releases()).toBe(1)
})
