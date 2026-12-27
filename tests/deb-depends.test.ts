import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
// What electron-builder reads its settings with, and the file that has its own list.
const target = resolve(root, 'node_modules/app-builder-lib/out/targets/FpmTarget.js')
const builder = createRequire(target)
const yaml = builder('js-yaml') as { load(text: string): unknown }
const { default: FpmTarget } = builder(target) as {
  default: { prototype: { getDefaultDepends(target: string): string[] } }
}

test('the .deb asks for all that electron-builder would, and the two libraries it leaves out', () => {
  const settings = yaml.load(readFileSync(resolve(root, 'electron-builder.yml'), 'utf8')) as {
    deb: { depends: string[] }
  }
  expect(settings.deb.depends).toEqual([
    ...FpmTarget.prototype.getDefaultDepends('deb'),
    'libgbm1',
    // This order: on Ubuntu 24.04, apt can answer libasound2 with a package Gui can't use.
    'libasound2t64 | libasound2',
  ])
})
