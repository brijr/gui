import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { SourceMapGenerator } from 'source-map-js'
import { locateSource } from '../src/main/inspector'
import type { PlaceFacts } from '../src/main/react-place'
import { writtenAt } from '../src/main/text-edit'

/**
 * A script of many files, as Turbopack makes them: the page's and its parts' in one, with a map in
 * a file of its own. `served`: each file as its server has it, which can be before the last save.
 */
const PAGE = 'app/page.jsx'
const CARD = 'ui/card.jsx'
let root: string
let origin = ''
let server: Server
let served: Record<string, string> = {}
/** What happens once the server has answered for the script */
let afterScript: (() => void) | null = null
/** What the page got: the script, and each file's code in it */
let got: { script: string; codes: Record<string, string>; since: number }

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'gui-react-chunk-'))
  served = {}
  afterScript = null
  server = createServer((request, response) => {
    const { script, map } = chunk()
    if (request.url?.endsWith('.map')) return response.end(map)
    response.end(script)
    afterScript?.()
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterEach(() => {
  server.close()
  rmSync(root, { recursive: true, force: true })
})

/** What a file's component is compiled to: each of its tags with its line. */
function compile(file: string, source: string) {
  const lines = source.split('\n')
  const tags = lines.flatMap((line, i) => {
    const [, tag, text] = /^\s*<(\w+)[^>]*>([^<]*)/.exec(line) ?? []
    const its = `{ fileName: "[project]/${file}", lineNumber: ${i + 1} }`
    return tag ? [{ text: `  jsxDEV("${tag}", { children: "${text}" }, ${its}),`, line: i }] : []
  })
  const name = /function (\w+)/.exec(source)?.[1]
  return [{ text: `function ${name}() { return [`, line: 0 }, ...tags, { text: '] }', line: 0 }]
}
const codeOf = (file: string, source: string) =>
  compile(file, source)
    .map(({ text }) => text)
    .join('\n')

/** The script of every file as the server has it now, and its map. */
function chunk() {
  const map = new SourceMapGenerator({ file: 'chunk.js' })
  const out = ['(globalThis.TURBOPACK ||= []).push([']
  for (const [file, source] of Object.entries(served)) {
    const name = pathToFileURL(join(root, file)).href
    out.push(`"[project]/${file} [app-client] (ecmascript)", (() => {`)
    for (const { text, line } of compile(file, source)) {
      out.push(text)
      const generated = { line: out.length, column: 0 }
      map.addMapping({ source: name, original: { line: line + 1, column: 4 }, generated })
    }
    out.push('}),')
    map.setSourceContent(name, source)
  }
  out.push(']);', '//# sourceMappingURL=chunk.js.map')
  return { script: out.join('\n'), map: map.toString() }
}

function save(file: string, source: string, seen = true) {
  mkdirSync(dirname(join(root, file)), { recursive: true })
  writeFileSync(join(root, file), source)
  if (seen) served[file] = source
}

/** The page is loaded, long after any save. */
function load() {
  const codes = Object.entries(served).map(([file, source]) => [file, codeOf(file, source)])
  got = { script: chunk().script, codes: Object.fromEntries(codes), since: Date.now() + 10_000 }
}

const page = (...above: string[]) => `${above.map((line) => `${line}\n`).join('')}function Page() {
  return (
    <main>
    <h1 className="big">Shop</h1>
    <p>Same</p>
    <p>Same</p>
    </main>
  )
}
`
const card = (...more: string[]) => `function Card() {\n${more.join('\n')}\n}\n`

/**
 * Where Gui may write the text of the tag that `file` had on `line` when the page got it: the file
 * and the line; null when the agent gets it. `via`: the file of the component that drew it with a
 * function of this one's.
 */
async function place(file: string, line: number, facts: Partial<PlaceFacts> = {}, via = file) {
  const lineAt = (at: number) => got.script.slice(0, at).split('\n').length
  const tag = got.script.indexOf(`{ fileName: "[project]/${file}", lineNumber: ${line} }`)
  const within = [...new Set([via, file])].map((file) => {
    const code = got.codes[file]
    return { code, line: lineAt(got.script.indexOf(code)), column: code.indexOf('(') + 1 }
  })
  const source = await locateSource(
    {
      selector: 'p',
      componentStack: ['Page'],
      debugStack: `Error\n    at Page (${origin}/chunk.js:${lineAt(tag)}:3)`,
      debugSource: null,
      servedStack: null,
      drawn: null,
      vueFile: null,
      facts: {
        // A moment later each time: no map is kept from the last one.
        since: got.since++,
        scripts: [],
        code: within[0].code,
        within,
        last: true,
        look: null,
        places: [],
        near: [],
        ...facts,
      },
    },
    root,
    origin,
  )
  const at = writtenAt({ source, tag: 'p' })
  return at && `${source?.file}:${at.line}`
}
const look = { tag: 'p', props: {}, text: 'Same' }
const big = { tag: 'h1', props: { className: 'big' }, text: 'Shop' }

test('another file’s save moved its code in their script: not the line that’s there now', async () => {
  save(CARD, card('  <b>One'))
  save(PAGE, page())
  load()
  expect(await place(PAGE, 5)).toBe(`${PAGE}:5`)
  expect(await place(PAGE, 6)).toBe(`${PAGE}:6`)
  // Up by one: the map has the tag below at the place of this one.
  save(CARD, card())
  for (const facts of [{}, { look }]) expect(await place(PAGE, 5, facts)).toBeNull()
  // The same place, by the one tag that reads so, is no other.
  expect(await place(PAGE, 4, { look: big })).toBeNull()
  save(CARD, card('  <b>Two'))
  expect(await place(PAGE, 5)).toBe(`${PAGE}:5`)
})

test('files that read the same: never the one that took its place', async () => {
  const files = ['ui/a.jsx', 'ui/b.jsx']
  for (const file of files) save(file, page())
  load()
  for (const file of files) expect(await place(file, 5)).toBe(`${file}:5`)
  const { [files[0]]: first, [files[1]]: second } = served
  for (const now of [{ [files[1]]: second, [files[0]]: first }, { [files[1]]: second }]) {
    served = now
    for (const facts of [{}, { look: big }, { last: false, look: big }])
      expect([null, 'ui/a.jsx:4']).toContain(await place(files[0], 4, facts))
  }
})

test('its server missed the save, or saw it only after the page had loaded', async () => {
  save(PAGE, page())
  save(PAGE, page('// one'), false)
  load()
  expect(await place(PAGE, 5)).toBeNull()
  expect(await place(PAGE, 4, { last: false, look: big })).toBeNull()
  served[PAGE] = page('// one')
  expect(await place(PAGE, 5)).toBeNull()
  expect(await place(PAGE, 4, { last: false, look: big })).toBeNull()
  load()
  expect(await place(PAGE, 6)).toBe(`${PAGE}:6`)
  expect(await place(PAGE, 5, { last: false, look: big })).toBe(`${PAGE}:5`)
})

test('a save between a script and its map: not taken for one version', async () => {
  save(PAGE, page())
  load()
  const newer = page().replace('Shop', 'Shops')
  save(PAGE, newer, false)
  // Gui asks for both twice: for the place, and then for whether that still stands.
  let times = 0
  afterScript = () => {
    if (++times === 2) served[PAGE] = newer
  }
  expect(await place(PAGE, 5)).toBeNull()
  expect(times).toBe(3)
  expect(await place(PAGE, 4, { last: false, look: big })).toBeNull()
})

test('drawn by another component with a function of its own: still its line', async () => {
  save(CARD, card('  <b>One'))
  save(PAGE, page())
  load()
  expect(await place(PAGE, 5, {}, CARD)).toBe(`${PAGE}:5`)
  // In no code that is known, or not in the one that is
  for (const named of [PAGE, CARD]) {
    const { [named]: code } = got.codes
    const line = got.script.slice(0, got.script.indexOf(code)).split('\n').length
    const within = [{ code, line, column: code.indexOf('(') + 1 }]
    const exact = named === PAGE ? `${PAGE}:5` : null
    expect(await place(PAGE, 5, { within })).toBe(exact)
  }
  expect(await place(PAGE, 5, { within: [] })).toBeNull()
})

test('a file with Windows line ends, or a mark at its start, is the one in the map', async () => {
  save(PAGE, page())
  save(PAGE, `\uFEFF${page().replaceAll('\n', '\r\n')}`, false)
  load()
  expect(await place(PAGE, 5)).toBe(`${PAGE}:5`)
})

test('an element that a component keeps is of the code from before an update', async () => {
  save(PAGE, page())
  load()
  const url = `${origin}/chunk.js`
  const first = { url, at: got.since + 100 }
  expect(await place(PAGE, 5, { scripts: [first] })).toBe(`${PAGE}:5`)
  const again = (a?: number, b?: number) => {
    const scripts = [
      { ...first, size: a },
      { url: `${url}?t=1`, at: got.since + 200, size: b },
    ]
    return place(PAGE, 5, { scripts })
  }
  expect(await again()).toBeNull()
  expect(await again(0, 0)).toBeNull()
  expect(await again(70, 71)).toBeNull()
  // Vite sends the same twice, for two files saved at once.
  expect(await again(70, 70)).toBe(`${PAGE}:5`)
})

test('a tool’s own attributes in the tags, which its map has as the file’s, are no change', async () => {
  save(PAGE, page())
  const mark = (_: string, tag: string) => `<${tag} data-insp-path="${PAGE}:5:5:${tag}"`
  served[PAGE] = page().replace(/<(\w+)/g, mark)
  load()
  expect(await place(PAGE, 5)).toBe(`${PAGE}:5`)
  served[PAGE] = served[PAGE].replace('Shop', 'Shops')
  expect(await place(PAGE, 5)).toBeNull()
  // One before it in its line: then it's at another column there.
  save(PAGE, page().replace('    <p>', '<b/><p>'))
  const marked = '<b data-insp-path="1"/><p>'
  served[PAGE] = page().replace('    <p>', marked)
  load()
  expect(await place(PAGE, 5)).toBeNull()
})
