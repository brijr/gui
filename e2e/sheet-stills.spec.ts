import { expect } from '@playwright/test'
import { sleep, waitFor } from './helpers/env'
import type { GuiSession } from './helpers/session'
import { test } from './helpers/test'

/*
 * A sheet over the window (Keyboard shortcuts, Custom size…, a change's before and after)
 * keeps the window in sight under it, dimmed: main pictures the tab's views, the chrome draws
 * each picture where its view is, and only then do the views hide and the sheet open
 * (main/sheet-stills.ts, app/sheet-stills.tsx). Once it has faded out, the views come back over
 * their pictures, which go.
 */

type ElectronModule = typeof import('electron/main')

interface Rect {
  x: number
  y: number
  width: number
  height: number
}

interface ViewPlace {
  page: 'preview' | 'chat' | 'other'
  visible: boolean
  rect: Rect
}

/** How long main waits on the pictures (STILLS_WAIT_MS) before it opens a sheet without them. */
const WAITS_MS = 400
/**
 * The longest from the shortcut to the sheet starting to open: main's wait, and room for a slow
 * machine (here it opens in 50–100 ms).
 */
const OPENS_WITHIN_MS = 700

/** Runs in main: the window's views, bottom to top: whose page, whether it shows, where. */
function placeViews({ BrowserWindow, WebContentsView }: ElectronModule): ViewPlace[] {
  const win = BrowserWindow.getAllWindows().find((each) =>
    each.webContents.getURL().endsWith('/index.html'),
  )
  if (!win) return []
  return win.contentView.children.flatMap((child) => {
    if (child instanceof WebContentsView) {
      const url = child.webContents.getURL()
      const page = /^https?:/.test(url) ? 'preview' : url.endsWith('/chat.html') ? 'chat' : 'other'
      return [{ page, visible: child.getVisible(), rect: child.getBounds() } as const]
    }
    // The preview sits in its clipping View, the canvas's preview area: picture what shows.
    return child.children.flatMap((inner) => {
      if (!(inner instanceof WebContentsView)) return []
      if (!/^https?:/.test(inner.webContents.getURL())) return []
      const clip = child.getBounds()
      const local = inner.getBounds()
      const left = Math.max(clip.x, clip.x + local.x)
      const top = Math.max(clip.y, clip.y + local.y)
      const right = Math.min(clip.x + clip.width, clip.x + local.x + local.width)
      const bottom = Math.min(clip.y + clip.height, clip.y + local.y + local.height)
      return [
        {
          page: 'preview',
          visible: child.getVisible() && inner.getVisible(),
          rect: {
            x: left,
            y: top,
            width: Math.max(0, right - left),
            height: Math.max(0, bottom - top),
          },
        } as const,
      ]
    })
  })
}

/** Runs in main: what each view on screen shows now, and where it is. */
async function viewPictures({ BrowserWindow, WebContentsView }: ElectronModule) {
  const win = BrowserWindow.getAllWindows().find((each) =>
    each.webContents.getURL().endsWith('/index.html'),
  )
  const out: { rect: Rect; png: string }[] = []
  for (const child of win?.contentView.children ?? []) {
    if (!child.getVisible()) continue
    if (child instanceof WebContentsView) {
      const rect = child.getBounds()
      if (rect.width < 2 || rect.height < 2) continue
      out.push({ rect, png: (await child.webContents.capturePage()).toDataURL() })
      continue
    }
    // The preview sits in its clipping View: picture only the part in sight.
    for (const inner of child.children) {
      if (!(inner instanceof WebContentsView) || !inner.getVisible()) continue
      const clip = child.getBounds()
      const local = inner.getBounds()
      const left = Math.max(clip.x, clip.x + local.x)
      const top = Math.max(clip.y, clip.y + local.y)
      const right = Math.min(clip.x + clip.width, clip.x + local.x + local.width)
      const bottom = Math.min(clip.y + clip.height, clip.y + local.y + local.height)
      const rect = { x: left, y: top, width: right - left, height: bottom - top }
      if (rect.width < 2 || rect.height < 2) continue
      const png = (
        await inner.webContents.capturePage({
          x: left - (clip.x + local.x),
          y: top - (clip.y + local.y),
          width: rect.width,
          height: rect.height,
        })
      ).toDataURL()
      out.push({ rect, png })
    }
  }
  return out
}

/** Runs in the chrome: the pictures drawn under a sheet, where each is. */
function stillPlaces(): Rect[] {
  return [...document.querySelectorAll('[data-sheet-stills] canvas')].map((canvas) => {
    const { x, y, width, height } = canvas.getBoundingClientRect()
    return { x, y, width, height }
  })
}

/**
 * Runs in the chrome: each view's own picture against the one drawn under the sheet at its
 * place, pixel by pixel (0–255 apart in each channel): null where none is drawn there.
 */
async function matchStills(views: { rect: Rect; png: string }[]) {
  const canvases = [...document.querySelectorAll<HTMLCanvasElement>('[data-sheet-stills] canvas')]
  const pixels = (source: CanvasImageSource, width: number, height: number) => {
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    if (!ctx) throw new Error('2d canvas is unavailable')
    ctx.drawImage(source, 0, 0)
    return ctx.getImageData(0, 0, width, height).data
  }
  const out = []
  for (const { rect, png } of views) {
    const still = canvases.find((canvas) => {
      const box = canvas.getBoundingClientRect()
      return (
        box.x === rect.x &&
        box.y === rect.y &&
        box.width === rect.width &&
        box.height === rect.height
      )
    })
    if (!still) {
      out.push(null)
      continue
    }
    const image = new Image()
    image.src = png
    await image.decode()
    const size = { width: still.width, height: still.height }
    const own = { width: image.width, height: image.height }
    if (size.width !== own.width || size.height !== own.height) {
      out.push({ size, own, mean: 255, far: 1 })
      continue
    }
    const drawn = pixels(still, size.width, size.height)
    const shown = pixels(image, size.width, size.height)
    let sum = 0
    let far = 0
    for (let i = 0; i < drawn.length; i++) {
      const apart = Math.abs((drawn[i] ?? 0) - (shown[i] ?? 0))
      sum += apart
      if (apart > 48) far++
    }
    out.push({ size, own, mean: sum / drawn.length, far: far / drawn.length })
  }
  return out
}

/**
 * Opens a sheet from its menu item, as its shortcut does, and how long it took to start
 * opening: from the item's click in main to the dialog's `open` in the chrome (one clock).
 */
async function openTimed(session: GuiSession, label = 'Keyboard Shortcuts') {
  await session.chrome.evaluate(() => {
    const store = window as unknown as { guiSheetOpened?: number }
    store.guiSheetOpened = undefined
    const observer = new MutationObserver(() => {
      if (!document.querySelector('dialog[open]')) return
      store.guiSheetOpened = performance.timeOrigin + performance.now()
      observer.disconnect()
    })
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['open'],
    })
  })
  const clicked = await session.app.evaluate(clickMenu, { label, times: 1 })
  const opened = await waitFor(
    () =>
      session.chrome.evaluate(
        () => (window as unknown as { guiSheetOpened?: number }).guiSheetOpened,
      ),
    'the sheet to open',
  )
  return opened - clicked
}

/** Runs in main: clicks a menu item `times` times in a row, and when it started (epoch ms). */
function clickMenu({ Menu }: ElectronModule, { label, times }: { label: string; times: number }) {
  const find = (items: Electron.MenuItem[]): Electron.MenuItem | undefined => {
    for (const item of items) {
      if (item.label === label && item.visible) return item
      const inner = item.submenu && find(item.submenu.items)
      if (inner) return inner
    }
    return undefined
  }
  const item = find(Menu.getApplicationMenu()?.items ?? [])
  if (!item) throw new Error(`No menu item "${label}"`)
  const at = performance.timeOrigin + performance.now()
  for (let i = 0; i < times; i++) item.click()
  return at
}

/** The preview and the chat, shown or hidden as `visible` says. */
async function viewsShow(session: GuiSession, visible: boolean) {
  const views = await session.app.evaluate(placeViews)
  const ours = views.filter((view) => view.page !== 'other')
  return ours.length === 2 && ours.every((view) => view.visible === visible)
}

async function stillCount(session: GuiSession) {
  return (await session.chrome.evaluate(stillPlaces)).length
}

/** Waits for the window to rest: no preview morph, and the views where they'll stay. */
async function settled(session: GuiSession) {
  let last = ''
  await waitFor(
    async () => {
      const now = await session.app.evaluate(({ BrowserWindow }) => ({
        morphing: ((globalThis as { guiMorphing?: Set<number> }).guiMorphing?.size ?? 0) > 0,
        views: BrowserWindow.getAllWindows().map((win) =>
          win.contentView.children.flatMap((child) =>
            [child, ...child.children].map((v) => v.getBounds()),
          ),
        ),
      }))
      const json = JSON.stringify(now.views)
      const still = !now.morphing && json === last
      last = json
      return still
    },
    'the window to rest',
    { interval: 300 },
  )
}

/**
 * Opens Keyboard shortcuts over the page and the chat: pictures where the views were, to the
 * pixel, the views hidden while it's open and back after it, the pictures gone with it. Then
 * again a few times, timed.
 */
async function sheetOverPictures(session: GuiSession, label: string) {
  await settled(session)
  // The page can be on its way again: Vite may restart itself just after it starts.
  await waitFor(() => viewsShow(session, true), 'the views')
  // The chat's card about signing in comes once the agents are checked, and fades in.
  await waitFor(async () => {
    const { agents } = await session.state()
    const launched = agents.filter(({ id, enabled }) => enabled && /^(?:claude|codex)$/.test(id))
    return launched.every(({ status }) => status !== 'unknown' && status !== 'checking')
  }, 'the agents to be checked')
  let last = ''
  const pictures = await waitFor(
    async () => {
      const now = await session.app.evaluate(viewPictures)
      const rests = JSON.stringify(now) === last
      last = JSON.stringify(now)
      return rests ? now : null
    },
    'the page and the chat to look the same twice',
    { interval: 300 },
  )
  const waits = [await openTimed(session)]
  const sheet = session.chrome.getByRole('dialog', { name: 'Keyboard shortcuts' })
  await expect(sheet).toBeVisible()
  // Under it, the views are hidden, and a picture of each is where it was, the same size.
  expect(await viewsShow(session, false)).toBe(true)
  const places = await session.chrome.evaluate(stillPlaces)
  expect(places).toEqual(pictures.map(({ rect }) => rect))
  // Showing what the view did, at its resolution (the page's JPEG is a few levels off here
  // and there; the chat's PNG is exact).
  const matched = await session.chrome.evaluate(matchStills, pictures)
  for (const match of matched) {
    expect(match, label).not.toBeNull()
    expect(match?.size, label).toEqual(match?.own)
    expect(match?.mean, label).toBeLessThan(1.5)
    expect(match?.far, label).toBeLessThan(0.002)
  }
  await session.shot(`${label}-shortcuts`)

  // Esc closes it: the views come back, and then their pictures go.
  await session.chrome.keyboard.press('Escape')
  await expect(sheet).toHaveCount(0)
  await waitFor(() => viewsShow(session, true), 'the views back')
  await waitFor(async () => (await stillCount(session)) === 0, 'the pictures gone')

  let without = 0
  for (let i = 0; i < 5; i++) {
    const wait = await openTimed(session)
    waits.push(wait)
    await expect(sheet).toBeVisible()
    // The first time an app runs on a GitHub Mac, one picture can take from 0.4 to 2.2 s. Then,
    // once, the sheet may open without, but not before main has waited.
    const count = await stillCount(session)
    if (count === 0 && wait >= WAITS_MS && without === 0) without++
    else expect(count, `pictures after ${Math.round(wait)} ms`).toBe(pictures.length)
    await session.chrome.keyboard.press('Escape')
    await expect(sheet).toHaveCount(0)
    await waitFor(async () => (await stillCount(session)) === 0, 'the pictures gone')
    await waitFor(() => viewsShow(session, true), 'the views back')
  }
  console.log(`[e2e] ${label}: from ⌘/ to the sheet opening, ms`, waits.map(Math.round))
  test.info().annotations.push({
    type: 'wait',
    description: `${label}: ${waits.map(Math.round).join(', ')} ms`,
  })
  for (const wait of waits) expect(wait, label).toBeLessThan(OPENS_WITHIN_MS)
}

test('a sheet opens over pictures of the page and the floating chat, where they were', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  await session.expandChat()
  await sheetOverPictures(session, 'floating')
})

test('a sheet opens over pictures of the page and the chat sidebar, where they were', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite', prefs: { chatSidebar: true } })
  await session.waitForPreview()
  await sheetOverPictures(session, 'sidebar')
})

test('a device’s frame stays around its picture under a sheet', async ({ launch }) => {
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  await session.expandChat()
  await session.chrome.evaluate(() => window.gui.setViewport('mobile'))
  await waitFor(async () => (await session.state()).preview.frame?.viewport === 'mobile', 'mobile')
  await settled(session)
  const frame = session.chrome.locator('[data-device-frame]')
  const before = await frame.boundingBox()
  expect(before).not.toBeNull()
  await openTimed(session)
  const sheet = session.chrome.getByRole('dialog', { name: 'Keyboard shortcuts' })
  await expect(sheet).toBeVisible()
  expect(await stillCount(session)).toBeGreaterThan(0)
  expect(await frame.boundingBox()).toEqual(before)
  await session.shot('frame-shortcuts')
  await session.chrome.keyboard.press('Escape')
  await expect(sheet).toHaveCount(0)
  await waitFor(() => viewsShow(session, true), 'the views back')
  await waitFor(async () => (await stillCount(session)) === 0, 'the pictures gone')
  expect(await frame.boundingBox()).toEqual(before)
})

test('a sheet opens in time without pictures when they can’t be had', async ({ launch }) => {
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  await session.expandChat()
  await settled(session)
  const sheet = session.chrome.getByRole('dialog', { name: 'Keyboard shortcuts' })
  // The page's capture fails, then never comes back: the sheet opens as it did without
  // pictures, over the empty window.
  for (const capture of ['fails', 'hangs'] as const) {
    await session.app.evaluate(({ webContents }, capture) => {
      const preview = webContents.getAllWebContents().find((wc) => /^https?:/.test(wc.getURL()))
      if (!preview) throw new Error('No preview')
      Object.assign(preview, {
        capturePage:
          capture === 'fails'
            ? () => Promise.reject(new Error('No picture'))
            : () => new Promise(() => undefined),
      })
    }, capture)
    const wait = await openTimed(session)
    await expect(sheet).toBeVisible()
    expect(wait, capture).toBeLessThan(OPENS_WITHIN_MS)
    console.log(
      `[e2e] the page's capture ${capture}: the sheet opened after ${Math.round(wait)} ms`,
    )
    expect(await viewsShow(session, false)).toBe(true)
    expect(await stillCount(session)).toBe(0)
    await session.chrome.keyboard.press('Escape')
    await expect(sheet).toHaveCount(0)
    await waitFor(() => viewsShow(session, true), 'the views back')
    expect(await stillCount(session)).toBe(0)
    await session.app.evaluate(({ webContents }) => {
      const preview = webContents.getAllWebContents().find((wc) => /^https?:/.test(wc.getURL()))
      if (preview) Reflect.deleteProperty(preview, 'capturePage')
    })
  }
})

test('opening and closing quickly, one sheet for another, or a window that changes under one leaves nothing behind', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  await session.expandChat()
  await settled(session)
  const shortcuts = session.chrome.getByRole('dialog', { name: 'Keyboard shortcuts' })
  const nothingLeft = async () => {
    await waitFor(
      async () =>
        (await viewsShow(session, true)) &&
        (await stillCount(session)) === 0 &&
        (await session.chrome.locator('dialog').count()) === 0,
      'the views back, and no picture or sheet left',
    )
  }

  // ⌘/ twice at once: it closes before it has opened, and the views never leave.
  await session.app.evaluate(clickMenu, { label: 'Keyboard Shortcuts', times: 2 })
  await sleep(400)
  expect((await session.state()).shortcutsOpen).toBe(false)
  await nothingLeft()

  // Closed, then opened again as it fades out: it opens over the same pictures.
  await openTimed(session)
  await expect(shortcuts).toBeVisible()
  const pictures = await stillCount(session)
  expect(pictures).toBeGreaterThan(0)
  await session.chrome.keyboard.press('Escape')
  await session.app.evaluate(clickMenu, { label: 'Keyboard Shortcuts', times: 1 })
  await expect(shortcuts).toBeVisible()
  expect(await viewsShow(session, false)).toBe(true)
  expect(await stillCount(session)).toBe(pictures)

  // Custom size… in its place: the same pictures stay under it.
  await session.chrome.evaluate(() => window.gui.setViewportSheetOpen(true))
  const custom = session.chrome.getByRole('dialog', { name: 'Custom size' })
  await expect(custom).toBeVisible()
  await expect(shortcuts).toHaveCount(0)
  expect(await stillCount(session)).toBe(pictures)
  await session.chrome.keyboard.press('Escape')
  await nothingLeft()

  // The window resized under it: the pictures no longer fit, so they go; the sheet stays.
  await openTimed(session)
  await expect(shortcuts).toBeVisible()
  expect(await stillCount(session)).toBe(pictures)
  await session.app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows().find((each) =>
      each.webContents.getURL().endsWith('/index.html'),
    )
    const [width = 0, height = 0] = win?.getContentSize() ?? []
    win?.setContentSize(width - 120, height - 80)
  })
  await waitFor(async () => (await stillCount(session)) === 0, 'the pictures gone')
  await expect(shortcuts).toBeVisible()
  expect(await viewsShow(session, false)).toBe(true)
  await session.chrome.keyboard.press('Escape')
  await nothingLeft()

  // The appearance changed under it: the same.
  await settled(session)
  await openTimed(session)
  await expect(shortcuts).toBeVisible()
  expect(await stillCount(session)).toBe(pictures)
  await session.chrome.emulateMedia({ colorScheme: 'dark' })
  await waitFor(async () => (await stillCount(session)) === 0, 'the pictures gone')
  await expect(shortcuts).toBeVisible()
  await session.chrome.emulateMedia({ colorScheme: 'light' })
  await session.chrome.keyboard.press('Escape')
  await nothingLeft()

  // Another tab shown under it (a new one, with no views): the same, and the sheet stays.
  await openTimed(session)
  await expect(shortcuts).toBeVisible()
  await session.app.evaluate(clickMenu, { label: 'New Tab', times: 1 })
  await waitFor(async () => (await session.state()).tabs.length === 2, 'a second tab')
  await waitFor(async () => (await stillCount(session)) === 0, 'the pictures gone')
  await expect(shortcuts).toBeVisible()
  await session.chrome.keyboard.press('Escape')
  await expect(shortcuts).toHaveCount(0)
  // The start screen has no views to picture: the sheet opens there at once, as before.
  expect(await openTimed(session)).toBeLessThan(OPENS_WITHIN_MS)
  await expect(shortcuts).toBeVisible()
  expect(await stillCount(session)).toBe(0)
  await session.chrome.keyboard.press('Escape')
  await expect(shortcuts).toHaveCount(0)
})
