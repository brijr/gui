import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { app } from 'electron'
import { IS_WINDOWS } from '../shared/platform'

/**
 * The Node.js Gui downloads for Macs that have none (see node-runtime.ts): the official
 * LTS build from nodejs.org, pinned to these SHA-256 sums from its SHASUMS256.txt. Bump the
 * version and every sum together.
 */
export const NODE = {
  version: '24.24.0',
  sha256: {
    'darwin-arm64': 'b44dda7ea8b483f634fc68905757ce3f75f20a52467d748a12dfc364eb605960',
    'darwin-x64': '9f749d88dc6e897408052afabe47634f9543b3f79a1e019324cbc8adba4c4862',
    'linux-arm64': '1d72b6c0f94bed300f455af7a57c373b1b899cf6768c51176b336a200db5de31',
    'linux-x64': 'e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17',
    // node-v…-win-arm64.zip and node-v…-win-x64.zip
    'win32-arm64': 'e182bd1026a6811c5ef22d8380dcc0bbb78006f752ee911f830f9b418e0da22f',
    'win32-x64': '97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc',
  } as Record<string, string>,
}

/**
 * The folder for `version` of a program Gui downloads. Windows on ARM also runs programs for x64,
 * slowly: whoever had the x64 Gui there has those, under the version alone. Gui for ARM gives its
 * own another name, so it never takes one for the other.
 */
export const folderFor = (version: string, platform = process.platform, arch = process.arch) =>
  platform === 'win32' && arch === 'arm64' && !version.endsWith('-arm64')
    ? `${version}-arm64`
    : version

/** The folder of the pinned Node.js in `nodeRoot`. */
export const nodeFolder = folderFor(NODE.version)

/** Where Gui keeps its Node.js: one folder per version, of which only the pinned one stays. */
export const nodeRoot = () => join(app.getPath('userData'), 'runtimes', 'node')

/**
 * The folder with Gui's `node`, `npm` and `npx`, installed or not: `bin` in the Mac and
 * Linux builds, the top folder in the Windows one (`node.exe`, `npm.cmd`, `npx.cmd`).
 */
export const nodeBinDir = () =>
  IS_WINDOWS ? join(nodeRoot(), nodeFolder) : join(nodeRoot(), nodeFolder, 'bin')

/** Gui's `node`, installed or not. */
export const nodeExecutable = () => join(nodeBinDir(), IS_WINDOWS ? 'node.exe' : 'node')

/** Windows on ARM: Gui's Node.js for ARM is there, where the x64 Gui's may have been before. */
export const hasArmNode = () => nodeFolder !== NODE.version && existsSync(nodeExecutable())
