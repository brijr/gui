/**
 * The size menu's Devices: current phones and tablets, upright, at the size a page gets in CSS
 * pixels. Shown as touch screens, as Mobile and Tablet are. By name, not numbers: a size the
 * user added stays a plain window, whatever its sides. An iPhone 17e is Mobile's size, and an
 * 11-inch iPad Air or an iPad is Tablet's, so they aren't here.
 *
 * Checked in December 2026 against Apple's simulators, Android Studio's and Chrome's device
 * lists, and published size tables.
 */
const device = <const Id extends string, Kind extends 'phone' | 'tablet'>(
  kind: Kind,
  id: Id,
  name: string,
  width: number,
  height: number,
) => ({ kind, id, name, size: { width, height }, mobile: true })

export const TOUCH_DEVICES = [
  device('phone', 'iphone-se', 'iPhone SE', 375, 667),
  device('phone', 'iphone-17', 'iPhone 17 / 18 Pro', 402, 874),
  device('phone', 'iphone-air', 'iPhone Air', 420, 912),
  device('phone', 'iphone-18-pro-max', 'iPhone 18 Pro Max', 440, 956),
  device('phone', 'galaxy-s26', 'Galaxy S26', 360, 780),
  device('phone', 'pixel-10', 'Pixel 10', 412, 924),
  device('tablet', 'ipad-mini', 'iPad mini', 756, 1158),
  device('tablet', 'ipad-pro-11', 'iPad Pro 11-inch', 834, 1210),
  device('tablet', 'ipad-air-13', 'iPad Air 13-inch', 1024, 1366),
  device('tablet', 'ipad-pro-13', 'iPad Pro 13-inch', 1032, 1376),
  device('tablet', 'galaxy-tab-s11', 'Galaxy Tab S11', 800, 1280),
]

export type TouchDevice = (typeof TOUCH_DEVICES)[number]['id']
