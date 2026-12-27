import { expect, mock, test } from 'bun:test'
import { readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { ELECTRON_EXPORTS } from '../electron-stand-in'

// Isolated process, run by tests/startup.test.ts: what loading Gui's main process does by itself,
// before index.ts has set anything up.

const root = resolve(import.meta.dirname, '../..')
const main = join(root, 'src/main')

test('no module reads the user’s data as it loads: its folder is set only after that', async () => {
  const read: string[] = []
  let loading = ''
  mock.module('electron', () => ({
    ...ELECTRON_EXPORTS,
    app: {
      ...ELECTRON_EXPORTS.app,
      getPath: (name: string) => {
        read.push(`${loading} (${name})`)
        return join(tmpdir(), 'gui-not-set-yet')
      },
    },
  }))
  // index.ts is the app itself, and a worker is a program of its own.
  const modules = readdirSync(main).filter(
    (file) => file.endsWith('.ts') && file !== 'index.ts' && !/-worker\.ts$/.test(file),
  )
  for (loading of modules) await import(join(main, loading))
  expect(modules.length).toBeGreaterThan(100)
  expect(read).toEqual([])
})

test('the first window doesn’t wait for the agents’ tool server to load', async () => {
  const transpiler = new Bun.Transpiler({ loader: 'ts' })
  const via = new Map<string, string | null>([[join(main, 'index.ts'), null]])
  const slow: string[] = []
  // Types alone load nothing, and `import()` waits until it's asked for.
  for (const [file] of via)
    for (const { path, kind } of transpiler.scanImports(await Bun.file(file).text())) {
      if (kind !== 'import-statement') continue
      if (path.startsWith('@modelcontextprotocol/'))
        slow.push(`${relative(root, file)} loads ${path}`)
      if (!path.startsWith('.') || path.includes('?')) continue
      const found = Bun.resolveSync(path, resolve(file, '..'))
      if (/\.tsx?$/.test(found) && !via.has(found)) via.set(found, file)
    }
  expect(via.size).toBeGreaterThan(100)
  expect(slow).toEqual([])
})
