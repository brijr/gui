// Per-architecture macOS and Windows file exclusions that electron-builder.yml cannot express with
// one list. Runs before copyAppFiles / ASAR creation (PlatformPackager.doPack), so excluded files
// never enter app.asar or app.asar.unpacked. For Windows, it also checks node-pty's fix, and picks
// how programs for ARM are compressed.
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

/** The Windows `files` patterns that leave out what is for the processor `arch` ('arm64' or 'x64') */
const windowsOnly = (arch) => [
  `!**/node_modules/node-pty/prebuilds/win32-${arch}{,/**}`,
  `!**/node_modules/sherpa-onnx-win-${arch}/**`,
]

/**
 * The same for Windows. Exported for unit testing.
 * @param {Array<string | Record<string, unknown>>} files
 * @param {number} arch
 */
function windowsFilesForArch(files, arch) {
  if (arch !== Arch.arm64 && arch !== Arch.x64)
    throw new Error(`Gui isn't for ${Arch[arch]} Windows.`)
  const managed = new Set([...windowsOnly('arm64'), ...windowsOnly('x64')])
  const base = files.filter((entry) => typeof entry !== 'string' || !managed.has(entry))
  return [...base, ...windowsOnly(arch === Arch.arm64 ? 'x64' : 'arm64')]
}

/** @param {{ electronPlatformName: string, arch: number, packager: { platformSpecificBuildOptions: { files?: Array<string | Record<string, unknown>> } } }} context */
async function beforePack(context) {
  const windows = context.electronPlatformName === 'win32'
  if (windows) checkNodePty(Arch[context.arch])
  // electron-builder's 7-Zip compresses programs for ARM with a filter that the unpacker in the
  // installer is too old for: it leaves those files out, Gui.exe too, and the installer still says
  // it went well. BCJ is one it knows.
  if (windows && context.arch === Arch.arm64) process.env.ELECTRON_BUILDER_7Z_FILTER = 'BCJ'
  if (!windows && context.electronPlatformName !== 'darwin') return
  const opts = context.packager.platformSpecificBuildOptions
  const current = Array.isArray(opts.files) ? opts.files : opts.files ? [opts.files] : []
  opts.files = (windows ? windowsFilesForArch : macFilesForArch)(current, context.arch)
}

module.exports = beforePack
module.exports.default = beforePack
module.exports.macFilesForArch = macFilesForArch
module.exports.windowsFilesForArch = windowsFilesForArch
