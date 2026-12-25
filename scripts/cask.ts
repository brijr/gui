import { readFileSync, writeFileSync } from 'node:fs'

export interface CaskRelease {
  version: string
  arm64Sha: string
  x64Sha: string
}

const SHA256 = /^[0-9a-f]{64}$/

/**
 * Updates `Casks/gui.rb` for a dual-arch macOS release (Apple Silicon `arm64` + Intel `x64`).
 * Also migrates the older single-arch `arm64` cask layout on the first Intel-capable release.
 */
export function updateCask(source: string, { version, arm64Sha, x64Sha }: CaskRelease): string {
  if (!version.trim()) throw new Error('Cask version is empty.')
  if (!SHA256.test(arm64Sha)) throw new Error(`Invalid arm64 sha256: ${arm64Sha}`)
  if (!SHA256.test(x64Sha)) throw new Error(`Invalid x64 sha256: ${x64Sha}`)

  let next = source
  if (!/^ {2}arch arm: "arm64", intel: "x64"$/m.test(next)) {
    next = next.replace(/^(cask "gui" do\n)/m, '$1  arch arm: "arm64", intel: "x64"\n\n')
  }
  next = next.replace(/^ {2}version ".*"$/m, `  version "${version}"`)

  const shaBlock = `  sha256 arm:   "${arm64Sha}",\n         intel: "${x64Sha}"`
  if (/^ {2}sha256 arm:[^\n]*\n\s+intel:[^\n]*$/m.test(next)) {
    next = next.replace(/^ {2}sha256 arm:[^\n]*\n\s+intel:[^\n]*$/m, shaBlock)
  } else if (/^ {2}sha256 ".*"$/m.test(next)) {
    next = next.replace(/^ {2}sha256 ".*"$/m, shaBlock)
  } else {
    throw new Error('Could not find a sha256 stanza in Casks/gui.rb.')
  }

  next = next.replace(
    /^ {2}url "https:\/\/usegui\.com\/releases\/Gui-#\{version\}-arm64\.dmg"$/m,
    '  url "https://usegui.com/releases/Gui-#{version}-#{arch}.dmg"',
  )
  next = next.replace(/^ {2}depends_on arch: :arm64\n/m, '')

  for (const required of [
    '  arch arm: "arm64", intel: "x64"',
    `  version "${version}"`,
    `  sha256 arm:   "${arm64Sha}",`,
    `         intel: "${x64Sha}"`,
    '  url "https://usegui.com/releases/Gui-#{version}-#{arch}.dmg"',
  ]) {
    if (!next.includes(required)) {
      throw new Error(`Updated Casks/gui.rb is missing expected line: ${required}`)
    }
  }
  if (/^ {2}depends_on arch: :arm64$/m.test(next)) {
    throw new Error('Updated Casks/gui.rb still restricts depends_on arch: :arm64.')
  }
  return next
}

if (import.meta.main) {
  const [inputPath, outputPath, version, arm64Sha, x64Sha] = process.argv.slice(2)
  if (!inputPath || !outputPath || !version || !arm64Sha || !x64Sha) {
    console.error('usage: bun scripts/cask.ts <in> <out> <version> <arm64-sha256> <x64-sha256>')
    process.exit(2)
  }
  const updated = updateCask(readFileSync(inputPath, 'utf8'), { version, arm64Sha, x64Sha })
  writeFileSync(outputPath, updated)
}
