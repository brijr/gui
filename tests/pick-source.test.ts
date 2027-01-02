import { afterEach, beforeEach, expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { WebContents } from 'electron'
import { SourceMapGenerator } from 'source-map-js'
import { Inspector } from '../src/main/inspector'
import { NOTE_SOURCES } from '../src/main/noted-source'

let projectRoot: string
beforeEach(() => {
  projectRoot = mkdtempSync(join(tmpdir(), 'gui-pick-source-'))
  mkdirSync(join(projectRoot, 'src'))
})
afterEach(() => rmSync(projectRoot, { recursive: true, force: true }))

/** An element about which the page says `info`, with these computed styles. */
async function pick(
  info: object,
  remote = false,
  styles: Record<string, string> = {},
  said?: string,
  html = '<p>Hi</p>',
  /** Where V8 has the code of the component that drew it, and of those around that: from 0 */
  drawnBy?: { lineNumber: number; columnNumber: number }[],
  origin = 'http://localhost:5173',
) {
  const computedStyle = Object.entries(styles).map(([name, value]) => ({ name, value }))
  const answers: Record<string, unknown> = {
    'DOM.describeNode': { node: { localName: 'p' } },
    'DOM.getOuterHTML': { outerHTML: html },
    'DOM.pushNodesByBackendIdsToFrontend': { nodeIds: [1] },
    'DOM.resolveNode': { object: { objectId: '1' } },
    'Runtime.callFunctionOn': { result: { value: { selector: 'p', componentStack: [], ...info } } },
    'CSS.getComputedStyleForNode': { computedStyle },
    'Page.getFrameTree': { frameTree: { frame: { id: 'main' } } },
    'Page.getLayoutMetrics': { cssLayoutViewport: { clientWidth: 800, clientHeight: 600 } },
  }
  const dbg = Object.assign(new EventEmitter(), {
    isAttached: () => true,
    attach: () => {},
    detach: () => {},
    sendCommand: async (method: string, params: Record<string, unknown> | undefined) => {
      const { returnByValue, objectId } = params ?? {}
      if (method === 'Runtime.callFunctionOn' && !returnByValue)
        return { result: { objectId: '2' } }
      if (method === 'Runtime.getProperties' && drawnBy)
        return objectId === '2'
          ? { result: [{ name: 'drawnBy', value: { objectId: 'all' } }] }
          : objectId === 'all'
            ? { result: drawnBy.map((_, i) => ({ name: `${i}`, value: { objectId: `of ${i}` } })) }
            : {
                internalProperties: [
                  {
                    name: '[[FunctionLocation]]',
                    value: { value: drawnBy[+`${objectId}`.slice(3)] },
                  },
                ],
              }
      return answers[method] ?? {}
    },
  })
  const wc = Object.assign(new EventEmitter(), {
    debugger: dbg,
    isDestroyed: () => false,
    getURL: () => 'http://localhost:5173/',
  })
  const inspector = new Inspector(wc as unknown as WebContents, () => 1)
  inspector.takeNotes(NOTE_SOURCES)
  try {
    return await inspector.inspect(7, projectRoot, origin, {
      screenshot: false,
      remote,
      said,
    })
  } finally {
    inspector.dispose()
  }
}

/** The place Gui names for it. */
const sourceOf = async (info: object, remote = false) => (await pick(info, remote)).source

const facts = (more = {}) => ({
  since: Date.now() + 10_000, // the page loaded well after the save
  scripts: [],
  code: null,
  last: true,
  look: null,
  places: [],
  near: [],
  ...more,
})

test('React 18: the line the file has it on now; approximate when the page tells too little', async () => {
  const file = join(projectRoot, 'src/App.jsx')
  writeFileSync(file, '\n\nfunction App() {\n  return <p className="a">Hi</p>\n}\n')
  const debugSource = { fileName: file, lineNumber: 23, columnNumber: 10 }
  const places = [{ line: 23, column: 10, tag: 'p' }]
  expect(await sourceOf({ debugSource, facts: facts({ places }) })).toEqual({
    file: 'src/App.jsx',
    line: 4,
    column: undefined,
    approximate: false,
  })
  const asSaid = { file: 'src/App.jsx', line: 23, column: 10 }
  for (const known of [null, 'x', facts(), facts({ places: [{ line: '23' }] })])
    expect(await sourceOf({ debugSource, facts: known })).toEqual({ ...asSaid, approximate: true })
  // A project on another machine: its files can't be read here.
  expect(await sourceOf({ debugSource, facts: facts({ places }) }, true)).toMatchObject({
    line: 23,
    approximate: false,
  })
})

test('React 19: the line in the component’s code, by where the browser has that', async () => {
  const text = 'export const App = () => <p>Hi</p>\n'
  writeFileSync(join(projectRoot, 'src/App.jsx'), text)
  const code = '() => jsxDEV("p", { children: "Hi" })'
  const map = new SourceMapGenerator({ file: 'App.jsx' })
  const original = { line: 1, column: text.indexOf('<p') }
  map.addMapping({ source: 'App.jsx', original, generated: { line: 2, column: 20 } })
  map.setSourceContent('App.jsx', text)
  const inline = Buffer.from(map.toString()).toString('base64')
  const script = `\nconst App = ${code}\n//# sourceMappingURL=data:;base64,${inline}`
  const server = createServer((_, response) => response.end(script))
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  try {
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const debugStack = `Error\n    at App (${origin}/src/App.jsx:2:21)`
    const line = async (columnNumber: number, more = {}, ...before: { lineNumber: number }[]) => {
      const info = { debugStack, componentStack: ['App'], facts: facts({ code, ...more }) }
      const at = [
        ...before.map((one) => ({ ...one, columnNumber })),
        { lineNumber: 1, columnNumber },
      ]
      return (await pick(info, false, {}, undefined, undefined, at, origin)).source
    }
    const place = { file: 'src/App.jsx', line: 1, column: 26, approximate: false }
    expect(await line(12)).toEqual(place)
    // The element isn't in that code.
    expect(await line(40)).toEqual({ ...place, approximate: true })
    // It's of a function that `App` gave to the one that drew it.
    const list = { code: '() => row()', around: [code] }
    expect(await line(12, list, { lineNumber: 7 })).toEqual(place)
    expect(await line(12, { ...list, around: [7] }, { lineNumber: 7 })).toMatchObject({
      approximate: true,
    })
  } finally {
    server.close()
  }
})

test('an element the page describes at great length isn’t looked for', async () => {
  const file = join(projectRoot, 'src/App.jsx')
  writeFileSync(file, 'const a = 1\nconst b = <p className="a">Hi</p>\n')
  const debugSource = { fileName: file, lineNumber: 40 }
  const look = { tag: 'p', props: { className: 'a' }, text: 'Hi' }
  expect(await sourceOf({ debugSource, facts: facts({ look }) })).toMatchObject({ line: 2 })
  for (const more of [
    { ...look, text: 'Hi'.padEnd(40_000) },
    { ...look, props: { className: 'a', 'data-x': ' '.repeat(40_000) } },
  ])
    expect(await sourceOf({ debugSource, facts: facts({ look: more }) })).toMatchObject({
      line: 40,
      approximate: true,
    })
})

test('Vue: the file of the component that drew it, and its tag there', async () => {
  const vueFile = join(projectRoot, 'src/App.vue')
  writeFileSync(vueFile, '<template>\n  <p class="a">Hi</p>\n  <p>Hi</p>\n</template>\n')
  const look = { tag: 'p', props: { class: 'a' }, text: 'Hi', given: [] }
  const source = { file: 'src/App.vue', line: 2, column: 3, approximate: false }
  expect(await sourceOf({ vueFile, facts: facts({ look }) })).toEqual(source)
  const file = { file: 'src/App.vue', line: 1, column: undefined, approximate: true }
  expect(await sourceOf({ vueFile, facts: facts() })).toEqual(file)
  expect(await sourceOf({ vueFile, facts: null })).toEqual(file)
  expect(await sourceOf({ vueFile, facts: facts({ look }) }, true)).toEqual(file)
  // Vue names files that aren't its own kind too, and the page can name any.
  writeFileSync(join(projectRoot, 'src/App.tsx'), 'x')
  for (const other of [vueFile.replace('.vue', '.tsx'), join(tmpdir(), 'x.vue'), '../x.vue', 5])
    expect(await sourceOf({ vueFile: other, facts: facts({ look }) })).toBeNull()
})

test('an element whose spaces or line breaks show says so', async () => {
  const whiteSpace = async (collapse: string, wrap: string) =>
    (await pick({}, false, { 'white-space-collapse': collapse, 'text-wrap-mode': wrap })).styles[
      'white-space'
    ]
  expect(await whiteSpace('preserve', 'nowrap')).toBe('pre')
  expect(await whiteSpace('preserve', 'wrap')).toBe('pre-wrap')
  expect(await whiteSpace('preserve-breaks', 'wrap')).toBe('pre-line')
  expect(await whiteSpace('break-spaces', 'wrap')).toBe('break-spaces')
  expect(await whiteSpace('collapse', 'wrap')).toBeUndefined()
})

test('while its text is edited, an element is told by the words it had', async () => {
  // What Astro 4 to 7 and Svelte say of it, with the new words in the page already
  const [astro, svelte] = ['src/index.astro', 'src/App.svelte'].map((file) => {
    writeFileSync(join(projectRoot, file), '<main>\n  <p>Hi</p>\n</main>\n')
    return join(projectRoot, file)
  })
  const noted = (taken: boolean) => (text: string) => ({
    lineage: [{ file: astro, loc: '2:6', tag: 'p', taken }],
    others: [],
    text,
  })
  const place = { file: svelte, line: 2, column: 3, tag: 'p' }
  const written = () => ({ place, near: false, others: [], files: [svelte] })
  for (const says of [noted(false), noted(true), written]) {
    const isExact = async (text: string, said?: string) => {
      const { source } = await pick(says(text), false, {}, said, `<p>${text}</p>`)
      return source?.line === 2 && !source.approximate
    }
    expect(await isExact('Hey', 'Hi')).toBe(true)
    expect(await isExact('Hey')).toBe(false)
    expect(await isExact('Hi', 'Ho')).toBe(false)
  }
})
