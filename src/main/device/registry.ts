import { app } from 'electron'
import type { DeviceKind } from '../../shared/device'
import { getShellEnv } from '../shell-env'
import { Android } from './android'
import { androidUnavailable } from './android-setup'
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

/** What can say where Android's tools are: Gui's own environment until the login shell's is read. */
let env = process.env

/** Reads the login shell's environment, which `deviceUnavailable` goes by from then on. */
export async function lookForDevices() {
  env = await getShellEnv()
}

/**
 * Why this machine can't show that phone; null when it can. An iPhone is offered on every Mac,
 * Android only where its emulator is installed.
 */
export function deviceUnavailable(kind: DeviceKind): string | null {
  if (fake) return null
  if (kind === 'android') return androidUnavailable({ env })
  if (process.platform === 'darwin') return null
  return 'iPhone previews need macOS.'
}
