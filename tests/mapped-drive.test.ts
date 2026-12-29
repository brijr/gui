import { expect, test } from 'bun:test'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'

// The cases are in tests/fast/mapped-drive.ts, which tells Gui it's on Windows. What it loads
// keeps that for good, so it has a process of its own. To read them one by one:
// `bun test ./tests/fast/mapped-drive.ts`.
test('a project on a mapped network drive starts under its letter, with isolated stubs', async () => {
  const file = join(import.meta.dirname, 'fast', 'mapped-drive.ts')
  const result = await promisify(execFile)(process.execPath, ['test', file]).catch(
    (error: { stdout: string; stderr: string }) => error,
  )
  // The whole report, so a failure in there is shown here.
  const report = `${result.stdout}${result.stderr}`
  expect(report).toContain('\n 0 fail\n')
  // On real Windows, the others would ask its own drives.
  expect(report).toContain(process.platform === 'win32' ? '\n 5 pass\n' : '\n 15 pass\n')
}, 30_000)
