import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { agentBinaries } from '../scripts/agent-binaries'
import { folderFor, NODE, nodeExecutable } from '../src/main/node-paths'
import { dependencyStamp } from '../src/main/setup'

test('Gui for Windows on ARM keeps its programs apart from what an x64 Gui left there', () => {
  expect(folderFor('24.21.0', 'win32', 'arm64')).toBe('24.21.0-arm64')
  expect(folderFor('0.166.0-win32-arm64', 'win32', 'arm64')).toBe('0.166.0-win32-arm64')
  // Everybody else's folders stay where they are.
  expect(folderFor('24.21.0', 'win32', 'x64')).toBe('24.21.0')
  expect(folderFor('24.21.0', 'darwin', 'arm64')).toBe('24.21.0')
  expect(folderFor('24.21.0', 'linux', 'arm64')).toBe('24.21.0')
})

test('Node.js, Claude Code and Codex for Windows come for ARM and for x64', () => {
  const { claude, codex } = agentBinaries(join(import.meta.dirname, '..'))
  for (const arch of ['arm64', 'x64']) {
    expect(NODE.sha256[`win32-${arch}`]).toMatch(/^[0-9a-f]{64}$/)
    expect(claude[`win32-${arch}`].package).toBe(`@anthropic-ai/claude-agent-sdk-win32-${arch}`)
    expect(codex[`win32-${arch}`].version).toEndWith(`-win32-${arch}`)
  }
  expect(codex['win32-arm64'].bin).toBe('vendor/aarch64-pc-windows-msvc/bin/codex.exe')
})

test.skipIf(process.platform !== 'win32' || process.arch !== 'arm64')(
  "on ARM, a project's packages are installed again once Gui's Node.js for ARM is there",
  async () => {
    const project = mkdtempSync(join(tmpdir(), 'gui-arm-'))
    const node = nodeExecutable()
    try {
      const before = await dependencyStamp(project, {}, [])
      mkdirSync(dirname(node), { recursive: true })
      writeFileSync(node, '')
      expect(await dependencyStamp(project, {}, [])).not.toBe(before)
    } finally {
      rmSync(dirname(node), { recursive: true, force: true })
      rmSync(project, { recursive: true, force: true })
    }
  },
)
