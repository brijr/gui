import { afterAll, describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { ariaShortcut, withShortcut } from '../src/shared/shortcuts'

const realWindow = globalThis.window
globalThis.window = {
  gui: {
    getSymbols: () => Promise.resolve({}),
    showAppMenu: () => {},
    openSettings: () => {},
    windowMinimize: () => {},
    windowToggleMaximize: () => {},
    windowClose: () => {},
  },
} as unknown as Window & typeof globalThis
afterAll(() => {
  globalThis.window = realWindow
})

const { AppMenuButton, WindowControls } = await import('../src/renderer/src/lib/window-controls')

describe('AppMenuButton', () => {
  test('renders non-draggable Menu and Settings buttons with accessible labels and shortcut', () => {
    const html = renderToStaticMarkup(<AppMenuButton />)
    expect(html).toContain('aria-label="Menu"')
    expect(html).toContain('aria-haspopup="menu"')
    expect(html).toContain('aria-label="Settings"')
    expect(html).toContain(`title="${withShortcut('Settings', 'settings')}"`)
    expect(html).toContain(`aria-keyshortcuts="${ariaShortcut('settings')}"`)
    expect(html).toContain('no-drag')
    expect(html).toContain('size-7')
  })

  test('scales control size for tab strip (sm) and focus bar (xs)', () => {
    expect(renderToStaticMarkup(<AppMenuButton size="sm" />)).toContain('size-6')
    expect(renderToStaticMarkup(<AppMenuButton size="xs" />)).toContain('size-5')
  })
})

describe('WindowControls', () => {
  test('renders Minimize, Maximize, and Close buttons when unmaximized', () => {
    const html = renderToStaticMarkup(<WindowControls maximized={false} />)
    expect(html).toContain('data-window-controls=""')
    expect(html).toContain('aria-label="Minimize"')
    expect(html).toContain('aria-label="Maximize"')
    expect(html).not.toContain('aria-label="Restore"')
    expect(html).toContain('aria-label="Close"')
    expect(html).toContain('hover:bg-danger-soft hover:text-danger')
    expect(html).not.toContain('bg-line')
  })

  test('switches Maximize to Restore when maximized and renders optional divider', () => {
    const html = renderToStaticMarkup(<WindowControls maximized divider size="sm" />)
    expect(html).toContain('aria-label="Restore"')
    expect(html).not.toContain('aria-label="Maximize"')
    expect(html).toContain('bg-line')
    expect(html).toContain('size-6')
  })

  test('renders compact controls for focus mode', () => {
    const html = renderToStaticMarkup(<WindowControls maximized={false} size="xs" />)
    expect(html).toContain('size-5')
    expect(html).toContain('size-2.5')
  })
})
