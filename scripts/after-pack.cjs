// Runs on the packed app folder, before the .deb and the AppImage are made from it.
const { chmodSync, lstatSync, readdirSync } = require('node:fs')
const { join } = require('node:path')

const OTHERS_WRITE = 0o022

/**
 * Leaves only the owner able to write to `path` and everything in it. electron-builder unpacks
 * Electron with files anyone may write to (0777), and a .deb installs them that way in /opt:
 * every account on the computer could then replace the program the others start. Exported for
 * unit testing.
 * @param {string} path
 */
function onlyOwnerWrites(path) {
  const entry = lstatSync(path)
  // A link has no permissions of its own, and what it points to may not be Gui's.
  if (entry.isSymbolicLink()) return
  if (entry.mode & OTHERS_WRITE) chmodSync(path, entry.mode & 0o7777 & ~OTHERS_WRITE)
  if (entry.isDirectory()) for (const name of readdirSync(path)) onlyOwnerWrites(join(path, name))
}

/** @param {{ electronPlatformName: string, appOutDir: string }} context */
async function afterPack(context) {
  if (context.electronPlatformName === 'linux') onlyOwnerWrites(context.appOutDir)
}

module.exports = afterPack
module.exports.default = afterPack
module.exports.onlyOwnerWrites = onlyOwnerWrites
