// Per-architecture macOS file exclusions that electron-builder.yml cannot express with one list.
// Runs before copyAppFiles / ASAR creation (PlatformPackager.doPack), so excluded files never
// enter app.asar or app.asar.unpacked. For Windows, it checks node-pty's fix instead.
const { Arch } = require('app-builder-lib')
const { checkNodePty } = require('./fix-node-pty.cjs')

const MANAGED = new Set([
  '!**/node_modules/node-pty/prebuilds/darwin-arm64{,/**}',
  '!**/node_modules/node-pty/prebuilds/darwin-x64{,/**}',
  '!**/node_modules/@expo/serve-sim/**',
])

/**
 * Computes the macOS `files` patterns for one target architecture from the base list in
 * electron-builder.yml. Exported for unit testing.
 * @param {Array<string | Record<string, unknown>>} files
 * @param {number} arch
 */
function macFilesForArch(files, arch) {
  const base = files.filter((entry) => typeof entry !== 'string' || !MANAGED.has(entry))
  if (arch === Arch.arm64) {
    return [...base, '!**/node_modules/node-pty/prebuilds/darwin-x64{,/**}']
  }
  if (arch === Arch.x64) {
    return [
      ...base,
      '!**/node_modules/node-pty/prebuilds/darwin-arm64{,/**}',
      '!**/node_modules/@expo/serve-sim/**',
    ]
  }
  return base
}

/** @param {{ electronPlatformName: string, arch: number, packager: { platformSpecificBuildOptions: { files?: Array<string | Record<string, unknown>> } } }} context */
async function beforePack(context) {
  if (context.electronPlatformName === 'win32') checkNodePty()
  if (context.electronPlatformName !== 'darwin') return
  const opts = context.packager.platformSpecificBuildOptions
  const current = Array.isArray(opts.files) ? opts.files : opts.files ? [opts.files] : []
  opts.files = macFilesForArch(current, context.arch)
}

module.exports = beforePack
module.exports.default = beforePack
module.exports.macFilesForArch = macFilesForArch
