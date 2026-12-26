import { afterAll, beforeAll, expect, mock, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NodeHttpExecutor } from 'builder-util'
import { followArmFeed } from '../src/main/windows-arm-updates'

mock.module('electron', () => ({
  app: new EventEmitter(),
  autoUpdater: new EventEmitter(),
  net: {},
  session: {},
}))
const { NsisUpdater } = await import('electron-updater')

const home = mkdtempSync(join(tmpdir(), 'gui-arm-update-'))
let asked: string[] = []
/** The version and the installer the feeds name */
let named = { version: '', installer: '' }
const server = createServer((req, res) => {
  asked.push(new URL(req.url ?? '', 'http://localhost').pathname)
  const { version, installer } = named
  res.end(
    `version: ${version}\nfiles:\n  - url: ${installer}\n    sha512: x\n    size: 1\npath: ${installer}\nsha512: x\n`,
  )
})
beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  // `channel` as electron-builder writes it into every copy.
  writeFileSync(
    join(home, 'app-update.yml'),
    `provider: generic\nurl: http://127.0.0.1:${port}\nchannel: alpha\nupdaterCacheDirName: gui-updater\n`,
  )
})
afterAll(() => {
  server.closeAllConnections()
  server.close()
  rmSync(home, { recursive: true, force: true })
})

/** What the real Windows updater of `version`, for ARM or x64, finds in the feed it reads */
async function check(version: string, arch: 'arm64' | 'x64') {
  const updater = new NsisUpdater(undefined, {
    version,
    name: 'gui',
    isPackaged: true,
    appUpdateConfigPath: join(home, 'app-update.yml'),
    userDataPath: home,
    baseCachePath: home,
    whenReady: async () => undefined,
    relaunch: () => undefined,
    quit: () => undefined,
    onQuit: () => undefined,
  } as never)
  // Feeds are named by the system: Windows', whatever the test runs on.
  Object.assign(updater, {
    httpExecutor: new NodeHttpExecutor(),
    _testOnlyOptions: { platform: 'win32' },
  })
  updater.logger = null
  updater.autoDownload = false
  if (arch === 'arm64') followArmFeed(updater, version)
  asked = []
  const result = await updater.checkForUpdates()
  return { asked, update: result?.isUpdateAvailable }
}

const setup = (version: string, arch: string) => ({
  version,
  installer: `Gui-${version}-${arch}-setup.exe`,
})

test('Gui for Windows on ARM reads the feed for ARM, and x64 the one it always read', async () => {
  named = setup('0.1.0-alpha.2', 'arm64')
  expect(await check('0.1.0-alpha.1', 'arm64')).toEqual({
    asked: ['/alpha-arm64.yml'],
    update: true,
  })
  named = setup('1.0.1', 'arm64')
  expect((await check('1.0.0', 'arm64')).asked).toEqual(['/latest-arm64.yml'])
  named = setup('0.1.0-alpha.2', 'x64')
  expect(await check('0.1.0-alpha.1', 'x64')).toEqual({ asked: ['/alpha.yml'], update: true })
})

test('it takes no older version, and no installer for x64', async () => {
  named = setup('0.1.0-alpha.1', 'arm64')
  expect((await check('0.1.0-alpha.2', 'arm64')).update).toBe(false)
  named = setup('0.1.0-alpha.3', 'x64')
  expect((await check('0.1.0-alpha.2', 'arm64')).update).toBe(false)
})

test("on ARM, the look at an update's signature names each command's module", () => {
  // patches/electron-updater@*.patch is for one version. Without it the look takes too long on
  // ARM, and an update signed by somebody else is installed.
  const file = 'electron-updater/out/windowsExecutableCodeSignatureVerifier.js'
  const code = readFileSync(join(import.meta.dirname, '../node_modules', file), 'utf8')
  const bare = code
    .replaceAll(/^\s*\/\/.*$/gm, '')
    .match(/(?<!inModule\("\w+"\)\})(Get-AuthenticodeSignature -|ConvertTo-Json (-|test))/g)
  expect(bare).toBeNull()
})
