import { afterAll, expect, test } from 'bun:test'
import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

// The cases are in tests/fast/earlier-copy.ts, a test file of its own: to read them one by one,
// `bun test ./tests/fast/earlier-copy.ts`.
const home = mkdtempSync(join(tmpdir(), 'gui-earlier-copy-home-'))
afterAll(() => rmSync(home, { recursive: true, force: true }))

test('the copy Gui installed before its update works until the next one is in, with isolated stubs', async () => {
  const file = join(import.meta.dirname, 'fast', 'earlier-copy.ts')
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  const result = await promisify(execFile)(process.execPath, ['test', file], { env }).catch(
    (error: { stdout: string; stderr: string }) => error,
  )
  // The whole report, so a failure in there is shown here.
  const report = `${result.stdout}${result.stderr}`
  expect(report).toContain('\n 0 fail\n')
  expect(report).toMatch(/\n \d+ pass\n/)
  expect(report).not.toContain(' skip\n')
}, 60_000)
