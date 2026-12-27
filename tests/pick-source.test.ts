import { afterEach, beforeEach, expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { WebContents } from 'electron'
import { Inspector } from '../src/main/inspector'

let projectRoot: string
beforeEach(() => {
  projectRoot = mkdtempSync(join(tmpdir(), 'gui-pick-source-'))
  mkdirSync(join(projectRoot, 'src'))
})
afterEach(() => rmSync(projectRoot, { recursive: true, force: true }))

/** The place Gui names for an element about which the page says `info`. */
async function sourceOf(info: object, remote = false) {
  const answers: Record<string, unknown> = {
    'DOM.describeNode': { node: { localName: 'p' } },
    'DOM.getOuterHTML': { outerHTML: '<p>Hi</p>' },
    'DOM.pushNodesByBackendIdsToFrontend': { nodeIds: [1] },
    'DOM.resolveNode': { object: { objectId: '1' } },
    'Runtime.callFunctionOn': { result: { value: { selector: 'p', componentStack: [], ...info } } },
    'CSS.getComputedStyleForNode': { computedStyle: [] },
    'Page.getLayoutMetrics': { cssLayoutViewport: { clientWidth: 800, clientHeight: 600 } },
  }
  const dbg = Object.assign(new EventEmitter(), {
    isAttached: () => true,
    attach: () => {},
    detach: () => {},
    sendCommand: async (method: string) => answers[method] ?? {},
  })
  const wc = Object.assign(new EventEmitter(), {
    debugger: dbg,
    isDestroyed: () => false,
    getURL: () => 'http://localhost:5173/',
  })
  const inspector = new Inspector(wc as unknown as WebContents, () => 1)
  try {
    const picked = await inspector.inspect(7, projectRoot, 'http://localhost:5173', {
      screenshot: false,
      remote,
    })
    return picked.source
  } finally {
    inspector.dispose()
  }
}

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
