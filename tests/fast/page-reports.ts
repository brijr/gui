// Isolated process: Gui's own pages watched as an installed release does it on Windows
// (renderer.ts), with Electron, the clock and the machine's figures stood in for. What would be
// posted to usegui.com is kept here instead.
import { jest, mock } from 'bun:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import * as os from 'node:os'
import type { WebContents } from 'electron'

Object.defineProperty(process, 'platform', { value: 'win32' })
Object.assign(process, { getSystemVersion: () => '10.0.26100' })
Object.assign(globalThis, { __GUI_OFFICIAL_BUILD__: true })
jest.useFakeTimers()

const posted: { kind: string; message: string }[] = []
const memory = { workingSetSize: 3 * 1024, peakWorkingSetSize: 80 * 1024 }
mock.module('electron', () => ({
  app: Object.assign(new EventEmitter(), {
    isPackaged: true,
    getPath: () => '/nowhere',
    getVersion: () => '1.0.0',
    // The page did nothing; main used 1% of a core.
    getAppMetrics: () => [
      { pid: 1, type: 'Tab', cpu: { cumulativeCPUUsage: 10 }, memory },
      { pid: 2, type: 'Browser', cpu: { cumulativeCPUUsage: Date.now() / 100_000 } },
    ],
  }),
  autoUpdater: new EventEmitter(),
  net: { fetch: async (_url: string, { body }: { body: string }) => posted.push(JSON.parse(body)) },
  powerMonitor: new EventEmitter(),
  shell: {},
}))
// The machine's cores are busy 60% of the time.
mock.module('node:os', () => ({
  ...os,
  cpus: () => [
    { times: { user: Date.now() * 0.6, nice: 0, sys: 0, idle: Date.now() * 0.4, irq: 0 } },
  ],
  freemem: () => 312 * 1024 * 1024,
}))

const { guardAppContents } = await import('../../src/main/renderer')

/** Lets `ms` pass, a little at a time, and what waited on that run. */
async function pass(ms: number) {
  for (let at = 0; at <= ms; at += 100) {
    if (at) jest.advanceTimersByTime(100)
    for (let turn = 0; turn < 20; turn++) await Promise.resolve()
  }
}

/** One of Gui's pages, which answers only when told to. */
function page(name: string) {
  const it = { answer: () => {}, ended: 0, reloaded: 0 }
  const wc = Object.assign(new EventEmitter(), {
    getURL: () => `file:///C:/Users/ada/Gui/resources/app.asar/out/renderer/${name}`,
    setWindowOpenHandler: () => undefined,
    isDestroyed: () => false,
    isLoadingMainFrame: () => false,
    isDevToolsOpened: () => false,
    getOSProcessId: () => 1,
    mainFrame: {
      executeJavaScript: () =>
        new Promise<void>((resolve) => Object.assign(it, { answer: resolve })),
    },
    paste: () => undefined,
    pasteAndMatchStyle: () => undefined,
    forcefullyCrashRenderer: () => {
      it.ended++
      wc.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 })
    },
    reload: () => it.reloaded++,
  })
  guardAppContents(wc as unknown as WebContents)
  return Object.assign(it, { wc })
}

// A chat pasted into waits for the app the text came from, counted from the paste. It's reported
// once, whichever tab's chat it is and however long the next one takes.
const paste = { type: 'keyDown', key: 'v', code: 'KeyV', control: true }
for (const ms of [11_600, 30_000]) {
  const chat = page('chat.html')
  chat.wc.emit('before-input-event', {}, paste)
  await pass(ms)
  chat.answer()
  await pass(0)
  assert.equal(chat.ended, 0)
}

// The window waits 8 s, as for a sound driver: another page, so that's reported too.
const window = page('index.html')
window.wc.emit('before-mouse-event', {}, { type: 'mouseDown' })
await pass(8000)
window.answer()
await pass(0)
assert.equal(window.ended, 0)

// One that doesn't answer is ended after five waits, and loads again.
window.wc.emit('focus')
await pass(10_000)
assert.equal(window.ended, 0)
await pass(1000)
assert.equal(window.ended, 1)
assert.equal(window.reloaded, 1)

const looked =
  'page cpu 0%, main+gpu cpu 1%, page 3 of 80 MB in memory, machine cpu 60%, 312 MB free'
assert.deepEqual(
  posted.map(({ kind, message }) => `${kind}: ${message}`),
  [
    `renderer: chat.html stood still (answered 12 s after a paste: idle, ${looked})`,
    `renderer: index.html stood still (answered 8 s after a click: idle, ${looked})`,
    `renderer: index.html renderer gone (stopped responding to the keyboard: idle 10 s, ${looked}, exit code 1)`,
  ],
)
console.log('Reports of pages that stood still passed.')
