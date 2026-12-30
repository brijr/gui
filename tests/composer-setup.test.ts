import { expect, test } from 'bun:test'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'

// The cases are in tests/fast/composer-setup.tsx, a test file of its own: to read them one by
// one, `bun test ./tests/fast/composer-setup.tsx`.
test('the message box while its agent is being set up, with a stand-in page', async () => {
  const file = join(import.meta.dirname, 'fast', 'composer-setup.tsx')
  const result = await promisify(execFile)(process.execPath, ['test', file]).catch(
    (error: { stdout: string; stderr: string }) => error,
  )
  // The whole report, so a failure in there is shown here.
  const report = `${result.stdout}${result.stderr}`
  expect(report).toContain('\n 0 fail\n')
  expect(report).toContain('\n 2 pass\n')
}, 20_000)
