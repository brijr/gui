import { describe, expect, test } from 'bun:test'
import { createRequire } from 'node:module'
import { Arch } from 'app-builder-lib'
import { updateCask } from '../scripts/cask'

const require = createRequire(import.meta.url)
const { macFilesForArch } = require('../scripts/before-pack.cjs') as {
  macFilesForArch: (files: Array<string | Record<string, unknown>>, arch: number) => unknown[]
}
const { MacUpdater } = require('electron-updater/out/MacUpdater') as {
  MacUpdater: {
    filterFilesForArch: <T extends { url: URL; info: { url?: string } }>(
      files: T[],
      isArm64Mac: boolean,
    ) => T[]
  }
}
const { findFile } = require('electron-updater/out/providers/Provider') as {
  findFile: <T extends { url: URL; info: { url?: string } }>(
    files: T[],
    extension: string,
    not?: string[],
  ) => T | null
}

describe('macFilesForArch (scripts/before-pack.cjs)', () => {
  const base = ['package.json', '!**/node_modules/node-pty/prebuilds/win32-x64{,/**}']

  test('arm64 drops darwin-x64 node-pty and keeps @expo/serve-sim', () => {
    const files = macFilesForArch(base, Arch.arm64)
    expect(files).toContain('!**/node_modules/node-pty/prebuilds/darwin-x64{,/**}')
    expect(files).not.toContain('!**/node_modules/node-pty/prebuilds/darwin-arm64{,/**}')
    expect(files).not.toContain('!**/node_modules/@expo/serve-sim/**')
  })

  test('x64 drops darwin-arm64 node-pty and arm64-only @expo/serve-sim', () => {
    const files = macFilesForArch(base, Arch.x64)
    expect(files).toContain('!**/node_modules/node-pty/prebuilds/darwin-arm64{,/**}')
    expect(files).toContain('!**/node_modules/@expo/serve-sim/**')
    expect(files).not.toContain('!**/node_modules/node-pty/prebuilds/darwin-x64{,/**}')
  })

  test('sequential runs across arches do not leak earlier exclusions', () => {
    const afterX64 = macFilesForArch(base, Arch.x64) as Array<string | Record<string, unknown>>
    const afterArm64 = macFilesForArch(afterX64, Arch.arm64)
    expect(afterArm64).toEqual(macFilesForArch(base, Arch.arm64))
    const backToX64 = macFilesForArch(
      afterArm64 as Array<string | Record<string, unknown>>,
      Arch.x64,
    )
    expect(backToX64).toEqual(afterX64)
  })
})

describe('MacUpdater arch selection on dual-arch mac update feed', () => {
  // Matches the exact order electron-builder writes into alpha-mac.yml / latest-mac.yml:
  // Arch.x64 (1) precedes Arch.arm64 (3), so x64 is listed first.
  const dualArchFiles = [
    'Gui-0.1.0-alpha.48-x64.zip',
    'Gui-0.1.0-alpha.48-arm64.zip',
    'Gui-0.1.0-alpha.48-x64.dmg',
    'Gui-0.1.0-alpha.48-arm64.dmg',
  ].map((name) => ({
    url: new URL(`https://usegui.com/releases/${name}`),
    info: { url: name, sha512: 'abc', size: 100 },
  }))

  test('existing Apple Silicon installs pick the arm64 zip even when x64 is listed first', () => {
    const filtered = MacUpdater.filterFilesForArch(dualArchFiles, true)
    const zip = findFile(filtered, 'zip', ['pkg', 'dmg'])
    expect(zip?.info.url).toBe('Gui-0.1.0-alpha.48-arm64.zip')
  })

  test('Intel Mac installs pick the x64 zip', () => {
    const filtered = MacUpdater.filterFilesForArch(dualArchFiles, false)
    const zip = findFile(filtered, 'zip', ['pkg', 'dmg'])
    expect(zip?.info.url).toBe('Gui-0.1.0-alpha.48-x64.zip')
  })
})

describe('updateCask (scripts/cask.ts)', () => {
  const armSha = 'a'.repeat(64)
  const x64Sha = 'b'.repeat(64)
  const armSha2 = 'c'.repeat(64)
  const x64Sha2 = 'd'.repeat(64)

  const legacyCask = `cask "gui" do
  version "0.1.0-alpha.47"
  sha256 "6cbfe07907d99eb31953a6c1fbf738681f5cee00d2b06c317582ade1111027d4"

  url "https://usegui.com/releases/Gui-#{version}-arm64.dmg"
  name "Gui"
  desc "Design real interfaces with AI coding agents"
  homepage "https://usegui.com/"

  auto_updates true
  depends_on arch: :arm64
  depends_on macos: :ventura

  app "Gui.app"
end
`

  test('migrates single-arch arm64 cask to dual-arch arm + intel', () => {
    const migrated = updateCask(legacyCask, {
      version: '0.1.0-alpha.48',
      arm64Sha: armSha,
      x64Sha,
    })
    expect(migrated).toContain('  arch arm: "arm64", intel: "x64"\n')
    expect(migrated).toContain('  version "0.1.0-alpha.48"\n')
    expect(migrated).toContain(`  sha256 arm:   "${armSha}",\n         intel: "${x64Sha}"\n`)
    expect(migrated).toContain('  url "https://usegui.com/releases/Gui-#{version}-#{arch}.dmg"\n')
    expect(migrated).not.toContain('depends_on arch: :arm64')
    expect(migrated).toContain('  depends_on macos: :ventura\n')

    const next = updateCask(migrated, {
      version: '0.1.0-alpha.49',
      arm64Sha: armSha2,
      x64Sha: x64Sha2,
    })
    expect(next).toContain('  version "0.1.0-alpha.49"\n')
    expect(next).toContain(`  sha256 arm:   "${armSha2}",\n         intel: "${x64Sha2}"\n`)
    expect(next.match(/arch arm: "arm64", intel: "x64"/g)).toHaveLength(1)
  })
})
