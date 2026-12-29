import { afterEach, describe, expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import type { WebContents } from 'electron'
import {
  type CdpDomNode,
  FIELD_MASK_CSS,
  hasClosedShadowField,
  WebsiteFieldMask,
} from '../src/main/website-mask'

describe('FIELD_MASK_CSS', () => {
  test('covers text inputs, textareas, selects, contenteditable, textboxes, placeholders and autofill', () => {
    expect(FIELD_MASK_CSS).toContain('input:not([type="button" i])')
    for (const type of [
      'button',
      'submit',
      'reset',
      'image',
      'hidden',
      'checkbox',
      'radio',
      'range',
      'color',
    ])
      expect(FIELD_MASK_CSS).toContain(`:not([type="${type}" i])`)
    expect(FIELD_MASK_CSS).toContain('textarea')
    expect(FIELD_MASK_CSS).toContain('select')
    expect(FIELD_MASK_CSS).toContain('[contenteditable]:not([contenteditable="false" i])')
    expect(FIELD_MASK_CSS).toContain('[role="textbox"]')
    expect(FIELD_MASK_CSS).toContain('::placeholder')
    expect(FIELD_MASK_CSS).toContain('::file-selector-button')
    expect(FIELD_MASK_CSS).toContain(':-webkit-autofill')
    expect(FIELD_MASK_CSS).toContain('color: transparent !important')
    expect(FIELD_MASK_CSS).toContain('-webkit-text-fill-color: transparent !important')
    expect(FIELD_MASK_CSS).toContain('caret-color: transparent !important')
  })
})

describe('hasClosedShadowField', () => {
  test('flags text fields inside closed shadow roots, including nested iframes', () => {
    const cases: CdpDomNode[] = [
      {
        nodeName: 'DIV',
        shadowRoots: [
          {
            nodeName: '#document-fragment',
            shadowRootType: 'closed',
            children: [{ nodeName: 'INPUT' }],
          },
        ],
      },
      {
        nodeName: 'DIV',
        shadowRoots: [
          {
            nodeName: '#document-fragment',
            shadowRootType: 'closed',
            children: [{ nodeName: 'INPUT', attributes: ['type', 'password'] }],
          },
        ],
      },
      {
        nodeName: 'DIV',
        shadowRoots: [
          {
            nodeName: '#document-fragment',
            shadowRootType: 'closed',
            children: [{ nodeName: 'TEXTAREA' }],
          },
        ],
      },
      {
        nodeName: 'DIV',
        shadowRoots: [
          {
            nodeName: '#document-fragment',
            shadowRootType: 'closed',
            children: [{ nodeName: 'SELECT' }],
          },
        ],
      },
      {
        nodeName: 'DIV',
        shadowRoots: [
          {
            nodeName: '#document-fragment',
            shadowRootType: 'closed',
            children: [{ nodeName: 'DIV', attributes: ['contenteditable', 'true'] }],
          },
        ],
      },
      {
        nodeName: 'IFRAME',
        contentDocument: {
          nodeName: '#document',
          children: [
            {
              nodeName: 'X-FIELD',
              shadowRoots: [
                {
                  nodeName: '#document-fragment',
                  shadowRootType: 'closed',
                  children: [{ nodeName: 'SPAN', attributes: ['role', 'textbox'] }],
                },
              ],
            },
          ],
        },
      },
      // Truncated / uninspected closed shadow root fails closed.
      {
        nodeName: 'X-UNKNOWN',
        shadowRoots: [
          { nodeName: '#document-fragment', shadowRootType: 'closed', childNodeCount: 2 },
        ],
      },
    ]
    for (const root of cases) expect(hasClosedShadowField(root)).toBe(true)
  })

  test('allows open shadow roots and closed shadow roots without text fields', () => {
    const openShadow: CdpDomNode = {
      nodeName: 'DIV',
      shadowRoots: [
        {
          nodeName: '#document-fragment',
          shadowRootType: 'open',
          children: [{ nodeName: 'INPUT' }],
        },
      ],
    }
    const closedNonField: CdpDomNode = {
      nodeName: 'DIV',
      shadowRoots: [
        {
          nodeName: '#document-fragment',
          shadowRootType: 'closed',
          children: [
            { nodeName: 'SPAN', children: [{ nodeName: '#text' }] },
            { nodeName: 'INPUT', attributes: ['type', 'checkbox'] },
            { nodeName: 'INPUT', attributes: ['type', 'button'] },
            { nodeName: 'DIV', attributes: ['contenteditable', 'false'] },
          ],
        },
      ],
    }
    expect(hasClosedShadowField(openShadow)).toBe(false)
    expect(hasClosedShadowField(closedNonField)).toBe(false)
    expect(hasClosedShadowField(null)).toBe(false)
  })
})

function mockWebContents(
  options: {
    frames?: { id: string; childFrames?: { id: string }[] }
    liveSubtreeCount?: number
    evaluateResult?: (frameId: string) => { ok: boolean; reason?: string }
    domRoot?: CdpDomNode
    insertFails?: boolean
  } = {},
) {
  const emitter = new EventEmitter()
  let attached = true
  let nextCss = 0
  let nextWorld = 0
  const inserted: string[] = []
  const removed: string[] = []
  const frameByContext = new Map<number, string>()
  const frameTree = options.frames
    ? {
        frame: { id: options.frames.id },
        childFrames: (options.frames.childFrames ?? []).map((child) => ({
          frame: { id: child.id },
        })),
      }
    : { frame: { id: 'main' }, childFrames: [] }
  const count = options.liveSubtreeCount ?? 1 + (frameTree.childFrames?.length ?? 0)
  const wc = Object.assign(emitter, {
    isDestroyed: () => false,
    mainFrame: {
      framesInSubtree: Array.from({ length: count }, () => ({ detached: false })),
    },
    insertCSS: async () => {
      if (options.insertFails) throw new Error('failed')
      const key = `css-${++nextCss}`
      inserted.push(key)
      return key
    },
    removeInsertedCSS: async (key: string) => {
      removed.push(key)
    },
    debugger: {
      isAttached: () => attached,
      attach: () => {
        attached = true
      },
      detach: () => {
        attached = false
      },
      sendCommand: async (method: string, params?: Record<string, unknown>) => {
        if (method === 'Page.getFrameTree') return { frameTree }
        if (method === 'Page.createIsolatedWorld') {
          const id = ++nextWorld
          frameByContext.set(id, String(params?.frameId))
          return { executionContextId: id }
        }
        if (method === 'Runtime.evaluate') {
          const frameId = frameByContext.get(Number(params?.contextId)) ?? 'main'
          const value = options.evaluateResult?.(frameId) ?? { ok: true }
          return { result: { value } }
        }
        if (method === 'DOM.getDocument') {
          return { root: options.domRoot ?? { nodeName: '#document', children: [] } }
        }
        return {}
      },
    },
  })
  return { wc: wc as unknown as WebContents, emitter, inserted, removed }
}

const active: WebsiteFieldMask[] = []
afterEach(() => {
  for (const mask of active.splice(0)) mask.dispose()
})

describe('WebsiteFieldMask', () => {
  test('becomes safe once main CSS and every frame are masked, then cleans up', async () => {
    const mock = mockWebContents({
      frames: { id: 'main', childFrames: [{ id: 'child-1' }] },
    })
    const events: boolean[] = []
    const mask = new WebsiteFieldMask(mock.wc, (safe) => events.push(safe))
    active.push(mask)
    await mask.ready()
    expect(mask.safe).toBe(true)
    expect(events).toEqual([true])
    expect(mock.inserted).toEqual(['css-1'])
    mask.dispose()
    expect(mask.safe).toBe(false)
    expect(mock.removed).toEqual(['css-1'])
  })

  test('fails closed when a live subframe is unreachable from Page.getFrameTree', async () => {
    const mock = mockWebContents({
      frames: { id: 'main' },
      liveSubtreeCount: 2,
    })
    const mask = new WebsiteFieldMask(mock.wc)
    active.push(mask)
    await mask.ready()
    expect(mask.safe).toBe(false)
  })

  test('fails closed when a frame reports designMode or tampered style', async () => {
    const mock = mockWebContents({
      frames: { id: 'main', childFrames: [{ id: 'child-1' }] },
      evaluateResult: (frameId) =>
        frameId === 'child-1' ? { ok: false, reason: 'design-mode' } : { ok: true },
    })
    const mask = new WebsiteFieldMask(mock.wc)
    active.push(mask)
    await mask.ready()
    expect(mask.safe).toBe(false)
  })

  test('fails closed when a closed shadow root contains a form field', async () => {
    const mock = mockWebContents({
      domRoot: {
        nodeName: '#document',
        children: [
          {
            nodeName: 'SECRET-INPUT',
            shadowRoots: [
              {
                nodeName: '#document-fragment',
                shadowRootType: 'closed',
                children: [{ nodeName: 'INPUT' }],
              },
            ],
          },
        ],
      },
    })
    const mask = new WebsiteFieldMask(mock.wc)
    active.push(mask)
    await mask.ready()
    expect(mask.safe).toBe(false)
  })

  test('drops safe synchronously on navigation and re-inserts main CSS once ready', async () => {
    const mock = mockWebContents()
    const events: boolean[] = []
    const mask = new WebsiteFieldMask(mock.wc, (safe) => events.push(safe))
    active.push(mask)
    await mask.ready()
    expect(mask.safe).toBe(true)

    mock.emitter.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
    expect(mask.safe).toBe(false)

    mock.emitter.emit('dom-ready')
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(mask.safe).toBe(true)
    expect(mock.inserted).toEqual(['css-1', 'css-2'])
    expect(events).toEqual([true, false, true])
  })

  test('an in-flight check cannot mark safe after a subframe starts navigating', async () => {
    const mock = mockWebContents({
      frames: { id: 'main', childFrames: [{ id: 'child-1' }] },
    })
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const original = mock.wc.debugger.sendCommand.bind(mock.wc.debugger)
    mock.wc.debugger.sendCommand = (async (method: string, params?: Record<string, unknown>) => {
      if (method === 'DOM.getDocument') await held
      return original(method, params)
    }) as typeof mock.wc.debugger.sendCommand

    const mask = new WebsiteFieldMask(mock.wc)
    active.push(mask)
    await new Promise((resolve) => setTimeout(resolve, 10))
    mock.emitter.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false })
    release()
    await mask.ready()
    expect(mask.safe).toBe(false)
  })
})
