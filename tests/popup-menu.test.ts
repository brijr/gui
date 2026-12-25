import { describe, expect, test } from 'bun:test'
import type { BrowserWindow, MenuItemConstructorOptions } from 'electron'
import {
  cleanSeparators,
  formatMenuAccelerator,
  groupAppMenuItems,
  menuIconFor,
  resolveMenuOrigin,
  type SerializedMenuItem,
  serializeTemplate,
} from '../src/main/popup-menu'
import { IS_MAC } from '../src/shared/platform'
import { acceleratorKeys } from '../src/shared/shortcuts'

const FAKE_WIN = {
  isDestroyed: () => false,
  close: () => {},
  minimize: () => {},
  webContents: { isDestroyed: () => false, toggleDevTools: () => {} },
} as unknown as BrowserWindow

describe('cleanSeparators', () => {
  test('drops leading, trailing, and duplicate separators', () => {
    const item = (id: number, label: string): SerializedMenuItem => ({
      type: 'item',
      id,
      label,
      enabled: true,
      checked: false,
      checkable: false,
      shortcut: '',
    })
    const sep: SerializedMenuItem = { type: 'separator' }
    expect(cleanSeparators([sep, sep, item(1, 'A'), sep, sep, item(2, 'B'), sep])).toEqual([
      item(1, 'A'),
      sep,
      item(2, 'B'),
    ])
    expect(cleanSeparators([sep, sep])).toEqual([])
  })
})

describe('formatMenuAccelerator', () => {
  test('formats accelerators using the platform shortcut formatter', () => {
    expect(formatMenuAccelerator()).toBe('')
    expect(formatMenuAccelerator('CmdOrCtrl+Shift+V')).toBe(
      acceleratorKeys('CmdOrCtrl+Shift+V').join(IS_MAC ? '' : '+'),
    )
    expect(formatMenuAccelerator('Alt+1')).toBe(acceleratorKeys('Alt+1').join(IS_MAC ? '' : '+'))
  })
})

describe('serializeTemplate', () => {
  test('serializes items, checkmarks, sublabels, submenus, and filters hidden or recentDocuments entries', () => {
    const clicked: string[] = []
    const template: MenuItemConstructorOptions[] = [
      { type: 'separator' },
      {
        type: 'radio',
        label: 'Desktop',
        checked: true,
        accelerator: 'Alt+1',
        click: () => clicked.push('desktop'),
      },
      {
        label: 'Hidden',
        visible: false,
        click: () => clicked.push('hidden'),
      },
      {
        label: 'Disabled',
        enabled: false,
        click: () => clicked.push('disabled'),
      },
      {
        label: 'My App',
        sublabel: '/home/user/my-app',
        click: () => clicked.push('project'),
      },
      { role: 'recentDocuments', submenu: [{ role: 'clearRecentDocuments' }] },
      { type: 'separator' },
      {
        label: 'Export',
        submenu: [
          { label: 'PNG 1×', click: () => clicked.push('png1') },
          { type: 'separator' },
          { label: 'PDF', click: () => clicked.push('pdf') },
        ],
      },
      { type: 'separator' },
    ]

    const { items, actions } = serializeTemplate(template, FAKE_WIN, null)
    expect(items).toHaveLength(5)
    expect(items[0]).toMatchObject({
      type: 'item',
      label: 'Desktop',
      checkable: true,
      checked: true,
      enabled: true,
      shortcut: formatMenuAccelerator('Alt+1'),
    })
    expect(items[1]).toMatchObject({
      type: 'item',
      label: 'Disabled',
      enabled: false,
    })
    expect(items[2]).toMatchObject({
      type: 'item',
      label: 'My App',
      sublabel: '/home/user/my-app',
      enabled: true,
    })
    expect(items[3]).toEqual({ type: 'separator' })
    expect(items[4]).toMatchObject({
      type: 'item',
      label: 'Export',
      enabled: true,
    })
    const exportSub = items[4]?.type === 'item' ? items[4].submenu : undefined
    expect(exportSub).toHaveLength(3)

    // Clicking Desktop, My App, and nested PDF fires their handlers; Disabled has no registered action.
    if (items[0]?.type === 'item') actions.get(items[0].id)?.()
    if (items[1]?.type === 'item') expect(actions.has(items[1].id)).toBe(false)
    if (items[2]?.type === 'item') actions.get(items[2].id)?.()
    if (exportSub?.[2]?.type === 'item') actions.get(exportSub[2].id)?.()
    expect(clicked).toEqual(['desktop', 'project', 'pdf'])
  })

  test('resolves built-in role labels and executes role actions', () => {
    let closed = false
    const win = {
      ...FAKE_WIN,
      close: () => {
        closed = true
      },
    } as unknown as BrowserWindow
    const { items, actions } = serializeTemplate([{ role: 'close' }], win, null)
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ type: 'item', label: 'Close Window', enabled: true })
    if (items[0]?.type === 'item') actions.get(items[0].id)?.()
    expect(closed).toBe(true)
  })

  test('resolves semantic monochrome icons and groups top-level app menu items with separators', () => {
    expect(menuIconFor({ label: 'Desktop' })).toBe('monitor')
    expect(menuIconFor({ label: 'iPhone' })).toBe('mobile')
    expect(menuIconFor({ label: 'Android' })).toBe('mobile')
    expect(menuIconFor({ label: 'Open Project…' })).toBe('folder-open')
    expect(menuIconFor({ label: 'My App', sublabel: '/tmp/app' })).toBe('folder')
    expect(menuIconFor({ label: 'Quit', role: 'quit' })).toBe('logout')
    expect(menuIconFor({ label: 'Preview Developer Tools' })).toBe('terminal')
    expect(menuIconFor({ label: 'Zoom In' })).toBe('zoom-in')
    expect(menuIconFor({ label: 'Reopen Closed Tab' })).toBe('undo')

    const make = (id: number, label: string): SerializedMenuItem => ({
      type: 'item',
      id,
      label,
      enabled: true,
      checked: false,
      checkable: false,
      shortcut: '',
    })
    const grouped = groupAppMenuItems([
      make(1, 'Gui'),
      make(2, 'File'),
      make(3, 'Edit'),
      make(4, 'Help'),
    ])
    expect(grouped.map((entry) => (entry.type === 'separator' ? '---' : entry.label))).toEqual([
      'Gui',
      '---',
      'File',
      'Edit',
      '---',
      'Help',
    ])
  })
})

describe('resolveMenuOrigin', () => {
  const bounds = { x: 200, y: 100, width: 1200, height: 800 }

  test('prefers explicit anchor coordinates when provided', () => {
    expect(resolveMenuOrigin({ x: 42.6, y: 38.2, cursor: { x: 0, y: 0 }, bounds })).toEqual({
      x: 43,
      y: 38,
    })
  })

  test('uses window-relative cursor position when cursor is inside window bounds', () => {
    expect(resolveMenuOrigin({ cursor: { x: 450, y: 320 }, bounds })).toEqual({
      x: 250,
      y: 220,
    })
  })

  test('falls back below the toolbar when Wayland reports (0, 0) or cursor is outside window', () => {
    expect(resolveMenuOrigin({ cursor: { x: 0, y: 0 }, bounds })).toEqual({
      x: 490,
      y: 48,
    })
    expect(
      resolveMenuOrigin({
        cursor: { x: 0, y: 0 },
        bounds: { x: 0, y: 0, width: 1200, height: 800 },
      }),
    ).toEqual({
      x: 490,
      y: 48,
    })
  })
})

describe('menuIconFor viewport and orientation labels', () => {
  test('matches popular device names, bare dimensions, and rotation labels', () => {
    expect(menuIconFor({ label: 'iPhone 6s' })).toBe('mobile')
    expect(menuIconFor({ label: 'iPhone Duo (Outer)' })).toBe('mobile')
    expect(menuIconFor({ label: 'iPhone Duo (Inner)' })).toBe('tablet')
    expect(menuIconFor({ label: 'Motorola Razr 50 Ultra' })).toBe('mobile')
    expect(menuIconFor({ label: 'Nothing Phone (3)' })).toBe('mobile')
    expect(menuIconFor({ label: 'Sony Xperia 1' })).toBe('mobile')
    expect(menuIconFor({ label: 'Pixel 9' })).toBe('mobile')
    expect(menuIconFor({ label: 'Galaxy S25' })).toBe('mobile')
    expect(menuIconFor({ label: 'Galaxy Z Fold (Cover)' })).toBe('mobile')
    expect(menuIconFor({ label: 'Galaxy Z Fold (Unfolded)' })).toBe('tablet')
    expect(menuIconFor({ label: 'Galaxy Tab S9 / S10' })).toBe('tablet')
    expect(menuIconFor({ label: 'Surface Pro 13"' })).toBe('tablet')
    expect(menuIconFor({ label: 'Surface Laptop 13.8"' })).toBe('laptop')
    expect(menuIconFor({ label: 'Full HD (1080p)' })).toBe('monitor')
    expect(menuIconFor({ label: 'QHD / Studio Display 5K' })).toBe('monitor')
    expect(menuIconFor({ label: '375 × 667' })).toBe('mobile')
    expect(menuIconFor({ label: 'iPad mini' })).toBe('tablet')
    expect(menuIconFor({ label: '744 × 1133' })).toBe('tablet')
    expect(menuIconFor({ label: 'MacBook Air' })).toBe('laptop')
    expect(menuIconFor({ label: '1440 × 900' })).toBe('laptop')
    expect(menuIconFor({ label: '4K Display' })).toBe('monitor')
    expect(menuIconFor({ label: '1920 × 1080' })).toBe('monitor')
    expect(menuIconFor({ label: 'Rotate Viewport' })).toBe('rotate')
    expect(menuIconFor({ label: 'Switch to landscape' })).toBe('rotate')
    expect(menuIconFor({ label: 'Switch to portrait' })).toBe('rotate')
  })
})
