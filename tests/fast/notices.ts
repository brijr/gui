import { expect, mock, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { ELECTRON_EXPORTS } from '../electron-stand-in'

// Isolated process, run by tests/startup.test.ts: the system's own notifications.

let last: (EventEmitter & { closed?: boolean }) | undefined
class Notification extends EventEmitter {
  static isSupported = () => true
  closed = false
  show() {
    last = this
  }
  close() {
    this.closed = true
  }
}
mock.module('electron', () => ({ ...ELECTRON_EXPORTS, Notification }))
const { noticesOn } = await import('../../src/main/waiting-notice')

const onPlatform = (platform: NodeJS.Platform) =>
  Object.defineProperty(process, 'platform', { value: platform, configurable: true })

for (const [platform, gone] of [
  // There the banner goes but the notification center keeps it, until Gui takes it out.
  ['win32', false],
  ['darwin', true],
] as const)
  test(`on ${platform}, one whose banner went is ${gone ? 'let go' : 'still held'}`, () => {
    onPlatform(platform)
    let letGo = false
    const text = { title: 'Claude needs you', body: 'my-app' }
    const notice = noticesOn(platform).show(
      text,
      () => {},
      () => (letGo = true),
    )
    last?.emit('close')
    expect(letGo).toBe(gone)
    notice.close()
    expect(last?.closed).toBe(true)
  })
