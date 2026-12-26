import { afterEach, beforeEach, expect, mock, test } from 'bun:test'
import { createHash, randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { NodeHttpExecutor } from 'builder-util'
import { forgetBlockList } from '../src/main/update-block-list'

mock.module('electron', () => ({
  app: new EventEmitter(),
  autoUpdater: new EventEmitter(),
  net: {},
  session: {},
}))
const { NsisUpdater } = await import('electron-updater')

const BLOCK = 64 * 1024
const BLOCKS = 32
const setup = (version: number) => `Gui-0.1.0-alpha.${version}-x64-setup.exe`

/** Three versions, each with two blocks of its own. */
const versions = [1, 2, 3].map(() => randomBytes(BLOCK * 2))
const same = randomBytes(BLOCK * BLOCKS)
const installers = versions.map((own, at) => {
  const file = Buffer.from(same)
  own.copy(file, at * 4 * BLOCK)
  return file
})
const sha512 = (file: Buffer) => createHash('sha512').update(file).digest('base64')

/** The list electron-builder makes beside an installer */
function blockList(file: Buffer) {
  const checksums = Array.from({ length: BLOCKS }, (_, at) =>
    sha512(file.subarray(at * BLOCK, (at + 1) * BLOCK)),
  )
  const sizes = checksums.map(() => BLOCK)
  return gzipSync(
    JSON.stringify({ version: '2', files: [{ name: 'file', offset: 0, checksums, sizes }] }),
  )
}

const cleanup: (() => void)[] = []
const log = console.error
beforeEach(() => {
  console.error = () => undefined
})
afterEach(() => {
  console.error = log
  for (const done of cleanup.splice(0)) done()
})

/** The real Windows updater, on a server with every version, of which `latest` is the newest. */
async function windows() {
  const home = mkdtempSync(join(tmpdir(), 'gui-update-'))
  const cache = join(home, 'gui-updater')
  const list = join(cache, 'current.blockmap')
  const state = { latest: 2, lists: [1, 2, 3], asked: [] as string[], bytes: 0 }
  const server = createServer((req, res) => {
    if (req.url?.includes('.yml')) {
      const name = setup(state.latest)
      const file = installers[state.latest - 1]
      res.end(
        `version: 0.1.0-alpha.${state.latest}\nfiles:\n  - url: ${name}\n    sha512: ${sha512(file)}\n    size: ${file.length}\npath: ${name}\nsha512: ${sha512(file)}\n`,
      )
      return
    }
    const version = Number(req.url?.match(/alpha\.(\d)/)?.[1])
    const file = installers[version - 1]
    if (req.url?.endsWith('.blockmap')) {
      state.asked.push(`list ${version}`)
      if (state.lists.includes(version)) res.end(blockList(file))
      else res.writeHead(404).end()
      return
    }
    const range = req.headers.range?.match(/^bytes=(\d+)-(\d+)$/)
    if (!range) state.asked.push(`all of ${version}`)
    // A connection each: Node's keep listeners otherwise.
    res.setHeader('connection', 'close')
    const part = range ? file.subarray(Number(range[1]), Number(range[2]) + 1) : file
    state.bytes += part.length
    res.writeHead(range ? 206 : 200, { 'content-length': part.length }).end(part)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  cleanup.push(() => {
    server.closeAllConnections()
    server.close()
    rmSync(home, { recursive: true, force: true })
  })
  const config = join(home, 'app-update.yml')
  writeFileSync(
    config,
    `provider: generic\nurl: http://127.0.0.1:${(server.address() as AddressInfo).port}\nuseMultipleRangeRequest: false\nchannel: alpha\nupdaterCacheDirName: gui-updater\n`,
  )
  mkdirSync(cache)

  /** What Gui's installer does: keeps itself, as the version that's now installed. */
  const install = (version: number) =>
    writeFileSync(join(cache, 'installer.exe'), installers[version - 1])
  install(1)

  /** A launch of the version installed; the result is a check for updates. */
  const launch = (version: number, { forget = true } = {}) => {
    const updater = new NsisUpdater(undefined, {
      version: `0.1.0-alpha.${version}`,
      name: 'gui',
      isPackaged: true,
      appUpdateConfigPath: config,
      userDataPath: home,
      baseCachePath: home,
      whenReady: async () => undefined,
      relaunch: () => undefined,
      quit: () => undefined,
      onQuit: () => undefined,
    } as never)
    const executor = new NodeHttpExecutor()
    // As Electron's, which isn't there in a test.
    const download = async (url: URL, destination: string) => {
      writeFileSync(destination, Buffer.from(await (await fetch(url)).arrayBuffer()))
      return destination
    }
    Object.assign(updater, { httpExecutor: Object.assign(executor, { download }) })
    updater.logger = null
    updater.disableWebInstaller = true
    updater.on('error', () => undefined)
    return async (latest: number) => {
      Object.assign(state, { latest, asked: [], bytes: 0 })
      if (forget) await forgetBlockList(updater)
      const files = await (await updater.checkForUpdates())?.downloadPromise
      const file = files?.find((path) => basename(path) === setup(latest))
      return file !== undefined && readFileSync(file).equals(installers[latest - 1])
    }
  }
  return { cache, list, state, install, launch }
}

test('a second release before a restart still downloads only what changed', async () => {
  const { state, launch } = await windows()
  const check = launch(1)
  expect(await check(2)).toBe(true)
  expect(state).toMatchObject({ asked: ['list 2', 'list 1'], bytes: 4 * BLOCK })
  expect(await check(3)).toBe(true)
  expect(state).toMatchObject({ asked: ['list 3', 'list 1'], bytes: 4 * BLOCK })
})

test('electron-updater on its own downloads all of a second release', async () => {
  const { state, launch } = await windows()
  const check = launch(1, { forget: false })
  await check(2)
  expect(await check(3)).toBe(true)
  // Once this fails, electron-updater does it right and `forgetBlockList` can go.
  expect(state.asked).toEqual(['list 3', 'all of 3'])
})

test('so does one after Gui closed without installing the first', async () => {
  const { state, launch } = await windows()
  await launch(1)(2)
  expect(await launch(1)(3)).toBe(true)
  expect(state).toMatchObject({ asked: ['list 3', 'list 1'], bytes: 4 * BLOCK })
})

test('an installed update goes on to the next one with its own list', async () => {
  const { state, install, launch } = await windows()
  await launch(1)(2)
  install(2)
  expect(await launch(2)(3)).toBe(true)
  expect(state).toMatchObject({ asked: ['list 3', 'list 2'], bytes: 4 * BLOCK })
})

test('a check with the update ready keeps it, and downloads nothing', async () => {
  const { cache, state, launch } = await windows()
  const check = launch(1)
  await check(2)
  expect(await check(2)).toBe(true)
  expect(state).toMatchObject({ asked: [], bytes: 0 })
  expect(existsSync(join(cache, 'pending', setup(2)))).toBe(true)
  expect(existsSync(join(cache, 'installer.exe'))).toBe(true)
})

test('without the running version’s list on the server, all of it is downloaded', async () => {
  const { state, launch } = await windows()
  state.lists = [2, 3]
  expect(await launch(1)(3)).toBe(true)
  expect(state.asked).toEqual(['list 3', 'list 1', 'all of 3'])
})

test('a list that can’t be deleted is left, and the check goes on', async () => {
  const { cache, list } = await windows()
  // A folder with something in it isn't deleted, like a file another program holds.
  mkdirSync(list)
  writeFileSync(join(list, 'file'), '')
  await forgetBlockList({ getOrCreateDownloadHelper: async () => ({ cacheDir: cache }) })
  expect(existsSync(join(list, 'file'))).toBe(true)
})

test('an electron-updater that can’t say where its folder is still updates', async () => {
  await forgetBlockList({})
  await forgetBlockList({
    getOrCreateDownloadHelper: () => Promise.reject(new Error('ENOENT: app-update.yml')),
  })
  await forgetBlockList({ getOrCreateDownloadHelper: async () => ({}) })
})
