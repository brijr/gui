import { expect, test } from 'bun:test'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import packageJson from '../package.json'

// `bun install` only warns when a patch no longer fits the version that's installed, and what it
// did is gone: with an update of codex-acp, say, that Stop ends Codex's commands.
test('every patch is for the version Gui uses', async () => {
  const patched = Object.keys(packageJson.patchedDependencies)
  const installed = await Promise.all(
    patched.map(async (key) => {
      const name = key.slice(0, key.lastIndexOf('@'))
      const file = join(import.meta.dirname, '../node_modules', name, 'package.json')
      return `${name}@${JSON.parse(await readFile(file, 'utf8')).version}`
    }),
  )
  expect(installed).toEqual(patched)
})
