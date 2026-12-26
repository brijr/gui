import { afterAll, expect, mock, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Arch } from 'app-builder-lib'
import { agentBinaries } from '../scripts/agent-binaries'
import { folderFor, NODE, nodeExecutable } from '../src/main/node-paths'
import { dependencyStamp } from '../src/main/setup'
import { ELECTRON_EXPORTS } from './electron-stand-in'

const userData = mkdtempSync(join(tmpdir(), 'gui-arm-data-'))
mock.module('electron', () => ({
  ...ELECTRON_EXPORTS,
  app: { ...ELECTRON_EXPORTS.app, getPath: () => userData },
}))
afterAll(() => rmSync(userData, { recursive: true, force: true }))

const beforePack = createRequire(import.meta.url)('../scripts/before-pack.cjs') as {
  (context: object): Promise<void>
  windowsFilesForArch: (files: unknown[], arch: number) => unknown[]
}
const { windowsFilesForArch } = beforePack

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

test('the package for one processor leaves out what is for the other, whichever came before', () => {
  const base = ['package.json', '!**/node_modules/@expo/serve-sim/**']
  const without = (arch: string) => [
    ...base,
    `!**/node_modules/node-pty/prebuilds/win32-${arch}{,/**}`,
    `!**/node_modules/sherpa-onnx-win-${arch}/**`,
  ]
  const arm = windowsFilesForArch(base, Arch.arm64)
  expect(arm).toEqual(without('x64'))
  expect(windowsFilesForArch(arm, Arch.x64)).toEqual(without('arm64'))
  expect(() => windowsFilesForArch(base, Arch.universal)).toThrow()
})

// On Windows, where beforePack also finds node-pty's fix in place.
test.skipIf(process.platform !== 'win32')(
  'programs for ARM are compressed in a way the installer can unpack, and x64 stays as it was',
  async () => {
    const before = process.env.ELECTRON_BUILDER_7Z_FILTER
    const packed = async (arch: number): Promise<string | undefined> => {
      delete process.env.ELECTRON_BUILDER_7Z_FILTER
      const packager = { platformSpecificBuildOptions: { files: [] } }
      await beforePack({ electronPlatformName: 'win32', arch, packager })
      return process.env.ELECTRON_BUILDER_7Z_FILTER
    }
    try {
      expect(await packed(Arch.arm64)).toBe('BCJ')
      expect(await packed(Arch.x64)).toBeUndefined()
    } finally {
      if (before === undefined) delete process.env.ELECTRON_BUILDER_7Z_FILTER
      else process.env.ELECTRON_BUILDER_7Z_FILTER = before
    }
  },
)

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
      rmSync(project, { recursive: true, force: true })
    }
  },
)
