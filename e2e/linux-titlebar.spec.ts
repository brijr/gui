import { expect, test } from './helpers/test'

test.skip(process.platform !== 'linux', 'Linux frameless title bar only')

test('Linux frameless title bar renders controls across start, project, tabs, focus, right-docked chat, popped-out chat, and Settings', async ({
  launch,
}) => {
  // sway never minimizes a window: Gui, resting as if it had, would be dead on the screen.
  const session = await launch({
    fixture: 'vite',
    open: 'recent',
    env: { XDG_CURRENT_DESKTOP: 'sway' },
  })

  // 1. Start screen: Menu + Settings on left, WindowControls on right
  const menuBtn = session.chrome.getByRole('button', { name: 'Menu', exact: true })
  const settingsBtn = session.chrome.getByRole('button', { name: 'Settings', exact: true })
  const controls = session.chrome.locator('[data-window-controls]')
  await expect(menuBtn).toBeVisible()
  await expect(settingsBtn).toBeVisible()
  await expect(controls).toHaveCount(1)
  await expect(controls.getByRole('button', { name: 'Minimize', exact: true })).toBeVisible()
  await expect(controls.getByRole('button', { name: 'Maximize', exact: true })).toBeVisible()
  await expect(controls.getByRole('button', { name: 'Close', exact: true })).toBeVisible()

  // Maximize & restore actually drive the BrowserWindow and update the button label.
  await controls.getByRole('button', { name: 'Maximize', exact: true }).click()
  await expect
    .poll(() =>
      session.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isMaximized()),
    )
    .toBe(true)
  await expect(controls.getByRole('button', { name: 'Restore', exact: true })).toBeVisible()
  await controls.getByRole('button', { name: 'Restore', exact: true }).click()
  await expect
    .poll(() =>
      session.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isMaximized()),
    )
    .toBe(false)
  await expect(controls.getByRole('button', { name: 'Maximize', exact: true })).toBeVisible()

  // Minimize, by the button or the menu, asks nothing of the window on sway.
  await session.app.evaluate(({ BrowserWindow }) => {
    Object.defineProperty(BrowserWindow.prototype, 'minimize', {
      configurable: true,
      writable: true,
      value: () => Object.assign(globalThis, { minimized: true }),
    })
  })
  const minimized = () => session.app.evaluate(() => 'minimized' in globalThis)
  await controls.getByRole('button', { name: 'Minimize', exact: true }).click()
  // Asked after the click, so answered once main has heard of that.
  await session.state()
  expect(await minimized()).toBe(false)
  await session.app.evaluate(({ BrowserWindow, Menu }) => {
    const items = Menu.getApplicationMenu()?.items.flatMap(({ submenu }) => submenu?.items ?? [])
    const item = items?.find(({ role }) => role === 'minimize')
    if (!item) throw new Error('No Minimize in the menu')
    item.click({}, BrowserWindow.getAllWindows()[0], undefined)
  })
  expect(await minimized()).toBe(false)

  // 2. Open project: Toolbar hosts Menu + Settings + WindowControls (exactly once)
  await session.chrome.evaluate((path) => window.gui.openRecent(path), session.fixture.root)
  await session.waitForPreview()
  const toolbar = session.chrome.locator('header').first()
  await expect(toolbar.getByRole('button', { name: 'Menu', exact: true })).toBeVisible()
  await expect(toolbar.getByRole('button', { name: 'Settings', exact: true })).toBeVisible()
  await expect(session.chrome.locator('[data-window-controls]')).toHaveCount(1)

  // 3. Multi-tab: controls move into the TabStrip and do not duplicate in Toolbar
  await session.chrome.evaluate(() => window.gui.newTab())
  const tabStrip = session.chrome.getByRole('navigation', { name: 'Tabs' })
  await expect(tabStrip).toBeVisible()
  await expect(tabStrip.getByRole('button', { name: 'Menu', exact: true })).toBeVisible()
  await expect(tabStrip.locator('[data-window-controls]')).toHaveCount(1)
  await expect(session.chrome.locator('[data-window-controls]')).toHaveCount(1)

  // Close the extra tab back to the project tab
  await session.chrome.evaluate(() => {
    window.gui.selectTab(document.querySelector('[data-tab]')?.getAttribute('data-tab') ?? '')
  })
  const tabs = (await session.state()).tabs
  if (tabs[1]) {
    await session.chrome.evaluate((id) => window.gui.closeTab(id), tabs[1].id)
  }
  await expect(tabStrip).toHaveCount(0)

  // 4. Focus mode: FocusBar hosts the only visible WindowControls (Toolbar stays hidden in DOM)
  await session.chrome.evaluate(() => window.gui.setFocusMode(true))
  await expect(
    session.chrome.getByRole('button', { name: 'Exit focus mode', exact: true }),
  ).toBeVisible()
  await expect(session.chrome.locator('[data-window-controls]:visible')).toHaveCount(1)
  await session.chrome.evaluate(() => window.gui.setFocusMode(false))

  // 5. Right-docked chat sidebar: open Settings via the title bar Settings button and dock chat right
  await toolbar.getByRole('button', { name: 'Settings', exact: true }).click()
  const settingsPage = await session.app.waitForEvent('window', (page) =>
    page.url().endsWith('/settings.html'),
  )
  await expect(settingsPage.locator('[data-window-controls]')).toHaveCount(1)
  await settingsPage.evaluate(() => {
    window.gui.setChatSidebarSide('right')
    window.gui.setChatDocked(true)
  })
  // Close Settings via its custom Close button (window closes synchronously during click)
  const settingsClosed = settingsPage.waitForEvent('close')
  await settingsPage
    .locator('[data-window-controls]')
    .getByRole('button', { name: 'Close', exact: true })
    .click()
    .catch(() => undefined)
  await settingsClosed
  await expect
    .poll(() =>
      session.app.evaluate(
        ({ BrowserWindow }) =>
          BrowserWindow.getAllWindows().filter((w) =>
            w.webContents.getURL().endsWith('/settings.html'),
          ).length,
      ),
    )
    .toBe(0)

  // Main chrome hides its controls while the right-docked chat sidebar owns the top-right corner
  await expect.poll(async () => (await session.state()).sidebarWidth).toBeGreaterThan(0)
  await expect(session.chrome.locator('[data-window-controls]')).toHaveCount(0)
  const chatMeta = (await session.chatSnapshot()).meta
  expect(chatMeta).toMatchObject({
    docked: true,
    sidebarSide: 'right',
    trafficLights: false,
    windowControls: true,
  })
  await expect(session.chat.locator('[data-window-controls]')).toHaveCount(1)

  // 6. Popped-out chat window: owns its own WindowControls and has no macOS trafficLights gap
  await session.chat.evaluate(() => window.gui.togglePopOut())
  await expect.poll(async () => (await session.chatSnapshot()).meta.popped).toBe(true)
  expect((await session.chatSnapshot()).meta).toMatchObject({
    popped: true,
    trafficLights: false,
    windowControls: true,
  })
  await expect(session.chat.locator('[data-window-controls]')).toHaveCount(1)
  // Main chrome takes its own controls back now that the sidebar is gone
  await expect(session.chrome.locator('[data-window-controls]')).toHaveCount(1)
  // Closing the popped-out chat via its Close button docks/returns it back into the main window
  await session.chat
    .locator('[data-window-controls]')
    .getByRole('button', { name: 'Close', exact: true })
    .click()
  await expect.poll(async () => (await session.chatSnapshot()).meta.popped).toBe(false)
})
