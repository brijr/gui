import { afterAll, expect, mock, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { placeNow } from '../src/main/react-place'

const projectRoot = mkdtempSync(join(tmpdir(), 'gui-react-place-same-time-'))
const saved = Date.now()
const file = join(projectRoot, 'App.jsx')
const real = { ...fs }
/** Windows gives files saved within 16 ms of each other the same time. */
const sameTime = mock(async () => ({ ctimeMs: saved, size: 100 }))
// The whole test run gets this one: what other tests left running asks for its own files.
const stat = (path: string, ...rest: []) => (path === file ? sameTime() : real.stat(path, ...rest))
mock.module('node:fs/promises', () => ({ ...real, stat }))
afterAll(() => {
  mock.module('node:fs/promises', () => real)
  rmSync(projectRoot, { recursive: true, force: true })
})

test('saved twice at the same time: what was known of the first save isn’t taken for the second', async () => {
  const origin = 'http://localhost:4999'
  const code = 'function App() { jsxDEV("p", { lineNumber: 2 }) }'
  let served = ''
  /** The place the page's code gives, which is of the first save */
  const ask = async () => {
    const { line, approximate } = await placeNow(
      { file: 'App.jsx', line: 2, column: 3, approximate: false },
      { url: `${origin}/App.jsx`, line: 9, column: 1, functionName: 'App' },
      {
        projectRoot,
        origin,
        owner: 'App',
        builtFrom: async (_, build) => build.source === served && build.code === code,
      },
      { since: saved + 50, scripts: [], code, last: true, look: null, places: [], near: [] },
    )
    return `${line}${approximate ? '~' : ''}`
  }
  const first = 'function App() {\n  return <p>Hi</p>\n}\n'
  writeFileSync(file, first)
  served = first
  expect(await ask()).toBe('2')
  writeFileSync(file, `// new\n${first}`)
  expect(await ask()).toBe('2~')
  expect(sameTime).toHaveBeenCalledTimes(2)
})
