import { expect, test } from 'bun:test'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const script = join(import.meta.dirname, 'fast', 'clone-cancel.ts')

// It looks for what's left running with `ps`, and has git run shell scripts. On Windows,
// scripts/windows-checks.ts stops a copy.
test.skipIf(process.platform === 'win32')(
  'a copy from GitHub stops at once wherever it is, and removes only the folder it made',
  async () => {
    const parts = ['typed', 'own', 'folders', 'writing', 'typed-race', 'own-race']
    const said = await Promise.all(parts.map((part) => run(process.execPath, [script, part])))
    for (const { stdout } of said) expect(stdout).toContain('Copies stop, and leave nothing.')
  },
  60_000,
)
