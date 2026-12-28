import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { WebContents } from 'electron'
import { Inspector } from '../src/main/inspector'
import {
  addSources,
  locateNoted,
  NOTE_SOURCES,
  READ_SOURCES,
  type SourceTag,
  tagsAt,
} from '../src/main/noted-source'

const FILE = 'data-astro-source-file'
const LOC = 'data-astro-source-loc'

interface Fake {
  localName: string
  attributes: Record<string, string>
  textContent: string
  parentElement: Fake | null
  previousElementSibling: Fake | null
  nextElementSibling: Fake | null
  getAttribute(name: string): string | null
  removeAttribute(name: string): void
}
type Removal = { target: Fake; attributeName: string; oldValue: string | null }

/** A page as Gui's world sees it: elements, and an observer told of attributes that change. */
function page() {
  let heard: Removal[] = []
  let options: MutationObserverInit = {}
  let tell = (_records: Removal[]): void => undefined
  class Observer {
    constructor(callback: (records: Removal[]) => void) {
      tell = callback
    }
    observe(_target: unknown, given: MutationObserverInit) {
      options = given
    }
  }
  const world: Record<string, unknown> = {}
  const run = (code: string) =>
    new Function('globalThis', 'MutationObserver', 'document', code)(world, Observer, {})
  const el = (localName: string, attributes: Record<string, string>, children: Fake[] = []) => {
    const made: Fake = {
      localName,
      attributes,
      textContent: '',
      parentElement: null,
      previousElementSibling: null,
      nextElementSibling: null,
      getAttribute: (name) => made.attributes[name] ?? null,
      removeAttribute(name) {
        if (options.attributeFilter?.includes(name))
          heard.push({ target: made, attributeName: name, oldValue: made.getAttribute(name) })
        delete made.attributes[name]
      },
    }
    children.forEach((child, i) => {
      child.parentElement = made
      child.previousElementSibling = children[i - 1] ?? null
      child.nextElementSibling = children[i + 1] ?? null
    })
    return made
  }
  /** Astro's toolbar, as its audit app does it (`processAnnotations`) */
  const toolbar = (...elements: Fake[]) => {
    for (const each of elements)
      if (each.getAttribute(FILE) !== null)
        for (const name of [FILE, LOC]) each.removeAttribute(name)
    tell(heard)
    heard = []
  }
  const read = (element: Fake) => {
    const answer = run(`return (${READ_SOURCES})`).call(element)
    const lineage: (SourceTag | null)[] = []
    addSources(lineage, JSON.parse(JSON.stringify(answer)))
    return lineage
  }
  return { el, run, toolbar, read, options: () => options }
}

const at = (file: string, loc: string) => ({ [FILE]: file, [LOC]: loc })

describe('what the toolbar takes off the page is noted', () => {
  test('the element, those around it and beside it', () => {
    const { el, run, toolbar, read, options } = page()
    run(NOTE_SOURCES)
    const h1 = el('h1', at('/p/a.astro', '2:7'))
    const p = el('p', at('/p/a.astro', '3:6'))
    const card = el('article', at('/p/Card.astro', '1:10'))
    const main = el('main', at('/p/a.astro', '1:8'), [h1, p, card])
    p.textContent = 'Words'
    expect(options()).toMatchObject({ subtree: true, attributeOldValue: true })
    expect(options().attributeFilter).toEqual([FILE, LOC])
    toolbar(main, h1, p, card)
    expect(p.attributes).toEqual({})
    const seen = { tag: 'p', taken: true }
    const others = [
      ['2:7', 'h1'],
      ['1:8', 'main'],
    ]
    expect(read(p)).toEqual([
      { file: '/p/a.astro', loc: '3:6', seen: { ...seen, near: { others, text: 'Words' } } },
      { file: '/p/a.astro', loc: '1:8', seen: { ...seen, tag: 'main', near: null } },
    ] as SourceTag[])
  })

  test('an element that comes or changes later has its newest place', () => {
    const { el, run, toolbar, read } = page()
    run(NOTE_SOURCES)
    const p = el('p', at('/p/a.astro', '3:6'))
    toolbar(p)
    p.attributes = at('/p/a.astro', '9:6')
    expect(read(p)[0]).toMatchObject({ loc: '9:6', seen: { taken: false } })
    toolbar(p)
    expect(read(p)[0]).toMatchObject({ loc: '9:6', seen: { taken: true } })
  })

  test('without notes (Astro 4), the attributes on the page are read', () => {
    const { el, read } = page()
    expect(read(el('p', at('/p/a.astro', '3:6')))[0]).toMatchObject({ loc: '3:6' })
    expect(read(el('p', {}))).toEqual([])
  })

  test('a component of another framework names its file; what a page puts in it, the page’s', () => {
    const { el, read } = page()
    const island = (url: string, child: Fake) =>
      el('main', at('/p/a.astro', '1:8'), [
        el('astro-island', { 'component-url': url }, [child]),
      ]) && read(child)
    const files = (lineage: (SourceTag | null)[]) => lineage.map((tag) => tag?.file ?? null)
    const button = () => el('button', {})
    expect(files(island('/src/Vu.vue', button()))).toEqual([null, 'src/Vu.vue', '/p/a.astro'])
    expect(files(island('/@fs/r/ui/B.vue', button()))[1]).toBe('/r/ui/B.vue')
    expect(files(island('/@fs/C:/r/B.vue', button()))[1]).toBe('C:/r/B.vue')
    const words = el('b', {})
    const slot = el('astro-slot', {}, [words])
    island('/src/Vu.vue', slot)
    expect(files(read(words))).toEqual([null, null, null, '/p/a.astro'])
  })

  test('an answer that isn’t one adds nothing, whatever it holds', () => {
    const near = { others: [], text: '' }
    const good = { file: 'a.astro', loc: '1:2', tag: 'p', taken: true }
    for (const answer of [
      null,
      'x',
      { ...near },
      { ...near, lineage: 'p' },
      { others: [], text: 5, lineage: [good] },
      { ...near, lineage: [null, 4, { ...good, file: '' }, { ...good, file: 'x'.repeat(1000) }] },
      {
        ...near,
        lineage: [
          { ...good, tag: 'x'.repeat(100) },
          { ...good, tag: null },
        ],
      },
    ]) {
      const lineage: (SourceTag | null)[] = []
      addSources(lineage, answer)
      expect(lineage).toEqual([])
    }
    const lineage: (SourceTag | null)[] = []
    addSources(lineage, {
      text: '',
      others: Array(500).fill([{}, null]),
      lineage: Array(500).fill({ ...good, loc: '1'.repeat(20) }),
    })
    expect(lineage).toHaveLength(64)
    expect(lineage[0]?.loc).toBeNull()
    expect(lineage[0]?.seen?.near?.others).toHaveLength(60)
  })
})

// What Astro 4 to 7 really send for these, as `line:column`.
const PLACES: [source: string, loc: string, tag: string, found: string[]][] = [
  ['<p a="1">t</p>', '1:10', 'p', ['1:1']],
  ['  <p>{x}</p>', '1:6', 'p', ['1:3']],
  ['<p>\n  t</p>', '1:4', 'p', ['1:1']],
  ['<div><div a>t</div></div>', '1:7', 'div', ['1:1']],
  ['<div><div a>t</div></div>', '1:13', 'div', ['1:6']],
  ['<p><!-- c --></p>', '1:8', 'p', ['1:1']],
  ['<b><i a></i></b>', '1:5', 'i', ['1:4']],
  ['<b><i a></i></b>', '1:5', 'b', ['1:1']],
  ['<p><img a="b > c"></p>', '1:5', 'img', ['1:4']],
  ['<p set:html={x} />', '1:2', 'p', ['1:1']],
  ['<p\n  a={x > 1 ? "<p>" : `>`}\n>t</p>', '3:2', 'p', ['1:1']],
  ['é🌷 <p>t</p>', '1:8', 'p', ['1:5']],
  // One `loc` for two of a kind
  ['<div><div a/></div>', '1:7', 'div', ['1:6', '1:1']],
  // Not there (any more)
  ['<p a>t</p>', '1:7', 'p', []],
  ['<b a>t</b>', '1:6', 'p', []],
  ['<pre>t</pre>', '1:6', 'p', []],
  ['<p>t</p>', '2:4', 'p', []],
  ['<p>t</p>', '1:99', 'p', []],
  ['<p>t</p>', '0:4', 'p', []],
  ['<p>t</p>', '1', 'p', []],
  ['<p>t</p>', '1:4', '', []],
]
test.each(PLACES)('%j at %s: %s', (source, loc, tag, found) => {
  const places = tagsAt(source.split('\n'), loc, tag)
  expect(places.map(({ line, column }) => `${line}:${column}`)).toEqual(found)
})

test('a file made to be slow to read isn’t', () => {
  const others = Array(60).fill('250:7000') as string[]
  const long = '<p '.repeat(30_000)
  for (const [line, above] of [
    ['<p a="{'.repeat(1000), ''],
    [`<p ${'{"'.repeat(3000)}`, ''],
    [`${'<p '.repeat(2300)}"`, ''],
    ['<p "', long],
  ]) {
    const here = `${line.padEnd(6998).slice(0, 6998)}>`
    const lines = Array.from({ length: 300 }, (_, i) => (i === 249 || !above ? here : above))
    const started = process.cpuUsage()
    for (const loc of others) tagsAt(lines, loc, 'p')
    expect(process.cpuUsage(started).user / 1000).toBeLessThan(250)
  }
})

describe('against the file as it is now', () => {
  const PAGE = `<main>
  <h1>Garden shop</h1>
  <p>Same words</p>
  <p>Same words</p>
  <b>{title}</b>
</main>
`
  let base: string
  let root: string
  const place = (loc: string, tag: string, text: string, others: [string, string][] = []) => ({
    file: 'a.astro',
    loc,
    seen: { tag, taken: true, near: { others, text } },
  })
  const AROUND: [string, string][] = [
    ['2:7', 'h1'],
    ['1:7', 'main'],
  ]
  beforeAll(() => {
    base = mkdtempSync(join(realpathSync(tmpdir()), 'gui-noted-'))
    root = join(base, 'p')
    mkdirSync(root)
    writeFileSync(join(root, 'a.astro'), PAGE)
    writeFileSync(join(root, 'moved.astro'), PAGE.replace('  <h1', '\n  <h1'))
    writeFileSync(join(base, 'out.astro'), PAGE)
    symlinkSync(join(base, 'out.astro'), join(root, 'link.astro'))
  })
  afterAll(() => rmSync(base, { recursive: true, force: true }))

  test('exact when all of it is there', async () => {
    const found = { file: 'a.astro', agentEdits: true, approximate: false } as const
    const twin = place('4:6', 'p', 'Same words', [['3:6', 'p'], ...AROUND])
    expect(await locateNoted(twin, 'a.astro', root)).toEqual({ ...found, line: 4, column: 3 })
    const title = place('5:6', 'b', 'Anything', AROUND)
    expect(await locateNoted(title, 'a.astro', root)).toEqual({ ...found, line: 5, column: 3 })
  })

  test('approximate when anything near it moved, or its words changed', async () => {
    const twin = place('4:6', 'p', 'Same words', [['3:6', 'p'], ...AROUND])
    // Its place has the other of the two now.
    expect(await locateNoted(twin, 'moved.astro', root)).toMatchObject({ approximate: true })
    const other = place('4:6', 'p', 'Other words', AROUND)
    expect(await locateNoted(other, 'a.astro', root)).toMatchObject({ line: 4, approximate: true })
    const gone = place('90:6', 'p', 'Same words')
    expect(await locateNoted(gone, 'a.astro', root)).toMatchObject({ line: 7, approximate: true })
  })

  test('approximate when Astro can mean two', async () => {
    writeFileSync(join(root, 'two.astro'), '<div><div a/></div>')
    const two = { ...place('1:7', 'div', ''), file: 'two.astro' }
    expect(await locateNoted(two, 'two.astro', root)).toMatchObject({ line: 1, approximate: true })
  })

  test('approximate for an element around the picked one, and a component’s file', async () => {
    const around = { ...place('1:7', 'main', ''), seen: { tag: 'main', taken: true, near: null } }
    expect(await locateNoted(around, 'a.astro', root)).toMatchObject({ line: 1, approximate: true })
    const component = { file: 'a.astro', loc: null, seen: { tag: '', taken: true, near: null } }
    expect(await locateNoted(component, 'a.astro', root)).toEqual({
      file: 'a.astro',
      agentEdits: true,
      line: 1,
      approximate: true,
    })
  })

  test('attributes still on the page leave a text edit to Gui, as before', async () => {
    const on = place('2:7', 'h1', 'Garden shop')
    on.seen.taken = false
    expect(await locateNoted(on, 'a.astro', root)).not.toHaveProperty('agentEdits')
  })

  test('nothing is read outside the project', async () => {
    for (const file of ['link.astro', '../out.astro', '.', 'none.astro'])
      expect(await locateNoted(place('2:7', 'h1', ''), file, root)).toBeNull()
  })
})

describe('the script in the page', () => {
  function inspector() {
    const sent: string[] = []
    const dbg = Object.assign(new EventEmitter(), {
      attached: false,
      isAttached: () => dbg.attached,
      attach: () => {
        dbg.attached = true
      },
      detach: () => {
        dbg.attached = false
        dbg.emit('detach')
      },
      sendCommand: (method: string, params: { identifier?: string } = {}) => {
        if (!dbg.attached) throw new Error('no page')
        sent.push([method, params.identifier].filter(Boolean).join(' '))
        return Promise.resolve({ identifier: `${sent.length}` })
      },
    })
    const wc = Object.assign(new EventEmitter(), {
      debugger: dbg,
      isDestroyed: (): boolean => false,
    })
    return { sent, dbg, wc, inspector: new Inspector(wc as unknown as WebContents, () => 1) }
  }
  const ON = ['Page.enable', 'Page.addScriptToEvaluateOnNewDocument']

  test('goes in once and out again', async () => {
    const { sent, inspector: it } = inspector()
    it.takeNotes(null)
    expect(sent).toEqual([])
    it.takeNotes(NOTE_SOURCES)
    it.takeNotes(NOTE_SOURCES)
    expect(sent).toEqual(ON)
    it.takeNotes(null)
    await sleep(0)
    expect(sent.splice(0)).toEqual([
      ...ON,
      'Page.removeScriptToEvaluateOnNewDocument 2',
      'Page.disable',
    ])
  })

  test('gives way to another one, and the page’s events stay on', async () => {
    const { sent, inspector: it } = inspector()
    it.takeNotes(NOTE_SOURCES)
    it.takeNotes('other')
    await sleep(0)
    expect(sent).toEqual([...ON, ...ON, 'Page.removeScriptToEvaluateOnNewDocument 2'])
  })

  test('comes back when the session closed, unless it’s off or the page is gone', async () => {
    const { sent, dbg, wc, inspector: it } = inspector()
    const closed = async () => {
      sent.length = 0
      dbg.detach()
      await sleep(5)
      return sent
    }
    it.takeNotes(NOTE_SOURCES)
    expect(await closed()).toEqual(ON)
    expect(await closed()).toEqual(ON)
    it.takeNotes(null)
    expect(await closed()).toEqual([])
    it.takeNotes(NOTE_SOURCES)
    wc.isDestroyed = () => true
    expect(await closed()).toEqual([])
    wc.isDestroyed = () => false
    it.takeNotes(NOTE_SOURCES)
    sent.length = 0
    it.dispose()
    await sleep(5)
    expect(sent).toEqual([])
    expect(dbg.attached).toBe(false)
  })

  test('off and on at once leaves it in; a page that’s gone is no error', async () => {
    const { sent, dbg, inspector: it } = inspector()
    it.takeNotes(NOTE_SOURCES)
    it.takeNotes(null)
    it.takeNotes(NOTE_SOURCES)
    await sleep(0)
    expect(sent).toEqual([...ON, ...ON, 'Page.removeScriptToEvaluateOnNewDocument 2'])
    dbg.attached = false
    dbg.attach = () => {
      throw new Error('gone')
    }
    it.takeNotes(null)
    it.takeNotes(NOTE_SOURCES)
    await sleep(0)
  })
})
