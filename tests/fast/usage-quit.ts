import { afterAll, expect, mock, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ELECTRON_EXPORTS } from '../electron-stand-in'

// Isolated process, run by tests/startup.test.ts: usage data in an installed copy of Gui.

const userData = mkdtempSync(join(tmpdir(), 'gui-usage-quit-'))
afterAll(() => rmSync(userData, { recursive: true, force: true }))
const autoUpdater = new EventEmitter()
const sent: unknown[] = []
let shareUsage = false
Object.assign(globalThis, { __GUI_OFFICIAL_BUILD__: true })
Object.assign(process, { getSystemVersion: () => '1' })
mock.module('electron', () => ({
  ...ELECTRON_EXPORTS,
  app: { isPackaged: true, on() {}, quit() {}, getPath: () => userData, getVersion: () => '1.2.3' },
  autoUpdater,
  powerMonitor: new EventEmitter(),
  net: {
    fetch: (_url: string, init: unknown) => {
      sent.push(init)
      return new Promise(() => {})
    },
  },
}))
mock.module('../../src/main/prefs', () => ({ getPrefs: () => ({ shareUsage }) }))
const { sendUsageBeforeQuit, startAnalytics, track } = await import('../../src/main/analytics')

/** Whether quitting now is held up for the last events. */
function held() {
  let prevented = false
  sendUsageBeforeQuit({ preventDefault: () => (prevented = true) } as never)
  return prevented
}

test('a copy that shares nothing makes no install ID', () => {
  startAnalytics()
  const file = join(userData, 'install.json')
  // The version is kept, so that sharing switched on later doesn't count an update.
  expect(existsSync(file) && JSON.parse(readFileSync(file, 'utf8'))).toEqual({
    id: null,
    version: '1.2.3',
  })
  expect(sent).toEqual([])
})

test('Restart to Update never waits on usage data', () => {
  shareUsage = true
  track('project_opened', { framework: 'vite' } as never)
  autoUpdater.emit('before-quit-for-update')
  expect(held()).toBe(false)
})
