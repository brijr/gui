import { expect, test } from 'bun:test'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'

// The cases are in tests/fast/dead-page.ts, which tells Gui what system it's on. What it loads
// keeps that for good, so it has a process of its own. To read them one by one:
// `SYSTEM=linux bun test ./tests/fast/dead-page.ts`.
test.each([
  ['linux', 7],
  ['mac', 1],
  ['windows', 1],
])(
  'a page of Gui’s that froze or crashed on %s is ended, with isolated stubs',
  async (system, passed) => {
    const file = join(import.meta.dirname, 'fast', 'dead-page.ts')
    const result = await promisify(execFile)(process.execPath, ['test', file], {
      env: { ...process.env, SYSTEM: system },
    }).catch((error: { stdout: string; stderr: string }) => error)
    // The whole report, so a failure in there is shown here.
    const report = `${result.stdout}${result.stderr}`
    expect(report).toContain('\n 0 fail\n')
    expect(report).toContain(`\n ${passed} pass\n`)
  },
  20_000,
)
