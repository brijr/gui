// Isolated process, run by tests/new-tab-keyboard.test.ts for a Mac and for Windows (Linux is the same).
import { mock } from 'bun:test'
import assert from 'node:assert/strict'
import type { WebContentsViewConstructorOptions } from 'electron'
import * as platform from '../../src/shared/platform'
import { ELECTRON_EXPORTS } from '../electron-stand-in'

const system = process.argv[2]
const mac = system === 'mac'
mock.module('../../src/shared/platform', () => ({
  ...platform,
  IS_MAC: mac,
  IS_WINDOWS: !mac,
  IS_LINUX: false,
}))
const made: WebContentsViewConstructorOptions[] = []
mock.module('electron', () => ({
  ...ELECTRON_EXPORTS,
  WebContentsView: class {
    constructor(options: WebContentsViewConstructorOptions) {
      made.push(options)
    }
    setBackgroundColor() {}
    setVisible() {}
  },
}))
const { ProjectTab } = await import('../../src/main/tab')

Reflect.apply(Reflect.get(ProjectTab.prototype, 'createChatView'), {}, [])
assert.equal(made.length, 1)
assert.equal(made[0]?.webPreferences?.focusOnNavigation, mac)

console.log(`New tab on ${system} passed.`)
process.exit(0)
