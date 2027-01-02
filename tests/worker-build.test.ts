import { expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const main = join(import.meta.dirname, '../src/main')

// A thread the build leaves out fails only in the built app, and then whatever it's for never
// happens: every text typed over in the page would go to the agent.
test('the build has every thread that main starts', () => {
  const built = readFileSync(join(main, '../../electron.vite.config.ts'), 'utf8')
  const started = new Set(
    readdirSync(main, { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.ts'))
      .flatMap((file) => [
        ...readFileSync(join(main, file), 'utf8').matchAll(/'(?:\.\/)?([\w-]+-worker)\.js'/g),
      ])
      .map(([, name]) => name),
  )
  expect(started).toContain('overwrite-worker')
  for (const name of started) expect(built).toContain(`'${name}': resolve('src/main/${name}.ts')`)
})
