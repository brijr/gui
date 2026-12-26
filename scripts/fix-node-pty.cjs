// node-pty 1.1.0 can take all of Gui down on Windows when two terminals or commands end at the
// same moment: each leaves node-pty's list of them on a thread of its own, with no lock. That is
// fixed only in its 1.2.0 betas (microsoft/node-pty#922), which also change how terminals start
// on every system. So Gui keeps 1.1.0 and takes just the Windows library from the first version
// with the fix, which differs from its own in nothing else and is called the same way. After
// `bun install`, this puts it in place on Windows; before-pack.cjs checks that it's packaged.
const { copyFileSync, readFileSync } = require('node:fs')
const { join } = require('node:path')

const modules = join(__dirname, '..', 'node_modules')
/** The library for one processor, `arm64` or `x64`: as it's packaged, and with the fix */
const library = (from, arch) => join(modules, from, 'prebuilds', `win32-${arch}`, 'conpty.node')
const shipped = (arch) => library('node-pty', arch)
const fixed = (arch) => library('node-pty-windows-fix', arch)

/** Throws once node-pty is another version: then this may no longer fit, or be needed. */
function checkVersion() {
  const { version } = JSON.parse(readFileSync(join(modules, 'node-pty', 'package.json'), 'utf8'))
  if (version === '1.1.0') return
  throw new Error(
    `node-pty is ${version}, and scripts/fix-node-pty.cjs is for 1.1.0. If it has the fix of microsoft/node-pty#922, remove that script and node-pty-windows-fix.`,
  )
}

/** Throws unless the Windows library that will be packaged for `arch` is the one with the fix. */
function checkNodePty(arch) {
  checkVersion()
  if (!readFileSync(shipped(arch)).equals(readFileSync(fixed(arch)))) {
    throw new Error("node-pty's Windows library lacks its fix. Run `bun scripts/fix-node-pty.cjs`.")
  }
}

if (require.main === module && process.platform === 'win32') {
  checkVersion()
  for (const arch of ['arm64', 'x64']) copyFileSync(fixed(arch), shipped(arch))
}

module.exports = { checkNodePty }
