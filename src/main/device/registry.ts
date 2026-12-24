import { app } from 'electron'
import type { DeviceKind } from '../../shared/device'
import { Android } from './android'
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

/** Erases what Gui's phones that aren't in use keep: Safari's cookies and storage. */
export async function erasePhones() {
  if (!fake) await eraseIPhones()
}

/** Why this machine can't show that phone, whatever is installed on it; null when it can. */
export function deviceUnavailable(kind: DeviceKind): string | null {
  if (kind === 'android') return null
  if (fake && kind === 'iphone') return null
  if (process.platform === 'darwin') return null
  return 'iPhone previews need macOS.'
}
