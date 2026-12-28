import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { locateWritten, parseWritten, WRITTEN, type Written } from '../src/main/framework-source'
import { openingTagEnd, stillThere } from '../src/main/source-place'

type Fake = Record<string, unknown> & { children: Fake[]; parentElement: Fake | null }

/** A fake element with its children linked up as the DOM has them. */
function el(localName: string, props: object = {}, children: Fake[] = []): Fake {
  const made: Fake = { localName, ...props, children, parentElement: null }
  made.contains = (other: Fake) => {
    for (let node: Fake | null = other; node; node = node.parentElement)
      if (node === made) return true
    return false
  }
  children.forEach((child, i) => {
    child.parentElement = made
    child.previousElementSibling = children[i - 1] ?? null
    child.nextElementSibling = children[i + 1] ?? null
  })
  return made
}

/** Runs WRITTEN on the element as the page would, and checks its answer as main does. */
const ask = (element: Fake) => parseWritten(new Function(`return ${WRITTEN}`)().call(element))

const svelte = (file: string, line: number, column: number, parent: object | null = null) => ({
  __svelte_meta: { parent, loc: { file, line, column } },
})

const APP = `<script>
import Card from './Card.svelte'
</script>

<main>
  <h1 class="big {on ? "a > b" : ''}">Garden shop</h1>
  <p class="twin">Same words</p>
  <p class="twin">Same words</p>
  <button
    onclick={() => { if (n > 1) n-- }}
  >{n}</button>
  <svelte:element this={tag}>Dynamic</svelte:element>
  <img alt="a > b" />Caption
</main>
`

let base = ''
let root = ''
beforeAll(() => {
  base = mkdtempSync(join(realpathSync(tmpdir()), 'gui-written-'))
  root = join(base, 'app')
  mkdirSync(join(root, 'src'), { recursive: true })
  mkdirSync(join(root, 'node_modules/lib'), { recursive: true })
  writeFileSync(join(root, 'src/App.svelte'), APP)
  writeFileSync(join(root, 'node_modules/lib/Lib.svelte'), APP)
  writeFileSync(join(base, 'Outside.svelte'), APP)
  symlinkSync(join(base, 'Outside.svelte'), join(root, 'src/Link.svelte'))
  writeFileSync(join(root, 'src/Huge.svelte'), APP + ' '.repeat(2_000_001))
})
afterAll(() => rmSync(base, { recursive: true, force: true }))

/** Svelte's page for APP: main, and what's in it, each with its place `by` lines off. */
function page(by = 0) {
  const at = (line: number) => svelte('src/App.svelte', line + by, 2)
  const h1 = el('h1', at(6))
  const [one, two] = [el('p', at(7)), el('p', at(8))]
  const button = el('button', at(9))
  const dynamic = el('h3', at(12))
  const img = el('img', at(13))
  const html = el('i')
  const main = el('main', svelte('src/App.svelte', 5 + by, 0), [
    h1,
    one,
    two,
    button,
    dynamic,
    img,
    html,
  ])
  el('body', {}, [main])
  return { main, h1, one, two, button, dynamic, img, html }
}

const locate = async (element: Fake, text = '') => {
  const written = ask(element)
  return written && (await locateWritten(written, root, text))
}
const exact = (line: number, column = 3) => ({
  file: 'src/App.svelte',
  line,
  column,
  approximate: false,
})

describe('what Svelte drew', () => {
  test('is found where it was written, whatever its tag looks like', async () => {
    const { main, h1, one, two, button, dynamic, img } = page()
    expect(await locate(main, 'all of it')).toEqual(exact(5, 1) as never)
    expect(await locate(h1, 'Garden shop')).toEqual(exact(6) as never)
    expect(await locate(one, 'Same words')).toEqual(exact(7) as never)
    expect(await locate(two, 'Same  words')).toEqual(exact(8) as never)
    expect(await locate(button, '3')).toEqual(exact(9) as never)
    expect(await locate(dynamic, 'Dynamic')).toEqual(exact(12) as never)
    expect(await locate(img)).toEqual(exact(13) as never)
  })

  test('is only near there where Svelte gave its places to the wrong elements', async () => {
    // Drawn by a server, {@html} before the twins: it has the first's place, that the second's.
    const at = (line: number) => svelte('src/App.svelte', line, 2)
    const drawn = (last: object, comment = 8) => {
      const [html, one, two] = [el('p', at(7)), el('p', at(8)), el('p', last)]
      const h1 = el('h1', at(6))
      el('main', svelte('src/App.svelte', 5, 0), [h1, html, one, two])
      html.previousSibling = { nodeType: comment, previousSibling: h1 }
      one.previousSibling = html
      return { h1, html, one }
    }
    const { h1, html, one } = drawn({})
    expect((await locate(html, 'Same words'))?.approximate).toBe(true)
    expect((await locate(one, 'Same words'))?.approximate).toBe(true)
    // What comes before that is in its place, and so is all with nothing in between.
    expect(await locate(h1, 'Garden shop')).toEqual(exact(6) as never)
    expect(await locate(drawn({}, 3).one, 'Same words')).toEqual(exact(8) as never)
    expect(await locate(drawn(at(8)).one, 'Same words')).toEqual(exact(8) as never)
    // SvelteKit's own script after it says nothing.
    const kit = { localName: 'script', text: '{ __sveltekit_1x = {} }' }
    expect(await locate(drawn(kit).one, 'Same words')).toEqual(exact(8) as never)
    // What's inside an element that has another's place is off as well.
    const inner = el('p', at(8))
    const around = el('main', svelte('src/App.svelte', 5, 0), [inner])
    around.previousSibling = { nodeType: 8 }
    el('body', {}, [around, el('main')])
    expect((await locate(inner, 'Same words'))?.approximate).toBe(true)
  })

  test('Svelte 4 counts lines from 0', async () => {
    const h1 = el('h1', {
      __svelte_meta: { loc: { file: 'src/App.svelte', line: 5, column: 2, char: 70 } },
    })
    expect(await locate(h1, 'Garden shop')).toEqual(exact(6) as never)
  })

  test('is only near there once an edit moved the lines and the page kept the old places', async () => {
    // One line came in above: the second of the twins' old place is the first's now.
    const { h1, one, two, img } = page(-1)
    for (const each of [h1, one, two, img]) {
      expect((await locate(each, 'Same words'))?.approximate).toBe(true)
    }
    const line = (await locate(two, 'Same words')) as { line: number; column?: number }
    expect(line).toMatchObject({ file: 'src/App.svelte', line: 7 })
    expect(line.column).toBeUndefined()
  })

  test('is only near there while it shows other words than the file has', async () => {
    const { one } = page()
    expect((await locate(one, 'Other words'))?.approximate).toBe(true)
  })

  test('an element no template wrote is near the one around it', async () => {
    expect(await locate(page().html, 'Raw')).toEqual({
      file: 'src/App.svelte',
      line: 5,
      approximate: true,
    })
  })

  test('a package’s element is near where the app uses the package', async () => {
    const use = { type: 'component', file: 'src/App.svelte', line: 9, column: 2, parent: null }
    const inside = {
      type: 'component',
      file: 'node_modules/lib/Lib.svelte',
      line: 1,
      column: 0,
      parent: use,
    }
    const button = el('button', svelte('node_modules/lib/Lib.svelte', 6, 2, inside))
    el('main', svelte('src/App.svelte', 5, 0), [button])
    expect(await locate(button)).toMatchObject({
      file: 'src/App.svelte',
      line: 9,
      approximate: true,
    })
  })

  test('names the files of the components around it, not SvelteKit’s own', () => {
    const kit = {
      type: 'component',
      file: '.svelte-kit/generated/root.svelte',
      line: 1,
      column: 0,
      parent: null,
    }
    const page = {
      type: 'component',
      file: 'src/routes/+page.svelte',
      line: 3,
      column: 0,
      parent: kit,
    }
    expect(ask(el('h2', svelte('src/lib/Card.svelte', 5, 2, page)))?.files).toEqual([
      'src/lib/Card.svelte',
      'src/routes/+page.svelte',
    ])
  })
})

describe('what Preact drew', () => {
  const at = (lineNumber: number, fileName = `${root}/src/App.svelte`) => ({
    fileName,
    lineNumber,
    columnNumber: 3,
  })
  /** main > (Card > h1), p, p : as Preact keeps it, below the container */
  function drawn() {
    const [h1, one, two] = [el('h1'), el('p'), el('p')]
    const main = el('main', {}, [h1, one, two])
    const node = (
      type: unknown,
      dom: Fake | null,
      source: object | null,
      kids: unknown[] = [],
    ) => ({
      type,
      __e: dom,
      __k: kids,
      ...(source ? { __source: source } : {}),
    })
    const card = node(() => null, h1, at(5), [node('h1', h1, at(6), [node(null, null, null)])])
    // An array of children is a fragment, and what drew nothing leaves a gap.
    const twins = node(() => null, one, null, [node('p', one, at(7)), null, node('p', two, at(8))])
    const tree = node('main', main, { ...at(5), columnNumber: 1 }, [card, null, twins])
    const container = el('div', { __k: node(() => null, main, null, [tree]) }, [main])
    return { container, main, h1, one, two }
  }

  test('is found where it was written', async () => {
    const { main, h1, one, two } = drawn()
    expect(await locate(main)).toEqual(exact(5, 1) as never)
    expect(await locate(h1, 'Garden shop')).toEqual(exact(6) as never)
    expect(await locate(one, 'Same words')).toEqual(exact(7) as never)
    expect(await locate(two, 'Same words')).toEqual(exact(8) as never)
  })

  test('without a place of its own, it’s near the one around it', async () => {
    const { container, one } = drawn()
    const kids = (node: unknown) => (node as { __k: { type: unknown; __source?: object }[] }).__k
    const main = kids(container.__k)[0]
    delete kids(kids(main)[2])[0].__source
    expect(await locate(one, 'Same words')).toMatchObject({ line: 5, approximate: true })
  })

  test('is nothing for an element it didn’t draw, or a tree without places', () => {
    const { container, main } = drawn()
    const foreign = el('b')
    foreign.parentElement = main
    expect(ask(foreign)).toBeNull()
    expect(ask(container)).toBeNull()
    expect(ask(el('p'))).toBeNull()
  })

  test('a tree that goes round in circles ends', () => {
    const { container, one } = drawn()
    const loop: Record<string, unknown> = { type: () => null }
    loop.__k = [loop, loop]
    container.__k = loop
    expect(ask(one)).toBeNull()
  })
})

describe('a place the page made up', () => {
  const written = (file: string, more: Partial<Written> = {}): Written => ({
    file,
    place: { line: 6, column: 3, tag: 'h1' },
    near: false,
    others: [],
    files: [],
    ...more,
  })

  test('outside the project, in a package or in no file there is none', async () => {
    const paths = [
      '../Outside.svelte',
      `${base}/Outside.svelte`,
      'src/Link.svelte',
      'src/../../Outside.svelte',
      'node_modules/lib/Lib.svelte',
      'src',
      '.',
      'src/None.svelte',
      'https://example.com/App.svelte',
      'file:///etc/passwd',
      '/etc/passwd',
      'src/Huge.svelte',
    ]
    for (const path of paths) expect(await locateWritten(written(path), root, '')).toBeNull()
  })

  test('absolute and Windows ways to write the path are the same file', async () => {
    for (const path of [`${root}/src/App.svelte`, 'src\\App.svelte', './src/App.svelte']) {
      expect(await locateWritten(written(path), root, 'Garden shop')).toEqual(exact(6) as never)
    }
  })

  test('past the end of the file, it’s the end', async () => {
    const far = written('src/App.svelte', { place: { line: 9_000_000, column: 1, tag: 'h1' } })
    expect(await locateWritten(far, root, '')).toMatchObject({ line: 15, approximate: true })
  })

  test('is dropped when it isn’t a place at all', () => {
    const place = { file: 'a.svelte', line: 1, column: 1, tag: 'p' }
    const good = { place, near: false, others: [], files: [] }
    expect(parseWritten(good)).not.toBeNull()
    const bad = [
      { line: 0 },
      { line: 1.5 },
      { line: '1' },
      { line: 1e9 },
      { column: -1 },
      { column: null },
      { tag: 'p onclick' },
      { tag: 7 },
      { file: '' },
      { file: 7 },
      { file: 'x'.repeat(1001) },
    ]
    for (const each of bad)
      expect(parseWritten({ ...good, place: { ...place, ...each } })).toBeNull()
    for (const each of [null, 'x', 7, [], { ...good, others: 7 }, { ...good, files: null }]) {
      expect(parseWritten(each)).toBeNull()
    }
    const some = parseWritten({ ...good, others: [[1, 1, 'p'], ['x']], files: ['a', 7] })
    expect(some).toMatchObject({
      near: true,
      others: [{ line: 1, column: 1, tag: 'p' }],
      files: ['a'],
    })
    const many = parseWritten({
      ...good,
      others: Array(9999).fill([1, 1, 'p']),
      files: Array(99).fill('a'),
    })
    expect([many?.others.length, many?.files.length]).toEqual([60, 20])
  })
})

describe('reading a tag', () => {
  const end = (source: string, tag: string) => {
    const at = openingTagEnd(source, tag)
    return at === null ? null : source.slice(0, at)
  }

  test('it ends at its own >, not one in a string or in braces', () => {
    for (const tag of [
      '<a>',
      '<a href="x">',
      "<a t='>'>",
      '<a t="a > b">',
      '<a on={() => a > b}>',
      '<a c={`>$' + '{a > b}`}>',
      '<a c="x {on ? ">" : \'>\'} y">',
      '<a c="{ alone">',
      '<a {...{ b: "}" }}>',
      "<a c={'\\'>'}>",
      '<a\n  b\n>',
      '<a/>',
    ]) {
      expect(end(`${tag}rest > more`, 'a')).toBe(tag)
    }
  })

  test('there is none of another name, or without an end', () => {
    expect(end('<ab>', 'a')).toBeNull()
    expect(end('<a', 'a')).toBeNull()
    expect(end('<a b={', 'a')).toBeNull()
    expect(end('<a b="', 'a')).toBeNull()
    expect(end('x<a>', 'a')).toBeNull()
  })

  test('a tag of thousands of characters isn’t taken for sure', () => {
    const place = { line: 1, column: 1, tag: 'a' }
    expect(stillThere([`<a b="${'x'.repeat(5000)}">y</a>`], place, [], 'y')).toBe(true)
    expect(stillThere([`<a b="${'x'.repeat(9000)}">y</a>`], place, [], 'y')).toBe(false)
  })
})
