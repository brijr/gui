import { describe, expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import type { Website } from '../src/main/website'
import { WebsiteCover } from '../src/main/website-cover'

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function until(condition: () => boolean) {
  for (let i = 0; i < 200 && !condition(); i++) await sleep(1)
  expect(condition()).toBe(true)
}

/** An opened website whose pages come, take a style and draw when the test says so. */
class Page extends EventEmitter {
  /** Rules on the page in view, by key */
  rules: string[] = []
  /** Rules put on any page */
  inserted = 0
  /** Another page is on its way */
  waiting = false
  gone = false
  /** Answers each wait for the page to draw */
  draws: ((drew: boolean) => void)[] = []

  isDestroyed = () => this.gone
  isWaitingForResponse = () => this.waiting
  insertCSS = async () => {
    const key = `rule-${++this.inserted}`
    this.rules.push(key)
    return key
  }
  removeInsertedCSS = async (key: string) => {
    this.rules = this.rules.filter((rule) => rule !== key)
  }
  website = {
    view: { webContents: this },
    inspector: {
      command: async (method: string, params: { awaitPromise?: boolean } = {}) => {
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } }
        if (method === 'Page.createIsolatedWorld') return { executionContextId: 1 }
        if (!params.awaitPromise) return {}
        return { result: { value: await new Promise((resolve) => this.draws.push(resolve)) } }
      },
    },
  } as unknown as Website

  leave() {
    this.waiting = true
    this.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
  }
  arrive() {
    this.waiting = false
    this.rules = []
    this.emit('did-navigate')
  }
  async draw() {
    await until(() => this.draws.length > 0)
    for (const drew of this.draws.splice(0)) drew(true)
    await sleep(0)
  }
}

describe('WebsiteCover', () => {
  test('a page counts as covered once it has drawn with the rule on', async () => {
    const page = new Page()
    const cover = new WebsiteCover(page.website)
    await until(() => page.draws.length > 0)
    expect(page.rules).toHaveLength(1)
    expect(cover.now()).toBeNull()
    await page.draw()
    expect(cover.now()).not.toBeNull()
    expect(cover.now()).toBe(cover.now())
  })

  test('from the start of a page change to the next page drawn, nothing counts', async () => {
    const page = new Page()
    const cover = new WebsiteCover(page.website)
    await page.draw()
    const first = cover.now()

    page.leave()
    // Asked again and again meanwhile, the old page never takes the rule for the new one.
    for (let i = 0; i < 5; i++) {
      expect(cover.now()).toBeNull()
      await sleep(0)
    }
    expect(page.inserted).toBe(1)

    page.arrive()
    expect(cover.now()).toBeNull()
    await page.draw()
    expect(page.rules).toHaveLength(1)
    expect(cover.now()).not.toBeNull()
    expect(cover.now()).not.toBe(first)
  })

  test('a wait begun on one page says nothing about the next', async () => {
    const page = new Page()
    const cover = new WebsiteCover(page.website)
    await until(() => page.draws.length === 1)
    const [late] = page.draws.splice(0)
    page.leave()
    page.arrive()
    late?.(true)
    await until(() => page.draws.length === 1)
    expect(cover.now()).toBeNull()
    await page.draw()
    expect(cover.now()).not.toBeNull()
  })

  test('a page change that comes to nothing covers the page that stayed again', async () => {
    const page = new Page()
    const cover = new WebsiteCover(page.website)
    await page.draw()
    page.leave()
    expect(cover.now()).toBeNull()
    page.waiting = false
    expect(cover.now()).toBeNull()
    await page.draw()
    expect(cover.now()).not.toBeNull()
  })

  test('changes inside the page and in its frames leave it covered', async () => {
    const page = new Page()
    const cover = new WebsiteCover(page.website)
    await page.draw()
    const covered = cover.now()
    page.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true })
    page.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false })
    expect(cover.now()).toBe(covered)
  })

  test('a page replaced from within is covered as another', async () => {
    const page = new Page()
    const cover = new WebsiteCover(page.website)
    await page.draw()
    page.rules = []
    page.emit('dom-ready')
    expect(cover.now()).toBeNull()
    await page.draw()
    expect(page.rules).toHaveLength(1)
    expect(cover.now()).not.toBeNull()
  })

  test('ending takes every rule off again, one still going on too', async () => {
    const page = new Page()
    const cover = new WebsiteCover(page.website)
    cover.dispose()
    await until(() => page.inserted === 1)
    await until(() => page.rules.length === 0)
    expect(page.eventNames()).toEqual([])
    expect(cover.now()).toBeNull()

    // A page change that came to nothing left two on it.
    const again = new WebsiteCover(page.website)
    await page.draw()
    page.leave()
    page.waiting = false
    again.now()
    await page.draw()
    expect(page.rules).toHaveLength(2)
    again.dispose()
    expect(again.now()).toBeNull()
    await until(() => page.rules.length === 0)

    // The website closed first: its view has no page any more.
    const last = new WebsiteCover(page.website)
    page.gone = true
    Object.assign(page.website, { view: { webContents: undefined } })
    expect(() => last.dispose()).not.toThrow()
  })
})
