import { expect, test } from 'bun:test'
import type { Inspector } from '../src/main/inspector'
import { PreviewInteractions } from '../src/main/preview-interactions'

// preview_guides names every element on the page with a CSS selector, in one go inside the page.
// In a long table each row used to look through all the others: 5,000 rows froze the page 1.6 s.

let childLists = 0

/** As much of an element as the page script reads. */
class StandInElement {
  nodeType = 1
  parentElement: StandInElement | null = null
  classList: string[] = []
  textContent = ''
  private readonly kids: StandInElement[]
  constructor(
    readonly localName: string,
    readonly id = '',
    ...kids: StandInElement[]
  ) {
    this.kids = kids
    for (const kid of kids) kid.parentElement = this
  }
  get children() {
    childLists++
    return this.kids
  }
  getAttribute() {
    return null
  }
  getBoundingClientRect() {
    return { left: 0, top: 0, width: 10, height: 10 }
  }
  all(): StandInElement[] {
    return this.kids.flatMap((kid) => [kid, ...kid.all()])
  }
  querySelectorAll(selector: string) {
    return this.all().filter((el) => selector === '*' || selector === `#${el.id}`)
  }
}

/** The selectors preview_guides gives `body`'s elements, from its own script. */
async function selectors(body: StandInElement) {
  childLists = 0
  const document = { body, querySelectorAll: (s: string) => body.querySelectorAll(s) }
  const command = async (method: string, params?: { expression: string }) => {
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'top' } } }
    if (method === 'Page.createIsolatedWorld') return { executionContextId: 1 }
    if (method !== 'Runtime.evaluate' || !params) return {}
    const page = {
      document,
      getComputedStyle: () => ({ visibility: 'visible', opacity: '1' }),
      CSS: { escape: (s: string) => s },
      innerWidth: 1280,
      scrollX: 0,
      scrollY: 0,
    }
    const run = new Function(...Object.keys(page), `return ${params.expression}`)
    return { result: { value: run(...Object.values(page)) } }
  }
  const inspector = { exclusive: (run: () => unknown) => run(), command }
  const interactions = new PreviewInteractions(
    inspector as unknown as Inspector,
    () => 1,
    () => {},
  )
  return (await interactions.boxes()).boxes.map((box) => box.selector)
}

const el = (tag: string, ...kids: StandInElement[]) => new StandInElement(tag, '', ...kids)

test('an element’s selector counts only children of its own tag, from the nearest unique id', async () => {
  const twice = () => new StandInElement('p', 'twice')
  const body = el(
    'body',
    new StandInElement('main', 'app', el('h1'), el('p'), el('a'), el('p', el('b'))),
    el('div', twice(), twice()),
  )
  expect(await selectors(body)).toEqual([
    '#app',
    '#app > h1',
    '#app > p:nth-of-type(1)',
    '#app > a',
    '#app > p:nth-of-type(2)',
    '#app > p:nth-of-type(2) > b',
    'body > div',
    'body > div > p:nth-of-type(1)',
    'body > div > p:nth-of-type(2)',
  ])
})

test('a long list’s children are looked through once, not once for each', async () => {
  const rows = Array.from({ length: 1000 }, () => el('li', el('a')))
  const found = await selectors(el('body', el('ul', ...rows)))
  expect(found).toHaveLength(2001)
  expect(found.at(-1)).toBe('body > ul > li:nth-of-type(1000) > a')
  // body's, ul's and each row's own.
  expect(childLists).toBeLessThanOrEqual(1002)
})
