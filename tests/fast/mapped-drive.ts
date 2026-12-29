import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import * as files from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import * as nodePty from 'node-pty'
import * as platform from '../../src/shared/platform'

// Isolated process, run by tests/mapped-drive.test.ts: Windows, with a project on a network
// drive. Every install, start and terminal ends in node-pty, so where it's asked to run is all
// that is looked at.

const home = process.cwd()
const spawned: string[] = []
mock.module('../../src/shared/platform', () => ({
  ...platform,
  IS_MAC: false,
  IS_LINUX: false,
  IS_WINDOWS: true,
}))
// Bun 1.4.2 (CI's) can't look up a name with a `\\` in it, as the stand-ins for a share have.
const { realpath } = files
mock.module('node:fs/promises', () => ({
  ...files,
  realpath: async (path: string) => {
    if (process.platform === 'win32' || !/^(?:\\\\|[A-Z]:)/.test(path)) return realpath(path)
    return lstatSync(path).isSymbolicLink() ? readlinkSync(path) : path
  },
}))
mock.module('node-pty', () => ({
  ...nodePty,
  spawn: (_file: string, _args: string, { cwd }: { cwd: string }) => {
    spawned.push(cwd)
    throw new Error('Stopped here: only where it would run is looked at.')
  },
}))
mock.module('electron', () => ({ app: { getPath: () => dir, getVersion: () => '0' } }))

const { DevServer } = await import('../../src/main/dev-server')
const { Terminals } = await import('../../src/main/terminals')
const { lettersFor, mappedName, onMappedDrive } = await import('../../src/main/mapped-drive')
const { normalizeSourcePath } = await import('../../src/main/source-resolver')

const SHARE = '\\\\server\\web'
const APP = `${SHARE}\\shop`
let dir = ''
const systemRoot = process.env.SystemRoot

/** What `net use` answers, a script here: Windows' own columns, whatever the language. */
function drives(...rows: string[]) {
  const list = `New connections will be remembered.\n\n\nStatus       Local     Remote                    Network\n\n-----\n${rows.join('\n')}\nThe command completed successfully.\n`
  const file = join(dir, 'System32', 'net.exe')
  writeFileSync(join(dir, 'list.txt'), list.replaceAll('\n', '\r\n'))
  writeFileSync(file, `#!/bin/sh\necho "$@" >> '${dir}/asked.txt'\ncat '${dir}/list.txt'\n`)
  chmodSync(file, 0o755)
}
const row = (letter: string, share: string, status = 'OK') =>
  `${status.padEnd(12)} ${letter.padEnd(9)} ${share.padEnd(25)} Microsoft Windows Network`
const asked = () => existsSync(join(dir, 'asked.txt'))

beforeEach(() => {
  dir = mkdtempSync(join(realpathSync(tmpdir()), 'gui-mapped-'))
  spawned.length = 0
  if (process.platform === 'win32') return
  // Off Windows those names are plain (odd) ones, of folders right here.
  process.chdir(dir)
  process.env.SystemRoot = dir
  mkdirSync('System32')
  mkdirSync(APP)
  symlinkSync(APP, 'Y:\\shop')
})
afterEach(() => {
  process.chdir(home)
  if (systemRoot === undefined) delete process.env.SystemRoot
  else process.env.SystemRoot = systemRoot
  rmSync(dir, { recursive: true, force: true })
})

describe('the letters that lead to a folder', () => {
  test('the share itself, a folder in it, and the nearest first', () => {
    const list = [
      row('X:', '\\\\server\\web'),
      row('Z:', '\\\\server\\web\\shop'),
      row('W:', '\\\\server\\website'),
      row('V:', '\\\\other\\web'),
    ].join('\r\n')
    expect(lettersFor(APP, list)).toEqual([
      { letter: 'Z:', share: APP },
      { letter: 'X:', share: SHARE },
    ])
    expect(lettersFor(SHARE, list)).toEqual([{ letter: 'X:', share: SHARE }])
  })

  test('a long address, its network on the next line, or after a single space', () => {
    const long = '\\\\localhost\\D$\\a folder with a long name\\p'
    const list = `             Y:        ${long}\r\n                                                Microsoft Windows Network\r\n`
    expect(lettersFor(`${long}\\shop`, list)).toEqual([{ letter: 'Y:', share: long }])
    const tight = `OK           Y:        ${SHARE} Microsoft Windows Network`
    expect(lettersFor(APP, tight)).toEqual([{ letter: 'Y:', share: SHARE }])
  })

  test('a name `net` can’t write: whatever it may be, for the drive itself to settle', () => {
    const named = '\\\\server\\Büro 東\\web'
    const list = [row('Y:', '\\\\server\\B\ufffdro ?'), row('Z:', '\\\\server\\Musik')].join('\r\n')
    expect(lettersFor(`${named}\\shop`, list)).toEqual([
      { letter: 'Y:', share: `${named}\\shop` },
      { letter: 'Y:', share: named },
      { letter: 'Y:', share: '\\\\server\\Büro 東' },
    ])
  })

  test('in any case, and none for a whole server or a connection without a letter', () => {
    expect(lettersFor(APP, row('y:', '\\\\SERVER\\Web'))).toEqual([{ letter: 'Y:', share: SHARE }])
    expect(lettersFor(APP, row('', SHARE))).toEqual([])
    expect(lettersFor(APP, row('Y:', '\\\\server'))).toEqual([])
    expect(lettersFor(APP, '')).toEqual([])
  })
})

test('a folder on a drive of its own, or in WSL, is left alone', async () => {
  if (process.platform !== 'win32') drives(row('Y:', SHARE))
  for (const path of ['C:\\shop', 'Y:\\shop', '\\\\wsl.localhost\\Ubuntu\\app', '\\\\?\\C:\\shop'])
    expect(await onMappedDrive(path)).toBe(path)
  expect(asked()).toBe(false)
})

describe.skipIf(process.platform === 'win32')('a project on a share', () => {
  test('its app and its install start under the letter', async () => {
    drives(row('Y:', SHARE))
    const server = new DevServer(APP)
    await server.start('npm run dev')
    await server.runTask('npm install', APP)
    expect(spawned).toEqual(['Y:\\shop', 'Y:\\shop'])
    await server.dispose()
  })

  test('so do its terminals', async () => {
    drives(row('Y:', SHARE))
    const terminals = new Terminals(APP)
    terminals.create()
    for (let i = 0; i < 200 && !spawned.length; i++) await wait(20)
    expect(spawned).toEqual(['Y:\\shop'])
    await terminals.dispose()
  })

  test('without a letter it starts where it is', async () => {
    drives(row('Y:', '\\\\server\\music'))
    expect(await onMappedDrive(APP)).toBe(APP)
  })

  test('never under a letter that leads to another folder', async () => {
    mkdirSync('X:\\shop')
    drives(row('X:', SHARE))
    expect(await onMappedDrive(APP)).toBe(APP)
    // The next one that does is taken.
    drives(row('X:', SHARE), row('Y:', SHARE))
    expect(await onMappedDrive(APP)).toBe('Y:\\shop')
  })

  test('on a share whose name `net` can’t write', async () => {
    const app = '\\\\server\\Büro 東\\shop'
    mkdirSync(app)
    symlinkSync(app, 'V:\\shop')
    drives(row('V:', '\\\\server\\B?ro ?'))
    expect(await onMappedDrive(app)).toBe('V:\\shop')
  })

  test('never under one that is gone', async () => {
    drives(row('Q:', SHARE, 'Unavailable'))
    expect(await onMappedDrive(APP)).toBe(APP)
  })

  test('Windows can’t say, or doesn’t in time', async () => {
    expect(await onMappedDrive(APP)).toBe(APP)
    drives(row('Y:', SHARE))
    writeFileSync(join(dir, 'System32', 'net.exe'), '#!/bin/sh\nexec sleep 20\n')
    const from = performance.now()
    expect(await onMappedDrive(APP)).toBe(APP)
    expect(performance.now() - from).toBeLessThan(10_000)
  }, 15_000)

  test('stopped while Windows is asked, nothing starts', async () => {
    drives(row('Y:', SHARE))
    const server = new DevServer(APP)
    const start = server.start('npm run dev')
    await server.dispose()
    await start
    expect(spawned).toEqual([])
  })

  test('files the app names by the letter are the project’s', async () => {
    drives(row('Y:', SHARE))
    await onMappedDrive(APP)
    expect(mappedName(APP)).toBe('Y:\\shop')
    expect(mappedName(SHARE)).toBe('Y:\\')
    expect(mappedName(`${SHARE}site\\shop`)).toBe(null)
    expect(mappedName('C:\\shop')).toBe(null)
  })

  test('and another drive’s are not', () => {
    expect(normalizeSourcePath('X:/shop/src/App.tsx', APP)).toBe(null)
  })
})
