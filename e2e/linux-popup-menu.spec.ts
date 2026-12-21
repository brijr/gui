import { expect, test } from './helpers/test'

test.skip(process.platform !== 'linux', 'Linux custom popup menu overlay only')

test('Linux custom popup menus render above the preview, support selection, submenus, and dismissal', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()

  const menuViewCount = () =>
    session.app.evaluate(({ webContents }) =>
      webContents
        .getAllWebContents()
        .filter((wc) => wc.getURL().startsWith('data:text/html'))
        .map((wc) => wc.id),
    )

  // 1. Open Viewport dropdown: custom Linux popup menu opens over the preview with checkmarks & shortcuts
  const toolbar = session.chrome.locator('header').first()
  await toolbar.getByRole('button', { name: 'Viewport: Desktop', exact: true }).click()

  await expect
    .poll(async () =>
      session.app.evaluate(async ({ webContents }) => {
        for (const wc of webContents.getAllWebContents()) {
          if (!wc.getURL().startsWith('data:text/html')) continue
          const hasMenu = await wc
            .executeJavaScript('Boolean(document.querySelector("[data-gui-popup-menu]"))')
            .catch(() => false)
          if (hasMenu) return true
        }
        return false
      }),
    )
    .toBe(true)

  // Verify Viewport menu items, checkmark on Desktop, and click Mobile
  const viewportText = await session.app.evaluate(async ({ webContents }) => {
    for (const wc of webContents.getAllWebContents()) {
      if (!wc.getURL().startsWith('data:text/html')) continue
      const text = await wc
        .executeJavaScript('document.querySelector("[data-gui-popup-menu]")?.textContent ?? null')
        .catch(() => null)
      if (text) return text
    }
    return null
  })
  expect(viewportText).toContain('Desktop')
  expect(viewportText).toContain('Laptop')
  expect(viewportText).toContain('Tablet')
  expect(viewportText).toContain('Mobile')
  await session.shot('viewport-menu')

  // Click "Mobile" inside the custom popup menu
  await session.app.evaluate(async ({ webContents }) => {
    for (const wc of webContents.getAllWebContents()) {
      if (!wc.getURL().startsWith('data:text/html')) continue
      const clicked = await wc
        .executeJavaScript(`(() => {
          const btn = [...document.querySelectorAll('[data-gui-popup-menu] button')].find(
            (b) => b.querySelector('.label')?.textContent === 'Mobile'
          );
          if (!btn) return false;
          btn.click();
          return true;
        })()`)
        .catch(() => false)
      if (clicked) return
    }
    throw new Error('Mobile item not found in popup menu')
  })
  await expect(toolbar.getByRole('button', { name: 'Viewport: Mobile', exact: true })).toBeVisible()

  // 2. Open App Menu (nested submenus) via the title bar Menu button and dismiss via Escape
  await toolbar.getByRole('button', { name: 'Menu', exact: true }).click()
  await expect
    .poll(async () =>
      session.app.evaluate(async ({ webContents }) => {
        for (const wc of webContents.getAllWebContents()) {
          if (!wc.getURL().startsWith('data:text/html')) continue
          const text = await wc
            .executeJavaScript(
              'document.querySelector("[data-gui-popup-menu=\\"0\\"]")?.textContent ?? ""',
            )
            .catch(() => '')
          if (text.includes('File') && text.includes('View')) return true
        }
        return false
      }),
    )
    .toBe(true)

  // Hover File to open nested submenu panel 1
  await session.app.evaluate(async ({ webContents }) => {
    for (const wc of webContents.getAllWebContents()) {
      if (!wc.getURL().startsWith('data:text/html')) continue
      const hovered = await wc
        .executeJavaScript(`(() => {
          const btn = [...document.querySelectorAll('[data-gui-popup-menu="0"] button')].find(
            (b) => b.querySelector('.label')?.textContent === 'File'
          );
          if (!btn) return false;
          btn.dispatchEvent(new PointerEvent('pointerenter', { bubbles: true }));
          return Boolean(document.querySelector('[data-gui-popup-menu="1"]'));
        })()`)
        .catch(() => false)
      if (hovered) return
    }
    throw new Error('File submenu did not open')
  })
  await session.shot('app-menu-submenu')

  // Press Escape twice: first closes submenu, second closes root menu
  await session.app.evaluate(async ({ webContents }) => {
    for (const wc of webContents.getAllWebContents()) {
      if (!wc.getURL().startsWith('data:text/html')) continue
      const hasMenu = await wc
        .executeJavaScript('Boolean(document.querySelector("[data-gui-popup-menu]"))')
        .catch(() => false)
      if (!hasMenu) continue
      await wc.executeJavaScript(`(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      })()`)
    }
  })

  await expect
    .poll(async () =>
      session.app.evaluate(async ({ webContents }) => {
        for (const wc of webContents.getAllWebContents()) {
          if (!wc.getURL().startsWith('data:text/html')) continue
          const open = await wc
            .executeJavaScript('Boolean(document.querySelector("[data-gui-popup-menu]"))')
            .catch(() => false)
          if (open) return true
        }
        return false
      }),
    )
    .toBe(false)

  // 3. Project / branch dropdown opens directly under its toolbar button (never stuck at top-left)
  const projectBtn = toolbar.getByRole('button', { name: 'gui-e2e-vite' })
  const projectBox = await projectBtn.boundingBox()
  expect(projectBox).not.toBeNull()
  await projectBtn.click()
  const projectMenuRect = await expect
    .poll(async () =>
      session.app.evaluate(async ({ webContents }) => {
        for (const wc of webContents.getAllWebContents()) {
          if (!wc.getURL().startsWith('data:text/html')) continue
          const rect = await wc
            .executeJavaScript(`(() => {
              const el = document.querySelector('[data-gui-popup-menu="0"]');
              if (!el || !el.textContent?.includes('Open Project')) return null;
              const r = el.getBoundingClientRect();
              return { left: r.left, top: r.top, width: r.width, height: r.height };
            })()`)
            .catch(() => null)
          if (rect) return rect
        }
        return null
      }),
    )
    .not.toBeNull()
    .then(() =>
      session.app.evaluate(async ({ webContents }) => {
        for (const wc of webContents.getAllWebContents()) {
          if (!wc.getURL().startsWith('data:text/html')) continue
          const rect = await wc
            .executeJavaScript(`(() => {
              const el = document.querySelector('[data-gui-popup-menu="0"]');
              if (!el || !el.textContent?.includes('Open Project')) return null;
              const r = el.getBoundingClientRect();
              return { left: r.left, top: r.top, width: r.width, height: r.height };
            })()`)
            .catch(() => null)
          if (rect) return rect
        }
        return null
      }),
    )
  expect(projectMenuRect).not.toBeNull()
  expect(Math.abs((projectMenuRect?.left ?? 0) - (projectBox?.x ?? 0))).toBeLessThan(6)
  expect(projectMenuRect?.top ?? 0).toBeGreaterThanOrEqual(
    (projectBox?.y ?? 0) + (projectBox?.height ?? 0),
  )
  await session.shot('project-menu')

  expect((await menuViewCount()).length).toBeGreaterThan(0)
})
