import { afterEach, beforeEach, expect, jest, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import type { WebContents } from 'electron'
import { Inspector } from '../src/main/inspector'

/** A page that answers the protocol, and what it was asked about styles. */
function fakePage() {
  const asked: string[] = []
  const dbg = Object.assign(new EventEmitter(), {
    attached: true,
    isAttached: () => dbg.attached,
    attach: () => {},
    detach: () => {
      dbg.attached = false
    },
    sendCommand: async (method: string) => {
      if (method.startsWith('CSS.')) asked.push(method.slice(4))
      if (method === 'DOM.pushNodesByBackendIdsToFrontend') return { nodeIds: [1] }
      if (method === 'CSS.getComputedStyleForNode') {
        return { computedStyle: [{ name: 'color', value: 'rgb(1, 2, 3)' }] }
      }
      return {}
    },
  })
  const wc = Object.assign(new EventEmitter(), { debugger: dbg, isDestroyed: () => false })
  const inspector = new Inspector(wc as unknown as WebContents, () => 1)
  const leave = (details = {}) =>
    wc.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false, ...details })
  const switches = () => asked.filter((name) => name === 'enable' || name === 'disable')
  return { inspector, dbg, wc, asked, leave, switches }
}

beforeEach(() => void jest.useFakeTimers())
afterEach(() => void jest.useRealTimers())

test('reading styles leaves style inspection on for the next read, then off', async () => {
  const { inspector, switches } = fakePage()
  await inspector.stateStyles(7, 'hover')
  jest.advanceTimersByTime(2000)
  expect(switches()).not.toContain('disable')

  await inspector.designDetails(7, {}, false)
  jest.advanceTimersByTime(2000)
  expect(switches()).not.toContain('disable')

  jest.advanceTimersByTime(1000)
  expect(switches().at(-1)).toBe('disable')
  expect(switches().filter((name) => name === 'disable')).toHaveLength(1)

  await inspector.stateStyles(7, 'hover')
  expect(switches().at(-1)).toBe('enable')
})

test('a new page starts with style inspection off', async () => {
  const { inspector, leave, switches } = fakePage()
  await inspector.stateStyles(7, 'hover')
  leave({ isMainFrame: false })
  leave({ isSameDocument: true })
  expect(switches()).not.toContain('disable')
  leave()
  expect(switches().at(-1)).toBe('disable')

  // Off already: the wait it cut short, and the next page, have nothing to turn off.
  jest.advanceTimersByTime(10_000)
  leave()
  expect(switches().filter((name) => name === 'disable')).toHaveLength(1)
})

test('a page that starts in the middle of a read does not cut it off', async () => {
  const { inspector, dbg, asked, leave } = fakePage()
  const send = dbg.sendCommand
  dbg.sendCommand = async (method) => {
    if (method === 'CSS.forcePseudoState') leave()
    return send(method)
  }
  expect(await inspector.stateStyles(7, 'hover')).toEqual({ color: 'rgb(1, 2, 3)' })
  expect(asked).not.toContain('disable')
  // The forced state is let go of before inspection goes off.
  jest.advanceTimersByTime(3000)
  expect(asked.slice(-2)).toEqual(['forcePseudoState', 'disable'])
})

test('nothing is asked once the project closed', async () => {
  const { inspector, wc, switches } = fakePage()
  await inspector.stateStyles(7, 'hover')
  inspector.dispose()
  jest.advanceTimersByTime(10_000)
  expect(switches()).not.toContain('disable')
  expect(wc.listenerCount('did-start-navigation')).toBe(0)
})
