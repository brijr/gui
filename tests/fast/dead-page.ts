import { afterEach, beforeEach, describe, expect, jest, mock, spyOn, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import * as fs from 'node:fs'
import type { WebContents } from 'electron'
import * as childProcess from '../../src/main/process'
import * as platform from '../../src/shared/platform'

// Isolated process, run by tests/dead-page.test.ts once for each SYSTEM: how one of Gui's own
// pages that stopped answering is ended and brought back. No process is really ended here.

const system = process.env.SYSTEM
mock.module('../../src/shared/platform', () => ({
  ...platform,
  IS_MAC: system === 'mac',
  IS_LINUX: system === 'linux',
  IS_WINDOWS: system === 'windows',
}))
const reports: string[] = []
let quitting = false
mock.module('../../src/main/crash-reports', () => ({
  appEnding: () => quitting,
  sendCrashReport: ({ message }: { message: string }) => reports.push(message),
}))
// `sample`, on the Mac
mock.module('../../src/main/process', () => ({
  ...childProcess,
  execFile: (_file: string, _args: string[], _options: object, done: () => void) => done(),
}))
/** What Linux says of the page's process: its dump being saved, or not */
let dumping = '0'
const files = { ...fs }
mock.module('node:fs', () => ({
  ...files,
  readFileSync: (path: string, ...rest: []) => {
    if (!String(path).startsWith('/proc/')) return files.readFileSync(path, ...rest)
    if (path !== `/proc/${PID}/status`) throw new Error(`ENOENT ${path}`)
    return `Name:\tgui\nState:\tS (sleeping)\nCoreDumping:\t${dumping}\nThreads:\t9\n`
  },
}))
const { app, powerMonitor } = await import('electron')
Object.assign(app, { on: () => app, getAppMetrics: () => [] })
Object.assign(powerMonitor, { on: () => powerMonitor })
const { guardAppContents } = await import('../../src/main/renderer')

const PID = 424242
/** What was done to the page, in order */
let done: string[] = []
const kill = spyOn(process, 'kill').mockImplementation((pid, signal) => {
  done.push(`kill ${pid} ${signal}`)
  return true
})
beforeEach(() => {
  jest.useFakeTimers()
  spyOn(console, 'error').mockImplementation(() => {})
  done = []
  reports.length = 0
  dumping = '0'
  quitting = false
  kill.mockClear()
})
afterEach(() => {
  jest.useRealTimers()
})

async function pass(seconds: number) {
  for (let at = 0; at < seconds * 20; at++) {
    jest.advanceTimersByTime(50)
    for (let turn = 0; turn < 20; turn++) await Promise.resolve()
  }
}

/** One of Gui's pages, frozen: it answers nothing. */
function frozen(pid = PID) {
  const wc = Object.assign(new EventEmitter(), {
    id: 1,
    isDestroyed: () => false,
    isLoadingMainFrame: () => false,
    isDevToolsOpened: () => false,
    getOSProcessId: () => pid,
    getURL: () => 'file:///home/ada/gui/renderer/chat.html',
    setWindowOpenHandler: () => {},
    paste: () => {},
    pasteAndMatchStyle: () => {},
    mainFrame: { executeJavaScript: () => new Promise(() => {}) },
    forcefullyCrashRenderer: () => done.push('asked to crash'),
    reload: () => done.push('loaded again'),
  })
  guardAppContents(wc as unknown as WebContents)
  /** What Chromium says once it hears the process went */
  const gone = (reason: string, exitCode: number) =>
    wc.emit('render-process-gone', {}, { reason, exitCode })
  return { wc, gone }
}

describe.if(system === 'linux')('on Linux', () => {
  test('a frozen page is ended by the system before Chromium asks it to crash', async () => {
    const { wc } = frozen()
    wc.emit('focus')
    await pass(40)
    expect(done).toEqual([`kill ${PID} SIGKILL`, 'asked to crash'])
  })

  test('it loads again, and is reported as frozen, not as killed', async () => {
    const { wc, gone } = frozen()
    wc.emit('focus')
    await pass(40)
    done = []
    gone('killed', 9)
    expect(done).toEqual(['loaded again'])
    expect(reports).toHaveLength(1)
    expect(reports[0]).toStartWith(
      'chat.html renderer gone (stopped responding to the keyboard: unknown 10 s',
    )
    // One that's killed by somebody else later is that again.
    gone('killed', 9)
    expect(reports[1]).toBe('chat.html renderer gone (killed, exit code 9)')
  })

  test('a page that crashed is ended after one wait, while its dump is being saved', async () => {
    dumping = '1'
    const { wc, gone } = frozen()
    wc.emit('before-input-event', {}, { type: 'keyDown', key: 'a', code: 'KeyA' })
    await pass(2)
    expect(done).toEqual([])
    await pass(1)
    expect(done).toEqual([`kill ${PID} SIGKILL`, 'asked to crash'])
    gone('killed', 9)
    expect(reports[0]).toStartWith(
      'chat.html renderer gone (stopped responding to a key: crashed 2 s',
    )
  })

  test('without a process, nothing is killed: 0 would be all of Gui', async () => {
    const { wc } = frozen(0)
    wc.emit('focus')
    await pass(40)
    expect(done).toEqual(['asked to crash'])
  })

  test('the fourth time in a minute it’s left as it is, and tried again after', async () => {
    dumping = '1'
    const { wc, gone } = frozen()
    for (let time = 1; time <= 4; time++) {
      wc.emit('focus')
      await pass(4)
      if (time < 4) gone('killed', 9)
    }
    expect(done.filter((it) => it === 'loaded again')).toHaveLength(3)
    expect(done.filter((it) => it.startsWith('kill'))).toHaveLength(3)
    await pass(60)
    wc.emit('focus')
    await pass(4)
    expect(done.filter((it) => it.startsWith('kill'))).toHaveLength(4)
  })

  test('as Gui quits, the page that was ended doesn’t come back', async () => {
    const { wc, gone } = frozen()
    wc.emit('focus')
    await pass(40)
    done = []
    quitting = true
    gone('killed', 9)
    expect(done).toEqual([])
    expect(reports).toEqual([])
  })

  test('a page that answers is left alone', async () => {
    const { wc } = frozen()
    wc.mainFrame.executeJavaScript = () => Promise.resolve()
    wc.emit('focus')
    await pass(40)
    expect(done).toEqual([])
  })
})

// There Electron ends the process itself, after a report of the hang for the system.
test.if(system !== 'linux')('elsewhere a frozen page is left to Chromium', async () => {
  dumping = '1'
  const { wc } = frozen()
  wc.emit('focus')
  await pass(3)
  expect(done).toEqual([])
  await pass(37)
  expect(done).toEqual(['asked to crash'])
})
