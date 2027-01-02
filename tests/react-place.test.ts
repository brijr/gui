import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { SourceMapGenerator } from 'source-map-js'
import { type PlaceFacts, placeNow } from '../src/main/react-place'
import type { Build } from '../src/main/source-map-protocol'
import { isBuiltFrom } from '../src/main/source-map-worker'
import type { ReadFromApp, StackFrame } from '../src/main/source-resolver'

const FILE = 'src/App.jsx'
/** What the dev server makes of the file; it can lag behind the save. */
let served = { code: '', source: '' }
let projectRoot: string

/**
 * Each test's own: what's known of a script saved at some time is kept, and on Windows files that
 * tests save within 16 ms of each other can have the same time.
 */
let origin = ''
let port = 5173
const asked: string[] = []
const builtFrom = (script: string, build: Build) =>
  isBuiltFrom(script, build, (async (url: string | URL | Request) => {
    asked.push(`${url}`)
    const inline = Buffer.from(mapNow()).toString('base64')
    const ref = `sourceMappingURL=data:application/json;base64,${inline}`
    return new Response(`import x\n${served.code}\n//# ${ref}`)
  }) as typeof fetch)

beforeEach(() => {
  origin = `http://localhost:${port++}`
  projectRoot = mkdtempSync(join(tmpdir(), 'gui-react-place-'))
  mkdirSync(join(projectRoot, 'src'))
})
afterEach(() => rmSync(projectRoot, { recursive: true, force: true }))

const SOURCE = `function App() {
  return (
    <main>
      <h1 className="big">Shop</h1>
      <p className="twin">Same</p>
      <p className="twin">Same</p>
    </main>
  )
}
`
const h1 = { tag: 'h1', props: { className: 'big' }, text: 'Shop' }
const twin = { tag: 'p', props: { className: 'twin' }, text: 'Same' }
const code = (...lines: number[]) =>
  `function App() { ${lines.map((lineNumber) => `jsxDEV("p", { lineNumber: ${lineNumber} })`)} }`

/** Saves the file now, with `served` made of it; returns the time. */
function save(source = SOURCE, build = code(4, 5, 6)) {
  writeFileSync(join(projectRoot, FILE), source)
  served = { code: build, source }
  return Date.now()
}

/** The map of what's served: in the script's second line, each tag is of its line's column 7. */
function mapNow() {
  const map = new SourceMapGenerator({ file: 'App.js' })
  const start = { line: 1, column: 0 }
  map.addMapping({ source: 'App.jsx', original: start, generated: start })
  for (const tag of served.code.matchAll(/jsxDEV\("\w+", \{ lineNumber: (\d+)/g)) {
    const original = { line: Number(tag[1]), column: 6 }
    map.addMapping({ source: 'App.jsx', original, generated: { line: 2, column: tag.index } })
  }
  map.setSourceContent('App.jsx', served.source)
  return map.toString()
}

/** Where the page has its code, and the tag of `line` in that, when there is one */
function inScript(code: string | null, line: number) {
  const column = (code ?? '').indexOf(`jsxDEV("p", { lineNumber: ${line} `) + 1
  const within = code ? [{ code, line: 2, column: code.indexOf('(') + 1 }] : []
  return { frame: { line: 2, column }, within }
}

/** Asks for the place React gave as `line` of the file. */
async function ask(
  line: number,
  facts: Partial<PlaceFacts>,
  { mapped = true, frame = {} as Partial<StackFrame> | null } = {},
) {
  const code = facts.code === undefined ? served.code : facts.code
  const at = inScript(code, line)
  const place = await placeNow(
    { file: FILE, line, column: 7, approximate: !mapped },
    frame && { url: `${origin}/${FILE}`, ...at.frame, functionName: 'App', ...frame },
    { projectRoot, origin, owner: 'App', builtFrom },
    {
      since: 0,
      scripts: [],
      code,
      within: at.within,
      last: true,
      look: null,
      places: [],
      near: [],
      ...facts,
    },
  )
  return `${place.line}${place.approximate ? '~' : ''}`
}

test('the page loaded well after the save: a last place stands, an earlier one is looked up', async () => {
  const since = save() + 5000
  expect(await ask(5, { since })).toBe('5')
  expect(await ask(5, { since, last: false, look: h1 })).toBe('4')
  expect(await ask(5, { since, last: false, look: twin })).toBe('5~')
  expect(await ask(5, { since }, { mapped: false })).toBe('5~')
  expect(await ask(5, { since, look: h1 }, { mapped: false })).toBe('4')
  // The server saw the save late: the page has the code of before, however new it is.
  expect(await ask(5, { since, last: false, look: h1, code: code(1) })).toBe('4~')
  expect(await ask(5, { since, last: false, look: h1, code: null })).toBe('4~')
  // Its own script came later than the page.
  const scripts = [{ url: `${origin}/${FILE}`, at: since }]
  expect(await ask(5, { scripts })).toBe('5')
  expect(await ask(5, { scripts: [{ url: `${origin}/other.js`, at: since }] })).toBe('5~')
  expect(await ask(5, {}, { frame: { url: `${origin}/${FILE}?t=${since}` } })).toBe('5')
})

test('got just after the save: only the code the page runs shows it’s of the file as saved', async () => {
  const since = save()
  const frame = { url: `${origin}/${FILE}?t=${since + 50}` }
  for (const facts of [{ since: since + 50 }, {}]) {
    const how = facts.since ? {} : { frame }
    expect(await ask(5, { ...facts }, how)).toBe('5')
    // The server hadn't seen the save yet, or its answer isn't of the file.
    expect(await ask(5, { ...facts, code: code(1, 2, 3) }, how)).toBe('5~')
    expect(await ask(5, { ...facts, code: null }, how)).toBe('5~')
    // The code is of the file, but this place isn't in it.
    expect(await ask(8, { ...facts }, how)).toBe('8~')
    expect(await ask(8, { ...facts, look: h1 }, how)).toBe('4')
  }
  // Just after a save, the map has to have the file as it is, without a tool's own marks.
  served.source = SOURCE.replace('<p', '<p data-path="1"')
  expect(await ask(5, { since: since + 50, code: code(5, 6), last: false, look: h1 })).toBe('4~')
  served.source = SOURCE
  // Known once, it isn't asked again until the next save.
  served.source = 'another'
  const old = { last: false, look: h1 }
  expect(await ask(5, { ...old, since: since + 50 })).toBe('4')
  // But whether its place still is there, each time
  expect(await ask(5, { since: since + 50 })).toBe('5~')
  await sleep(20)
  const again = save()
  served.source = 'another'
  expect(await ask(5, { ...old, since: again + 50 })).toBe('4~')
})

test('saved after the page got it: only what the file itself shows is exact', async () => {
  const since = save() - 60_000
  // The page has the update, the place is of before it.
  expect(await ask(2, { since, last: false, look: h1 })).toBe('4')
  expect(await ask(2, { since, last: false, look: twin })).toBe('2~')
  expect(await ask(5, { since, look: twin })).toBe('5~')
  // It hasn't: the guess is the tag that looks like it.
  expect(await ask(2, { since, last: false, look: h1, code: code(1) })).toBe('4~')
  // Not known
  expect(await ask(2, { since, last: false, look: h1, code: null })).toBe('4~')
  expect(await ask(2, { since, last: false, look: h1 }, { mapped: false })).toBe('4')
})

test('the same tag in another component: the component that made it counts, by its own name', async () => {
  const since =
    save(`const Other = () => (\n  <h1 className="big">Shop</h1>\n)\n${SOURCE}`) - 60_000
  const facts = { since, last: false, look: h1 }
  expect(await ask(2, facts)).toBe('7')
  // A helper's name can be anyone's.
  expect(await ask(2, facts, { frame: { functionName: 'Other' } })).toBe('2~')
  expect(await ask(2, facts, { frame: { functionName: undefined } })).toBe('2~')
  const helper = { frame: { functionName: undefined } }
  const b = { tag: 'b', props: {}, text: 'Only' }
  for (const [line, place] of [
    [8, '4~'],
    [4, '4'],
  ] as const) {
    save(`const Other = () => (\n  <i>\n    a\n    <b>Only</b>\n  </i>\n)\n${SOURCE}`)
    expect(await ask(line, { ...facts, look: b, since: Date.now() + 5000 }, helper)).toBe(place)
  }
  save(`const Other = () => (\n  <h1 className="big">Shop</h1>\n)\n${SOURCE}`)
  expect(await ask(8, { ...facts, since: Date.now() + 5000 }, helper)).toBe('8~')
  // Declared twice, the name says nothing. The page's code still has to be the server's.
  save(`let App\n${SOURCE}`)
  const old = { ...facts, since: Date.now() + 5000, code: code(1) }
  expect(await ask(5, old)).toBe('5~')
  save(`let App\nconst Other = () => (\n  <h1 className="big">Shop</h1>\n)\n${SOURCE}`)
  expect(await ask(2, facts)).toBe('2~')
})

test('React 18: of its two places, the one that fits the file as it is', async () => {
  save(SOURCE, code(5))
  const p = (line: number) => ({ line, column: 7, tag: 'p' })
  const none = { frame: null }
  expect(await ask(5, { places: [p(5)] }, none)).toBe('5')
  expect(await ask(3, { places: [p(3), p(5)] }, none)).toBe('5')
  expect(await ask(4, { places: [p(4)] }, none)).toBe('4~')
  // Fits, but isn't in the code the page runs
  expect(await ask(6, { places: [p(6)] }, none)).toBe('6~')
  // On a line with such a tag, but not where it starts
  expect(await ask(5, { places: [p(5), { ...p(6), column: 9 }] }, none)).toBe('5')
  // Both fit, or what's around it doesn't
  expect(await ask(5, { places: [p(5), p(6)] }, none)).toBe('5~')
  const near = [{ line: 4, column: 7, tag: 'h1' }]
  expect(await ask(5, { places: [p(5)], near }, none)).toBe('5')
  expect(await ask(5, { places: [p(5)], near: [{ ...near[0], line: 5 }] }, none)).toBe('5~')
  // The page still runs the code of before.
  expect(await ask(5, { places: [p(5)], code: code(3) }, none)).toBe('5~')
})

test('React 18, on a page newer than the save: not when the server still makes the old file', async () => {
  const since = save() + 5000
  const places = [{ line: 5, column: 7, tag: 'p' }]
  const scripts = [{ url: `${origin}/${FILE}`, at: since }]
  const facts = { since, places, scripts }
  const none = { frame: null }
  expect(await ask(5, facts, none)).toBe('5')
  expect(await ask(5, { ...facts, code: code(3) }, none)).toBe('5~')
  expect(await ask(5, { ...facts, code: null }, none)).toBe('5~')
  // Another file's component drew it with a function of this one.
  const list = 'function List() { return row() }'
  writeFileSync(join(projectRoot, FILE), SOURCE.replaceAll('App', 'Page'))
  served.source = SOURCE.replaceAll('App', 'Page')
  expect(await ask(5, { ...facts, code: list }, none)).toBe('5')
  // It missed this one.
  served.source = SOURCE
  writeFileSync(join(projectRoot, FILE), SOURCE.replaceAll('App', 'Shop'))
  expect(await ask(5, { ...facts, code: list }, none)).toBe('5~')
  // It doesn't name its script by the file (webpack): the time says it.
  expect(await ask(5, { ...facts, scripts: [] }, none)).toBe('5')
})

test('React 18 with a plugin that counts lines of its own on top', async () => {
  for (const top of [19, 3]) {
    save(SOURCE, code(5 + top))
    const places = [{ line: 5 + top, column: 7, tag: 'p' }]
    const near = [{ line: 4 + top, column: 7, tag: 'h1' }]
    expect(await ask(5 + top, { places, near }, { frame: null })).toBe('5')
  }
  // Around a fragment, on a line of its own
  const source = SOURCE.replaceAll('main>', '>').replace('<p', '<Card /><p')
  save(source, code(24))
  const places = [
    { line: 24, column: 15, tag: 'p' },
    { line: 25, column: 9, tag: 'p' },
  ]
  const near = [
    { line: 22, column: 5, tag: null },
    { line: 24, column: 7, tag: null },
  ]
  expect(await ask(24, { places, near }, { frame: null })).toBe('5')
})

test('a file that is gone, too big or not JSX: the place as given, approximate', async () => {
  save()
  const old = { last: false, look: h1 }
  const missing = await placeNow(
    { file: 'src/Gone.jsx', line: 3, approximate: false },
    null,
    { projectRoot, origin, builtFrom },
    { since: Date.now(), scripts: [], code: null, places: [], near: [], ...old },
  )
  expect(missing).toEqual({ file: 'src/Gone.jsx', line: 3, approximate: true })
  save(SOURCE + ' '.repeat(2_000_000))
  expect(await ask(2, old)).toBe('2~')
})

test('what ran on the server stays as it was named', async () => {
  const since = save() + 5000
  const facts = { since, last: false, look: h1 }
  for (const url of ['file:///x/.next/server/a.js', '/x/.next/a.js', 'C:/x/.next/a.js'])
    expect(await ask(2, facts, { mapped: false, frame: { url } })).toBe('2~')
  const url = 'webpack-internal:///(rsc)/./src/App.jsx'
  expect(await ask(2, facts, { mapped: false, frame: { url } })).toBe('4')
})

test('only the app’s own server is asked', async () => {
  const since = save()
  asked.length = 0
  const elsewhere = [{ url: `http://localhost:4000/${FILE}`, at: since }]
  expect(await ask(5, { since: since + 50, scripts: elsewhere })).toBe('5~')
  for (const last of [true, false]) {
    const how = { frame: { url: elsewhere[0].url } }
    expect(await ask(5, { since: since + 5000, last, look: h1 }, how)).toBe('4~')
  }
  expect(asked).toEqual([])
  // By the name the page has for it, or else the file's own
  const scripts = [{ url: `${origin}/base/${FILE}?v=1`, at: since }]
  expect(await ask(5, { since: since + 50, scripts })).toBe('5')
  expect(await ask(5, { since: since + 50 })).toBe('5')
  expect(new Set(asked)).toEqual(new Set([`${origin}/base/${FILE}?v=1`, `${origin}/${FILE}`]))
})

describe('in a Vue file', () => {
  const PAGE = '<script setup>\n</script>\n\n<template>\n  <h1 class="big">Shop</h1>\n</template>\n'
  const look = { tag: 'h1', props: { class: 'big' }, text: 'Shop' }
  const render = `function _sfc_render() { return _createElementBlock("h1", _hoisted_1, "Shop") }`

  /** Saves the file, and picks `later`; the page has it as an update named `updated` ms after. */
  async function place(options: {
    updated?: number
    later?: number
    file?: string
    url?: string
    code?: string
    /** When the page was loaded, in ms after the save */
    since?: number
  }) {
    const { updated = 100, later = 3000, file = 'src/App.vue', code = render } = options
    const { url = file, since = -60_000 } = options
    mkdirSync(join(projectRoot, file, '..'), { recursive: true })
    writeFileSync(join(projectRoot, file), PAGE)
    const saved = Date.now()
    served = { code, source: PAGE }
    const scripts = [
      { url: `${origin}/${url}`, at: saved + updated },
      { url: `${origin}/${url}?t=${saved + updated}`, at: saved + updated },
    ]
    const now = spyOn(Date, 'now').mockReturnValue(saved + later)
    const found = await placeNow(
      { file, line: 1, approximate: true },
      null,
      { projectRoot, origin, builtFrom },
      { since: saved + since, scripts, code, last: true, look, places: [], near: [] },
    ).finally(() => now.mockRestore())
    return [found.line, found.column, found.approximate]
  }

  test('its tag, once an update of after the save has been through', async () => {
    expect(await place({})).toEqual([5, 3, false])
    // Attributes aren't in the code the page has: they can have been swapped since.
    expect(await place({ updated: -100 })).toEqual([5, 3, true])
    expect(await place({ later: 1000 })).toEqual([5, 3, true])
    expect(await place({ url: 'src/Other.vue' })).toEqual([5, 3, true])
    // With all of them in it, that code is enough.
    const code = render.replace('_hoisted_1', '{ class: "big" }')
    expect(await place({ updated: -100, later: 0, code })).toEqual([5, 3, false])
  })

  test('its tag, on a page that is well newer than the save: its server isn’t asked', async () => {
    asked.length = 0
    expect(await place({ since: 2500 })).toEqual([5, 3, false])
    expect(asked).toEqual([])
  })

  test('Nuxt serves what’s in app/ without it', async () => {
    const file = 'app/pages/index.vue'
    asked.length = 0
    expect(await place({ file, url: '_nuxt/pages/index.vue' })).toEqual([5, 3, false])
    expect(asked).toEqual([`${origin}/_nuxt/pages/index.vue`])
    expect(await place({ file, url: '_nuxt/other/index.vue' })).toEqual([5, 3, true])
  })
})

describe('for an app at a name of its own (https://myapp.test)', () => {
  const app = 'https://myapp.test'
  const script = `${app}/${FILE}`
  let answers: Record<string, string> = {}
  const read: ReadFromApp = async (url) => {
    asked.push(url.replace(/t=\d+/, 't'))
    return answers[url.replace(/\?.*/, '')] ?? null
  }
  /** The place React gave, mapped, once a hot update brought the file as just saved. */
  async function place(reader?: ReadFromApp) {
    const saved = save()
    asked.length = 0
    answers = {
      [script]: `import x\n${served.code}\n//# sourceMappingURL=App.jsx.map`,
      [`${script}.map`]: mapNow(),
    }
    const url = `${script}?t=${saved + 5}`
    const at = inScript(served.code, 5)
    return () =>
      placeNow(
        { file: FILE, line: 5, column: 7, approximate: false },
        { url, ...at.frame, functionName: 'App' },
        { projectRoot, origin: app, owner: 'App', read: reader },
        {
          within: at.within,
          since: saved - 60_000,
          scripts: [{ url: script, at: saved - 60_000 }],
          code: served.code,
          last: true,
          look: null,
          places: [],
          near: [],
        },
      )
  }

  test('the script and its map are read by `read`, and make the line exact', async () => {
    const at = await place(read)
    expect(await at()).toMatchObject({ line: 5, approximate: false })
    // A save in between would make them of two versions.
    const once = [script, `${script}.map`, script]
    expect(asked).toEqual([...once, `${script}?t`, `${script}.map`, `${script}?t`])
  })

  test('a map at another address isn’t asked for', async () => {
    const at = await place(read)
    answers[script] = `${served.code}\n//# sourceMappingURL=https://evil.example/App.jsx.map`
    expect(await at()).toMatchObject({ line: 5, approximate: true })
    expect(asked).toEqual([script])
  })

  test('nothing is read once the name leads elsewhere, or without the user’s yes', async () => {
    const at = await place(async () => null)
    expect(await at()).toMatchObject({ line: 5, approximate: true })
    const fetched = spyOn(globalThis, 'fetch')
    expect(await (await place())()).toMatchObject({ line: 5, approximate: true })
    expect(fetched).not.toHaveBeenCalled()
    fetched.mockRestore()
  })
})
