import { expect, mock, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { parse } from '@babel/parser'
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

/** What a file loads as it loads. Types alone load nothing, and `import()` waits to be asked. */
function loads(file: string) {
  const { program } = parse(readFileSync(file, 'utf8'), {
    sourceType: 'module',
    plugins: ['typescript', 'jsx'],
  })
  return program.body.flatMap((node) => {
    if (node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration')
      return node.source && node.exportKind !== 'type' ? [node.source.value] : []
    if (node.type !== 'ImportDeclaration' || node.importKind === 'type') return []
    const types = node.specifiers.filter((one) => 'importKind' in one && one.importKind === 'type')
    return types.length && types.length === node.specifiers.length ? [] : [node.source.value]
  })
}

test('the first window doesn’t wait for the agents’ tool server to load', () => {
  const via = new Set([join(main, 'index.ts')])
  const slow: string[] = []
  for (const file of via)
    for (const path of loads(file)) {
      if (path.startsWith('@modelcontextprotocol/'))
        slow.push(`${relative(root, file)} loads ${path}`)
      if (!path.startsWith('.')) continue
      const at = resolve(file, '..', path)
      const found = [`${at}.ts`, `${at}.tsx`, `${at}/index.ts`].find((one) => existsSync(one))
      if (found) via.add(found)
    }
  expect(via.size).toBeGreaterThan(100)
  expect(slow).toEqual([])
})
