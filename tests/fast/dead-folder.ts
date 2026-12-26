// Isolated process: the real lookups, on a PATH with a folder whose disk doesn't answer.
import { mock } from 'bun:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as promises from 'node:fs/promises'
import * as os from 'node:os'
import { delimiter, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { ELECTRON_EXPORTS } from '../electron-stand-in'

const native = { ...promises }
const nativeSync = { ...fs }
const windows = process.platform === 'win32'
const root = await native.mkdtemp(join(os.tmpdir(), 'gui-dead-folder-'))
const dead = join(root, 'share', 'bin')
const bin = join(root, 'bin')
/** On a disk that takes 1.3 s for everything */
const slow = join(root, 'slow')
/** Where Android Studio puts its tools, once it's installed */
const sdk = join(root, 'sdk')
const exe = windows ? '.exe' : ''
await native.mkdir(bin)
await native.mkdir(slow)
await native.writeFile(join(slow, `late${exe}`), '#!/bin/sh\n', { mode: 0o755 })
for (const tool of ['git', 'amp']) {
  await native.writeFile(join(bin, `${tool}${exe}`), '#!/bin/sh\n', { mode: 0o755 })
}

/** Lookups in the dead folder that hold a file thread, and those that held the main one. */
let holding = 0
let onMain = 0
const isDead = (path: unknown) => String(path).startsWith(dead)
const hang = () => {
  holding++
  return new Promise<never>(() => {})
}
const late = (path: unknown) => sleep(String(path).startsWith(slow) ? 1300 : 0)
mock.module('node:fs/promises', () => ({
  ...native,
  stat: ((path, options) =>
    isDead(path)
      ? hang()
      : late(path).then(() => native.stat(path, options))) as typeof native.stat,
  access: ((path, mode) =>
    isDead(path) ? hang() : native.access(path, mode)) as typeof native.access,
}))
/** The thread that reads a slow folder, which holds none of Node's own. */
mock.module('../../src/main/background-worker', () => ({
  BackgroundWorker: class {
    run = (path: string) =>
      isDead(path) ? new Promise(() => {}) : late(path).then(() => native.readdir(path))
  },
}))
mock.module('node:fs', () => ({
  ...nativeSync,
  existsSync: (path: fs.PathLike) => {
    if (isDead(path)) onMain++
    return nativeSync.existsSync(path)
  },
}))
// The computer it runs on may have Android Studio in its own home folder.
const nativeOs = { ...os }
mock.module('node:os', () => ({ ...nativeOs, homedir: () => root }))
mock.module('electron', () => ({
  ...ELECTRON_EXPORTS,
  app: { ...ELECTRON_EXPORTS.app, getPath: () => root },
}))
const PATH = [dead, bin].join(delimiter)
// Gui's own environment and the login shell's, which GUI_PATH stands in for.
process.env.PATH = PATH
process.env.GUI_PATH = PATH
process.env.ANDROID_HOME = sdk
delete process.env.ANDROID_SDK_ROOT
process.env.HOME = root
process.env.USERPROFILE = root
process.env.LOCALAPPDATA = root
if (!windows) process.env.SHELL = '/bin/sh'

try {
  const { deviceUnavailable, lookForDevices } = await import('../../src/main/device/registry')
  const { findAgentCommand, findExecutable, findGit } = await import('../../src/main/executables')

  // Every window, menu and tab asks this as it's made.
  const first = deviceUnavailable('android')
  assert.equal(onMain, 0, 'the main thread waited on the dead folder')
  assert.match(String(first), /still looking/)
  const looked = lookForDevices()
  // The list of agents is there without the dead folder's.
  const { listAgents } = await import('../../src/main/agents')
  const started = performance.now()
  const listed = listAgents().then(() => performance.now() - started)

  const within = <T>(ms: number, promise: Promise<T>) =>
    Promise.race([
      promise,
      sleep(ms).then(() => assert.fail(`not found within ${ms} ms, ${holding} threads held`)),
    ])
  const [git, amp] = await within(
    4000,
    Promise.all([
      findGit({ PATH }),
      findAgentCommand('amp', undefined, PATH),
      ...Array.from({ length: 18 }, (_, i) => findExecutable(`none-${i}`, PATH, { wait: false })),
    ]),
  )
  assert.equal(git, join(bin, `git${exe}`))
  assert.equal(amp?.path, join(bin, `amp${exe}`))
  assert.equal(holding, 1, 'one lookup waits on the dead folder, however many there are')

  assert.ok((await within(4000, listed)) < 3000, 'the agents’ list waited for the dead folder')

  await within(12_000, looked)
  assert.equal(onMain, 0)
  // It may be in the folder that hasn't answered: never "not installed".
  assert.match(String(deviceUnavailable('android')), /still looking/)

  // Android Studio is installed: noticed at the next look, which the dead folder doesn't hold up.
  const emulator = join(sdk, 'emulator')
  await native.mkdir(emulator, { recursive: true })
  await native.writeFile(join(emulator, `emulator${exe}`), '#!/bin/sh\n', { mode: 0o755 })
  assert.equal(await within(1000, lookForDevices()), true)
  assert.equal(deviceUnavailable('android'), null)
  assert.equal(await lookForDevices(), false, 'found once, and kept')
  assert.equal(holding, 1)

  // A command on a slow disk: what can't do without it gets it all the same.
  const both = [slow, bin].join(delimiter)
  assert.equal(await findExecutable('late', both, { wait: false }), null)
  assert.equal(await within(6000, findExecutable('late', both)), join(slow, `late${exe}`))
  console.log('dead folder: ok')
} finally {
  await native.rm(root, { recursive: true, force: true })
}
process.exit(0)
