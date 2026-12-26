import { expect, test } from 'bun:test'
import { createRequire } from 'node:module'

const { checkNodePty } = createRequire(import.meta.url)('../scripts/fix-node-pty.cjs') as {
  checkNodePty: (arch: string) => void
}

test.skipIf(process.platform !== 'win32')(
  'on Windows, node-pty is the one that survives terminals ending together',
  () => {
    for (const arch of ['arm64', 'x64']) expect(() => checkNodePty(arch)).not.toThrow()
  },
)
