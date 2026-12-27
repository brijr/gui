import { expect, test } from 'bun:test'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'

// Each file's cases need a process of their own, with their own stand-ins for Electron. To read
// them one by one: `bun test ./tests/fast/imports.ts`.
for (const [name, says] of [
  ['imports', 'loading the main process reads and starts nothing early'],
  ['notices', 'a Windows notification stays held once its banner has gone'],
  ['schemes', 'a clip with captions can play in the chat'],
  ['usage-quit', 'usage data makes no ID unasked, and never holds up an update'],
] as const)
  test(says, async () => {
    const file = join(import.meta.dirname, 'fast', `${name}.ts`)
    const result = await promisify(execFile)(process.execPath, ['test', file]).catch(
      (error: { stdout: string; stderr: string }) => error,
    )
    // The whole report, so a failure in there is shown here.
    const report = `${result.stdout}${result.stderr}`
    expect(report).toContain('\n 0 fail\n')
    expect(report).toMatch(/\n \d+ pass\n/)
  }, 30_000)
