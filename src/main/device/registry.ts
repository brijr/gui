import { app } from 'electron'
import type { DeviceKind } from '../../shared/device'
import { folders } from '../path-folders'
import { getShellEnv } from '../shell-env'
import { Android } from './android'
import { findAndroidTool, NO_EMULATOR } from './android-setup'
import type { DeviceDriver } from './driver'
import { FakeDevice, type FakeStage } from './fake'
import { eraseIPhones, IPhone } from './iphone'

const drivers: Record<DeviceKind, () => DeviceDriver> = {
  iphone: () => new IPhone(),
  android: () => new Android(),
}

/**
 * Tests only: an unpackaged build with GUI_E2E_DEVICE=1 shows FakeDevice for every phone, the
 * last one made in globalThis.guiFakeDevice; GUI_E2E_DEVICE=<stage> fails there (FakeStage).
 */
const fake = app.isPackaged ? undefined : process.env.GUI_E2E_DEVICE

export function createDriver(kind: DeviceKind): DeviceDriver {
  if (!fake) return drivers[kind]()
  const device = new FakeDevice({ fail: fake === '1' ? undefined : (fake as FakeStage) })
  Object.assign(globalThis, { guiFakeDevice: device })
  return device
}

/**
 * Erases what Gui's phones that aren't in use keep: Safari's cookies and storage. An Android
 * emulator keeps nothing (`keepEmulator`).
 */
export async function erasePhones() {
  if (!fake) await eraseIPhones()
}

const NOT_KNOWN_YET =
  'Gui is still looking for Android’s emulator on this computer. Try again in a moment.'

/** Why Android isn't offered; null once its emulator was found, which is kept. */
let noAndroid: string | null = NOT_KNOWN_YET
let looking: Promise<boolean> | null = null

/**
 * Looks for Android's emulator in the background, unless it was found before: where Android
 * Studio puts it, then on the login shell's PATH. True when this is what found it.
 */
export function lookForDevices(): Promise<boolean> {
  if (fake || noAndroid === null) return Promise.resolve(false)
  looking ??= findAndroid().finally(() => {
    looking = null
  })
  return looking
}

async function findAndroid() {
  // Gui's own environment is there before the login shell's, which can take seconds.
  const found =
    (await findAndroidTool('emulator', { env: { ...process.env, PATH: '', Path: '' } })) ??
    (await findAndroidTool('emulator', { env: await getShellEnv() }))
  if (found) noAndroid = null
  // On a disk that hasn't answered, it may still be there.
  else noAndroid = folders.unread() ? NOT_KNOWN_YET : NO_EMULATOR
  return found !== null
}

/**
 * Why this machine can't show that phone; null when it can. An iPhone is offered on every Mac,
 * Android only where its emulator was found (`lookForDevices`). Never asks the disk.
 */
export function deviceUnavailable(kind: DeviceKind): string | null {
  if (fake) return null
  if (kind === 'android') return noAndroid
  if (process.platform === 'darwin') return null
  return 'iPhone previews need macOS.'
}
