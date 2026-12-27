import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { nextBasePath } from '../src/main/next-base-path'

let folder = ''
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'gui-next-'))
})
afterEach(() => rmSync(folder, { recursive: true, force: true }))

async function path(text: string, name = 'next.config.js') {
  writeFileSync(join(folder, name), text)
  return nextBasePath(folder)
}

for (const [name, text] of Object.entries({
  'in a CommonJS config': "module.exports = {\n  reactStrictMode: true,\n  basePath: '/docs',\n}\n",
  'on one line': 'export default { basePath: "/docs", trailingSlash: true }',
  'with a quoted name': `export default {"basePath":"/docs"}`,
  'in a name of its own':
    'const basePath = `/docs`\nexport default { basePath, assetPrefix: basePath }',
  'inside a function': "export default (phase) => {\n  return withMDX({ basePath: '/docs' })\n}",
  'after a comment about another':
    "export default {\n  // basePath: '/old',\n  /* or\n   basePath: '/older' */\n  basePath: '/docs', // was '/old'\n}",
  'after an address, whose slashes are no comment':
    "export default { env: { API: 'https://a.example' }, basePath: '/docs' }",
  'beside redirects of its own':
    "export default {\n  redirects: async () => [{ source: '/x', destination: '/y', basePath: false }],\n  basePath: '/docs',\n}",
}))
  test(`the path is read ${name}`, async () => {
    expect(await path(text)).toBe('/docs')
  })

for (const [name, text] of Object.entries({
  'only in a comment': "export default {\n  // basePath: '/docs',\n}",
  'only in a comment of several lines': "/**\n * basePath: '/docs'\n */\nexport default {}",
  empty: "export default { basePath: '' }",
  'only for production': "export default { basePath: process.env.CI ? '/docs' : '' }",
  'put together': "export default { basePath: '/' + name }",
  'from the environment': 'export default { basePath: process.env.BASE_PATH }',
  "another setting's":
    "export default { myBasePath: '/docs', experimental: { x: my.basePath = '/a' } }",
  'an address elsewhere': "export default { basePath: '//evil.example' }",
}))
  test(`none is known when it’s ${name}`, async () => {
    expect(await path(text)).toBeNull()
  })

test('the config Next.js itself would take is the one that’s read', async () => {
  expect(await nextBasePath(folder)).toBeNull()
  expect(await path("export default { basePath: '/ts' }", 'next.config.ts')).toBe('/ts')
  expect(await path("export default { basePath: '/mjs' }", 'next.config.mjs')).toBe('/mjs')
  expect(await path('module.exports = {}')).toBeNull()
})
