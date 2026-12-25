import { readFileSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { agentName, type DevServerStatus } from '../src/shared/types'
import { sleep, TAKES_FOCUS, takesFocus, waitFor } from './helpers/env'
import { devServerPids, killAll, pidsInDirectory } from './helpers/processes'
import { restartingApp } from './helpers/restarting-app'
import type { GuiSession } from './helpers/session'
import { expect, test } from './helpers/test'

// The window's chrome around the preview: the toolbar (the project menu, then for a project
// its navigation, the address led by the dev server's status, viewport, screenshot, Select
// and chat), the canvas's states, the drawer's dev server output, and the chat's ⌘B and ⌘L.

/** What Playwright passes to `app.evaluate` callbacks. */
type ElectronModule = typeof import('electron/main')

/** State the main-process stub below keeps on `globalThis`. */
interface MenuStore {
  /** Label of the dev-server menu item to choose next */
  guiMenuChoice?: string | null
  guiMenuStubbed?: boolean
  /** The items the dev-server menu offered last time */
  guiMenuItems?: string[]
}

/**
 * Runs in main: answers the next dev-server menu with `label` instead of showing it, and
 * records what it offered. The menu is built from the real template; only `popup`, which no
 * test can click, is replaced.
 */
function answerDevServerMenu({ Menu }: ElectronModule, label: string) {
  const store = globalThis as unknown as MenuStore
  store.guiMenuChoice = label
  if (store.guiMenuStubbed) return
  store.guiMenuStubbed = true
  const build = Menu.buildFromTemplate.bind(Menu)
  Menu.buildFromTemplate = (template) => {
    const menu = build(template)
    const choice = store.guiMenuChoice
    if (!choice || !menu.items.some((item) => item.label === 'Stop Dev Server')) return menu
    menu.popup = (options) => {
      store.guiMenuChoice = null
      store.guiMenuItems = menu.items
        .filter((item) => item.type !== 'separator')
        .map((i) => i.label)
      menu.items.find((item) => item.label === choice && item.enabled)?.click()
      options?.callback?.()
    }
    return menu
  }
}

/** What the window drew, one entry each time it changed (`recordFrames`). */
interface Frame {
  /** The bar under a page still on screen (drawer.tsx `StoppedBar`) */
  bar: boolean
  /** The "Your app stopped" card on the canvas */
  card: boolean
  /** The dimmed picture of the page */
  still: boolean
  /** The canvas's height, which the bar takes from */
  height: number
}

type Recorded = { guiFrames: Frame[]; guiBarInserted: boolean }

/**
 * In the window: notes what each frame shows, from now on, into `guiFrames` (a frame like the
 * one before isn't noted again), and in `guiBarInserted` whether the bar was put in the page
 * at all, drawn or not.
 */
function recordFrames() {
  const store = window as unknown as Recorded
  store.guiFrames = []
  store.guiBarInserted = false
  const barShown = () => document.body.textContent?.includes('Your app stopped with an error.')
  new MutationObserver(() => {
    if (barShown()) store.guiBarInserted = true
  }).observe(document.body, { childList: true, subtree: true, characterData: true })
  let last = ''
  const note = () => {
    const main = document.querySelector('main')
    const frame: Frame = {
      bar: !!barShown(),
      card: !!main?.textContent?.includes('Your app stopped'),
      still: !!document.querySelector('[data-preview-still]'),
      height: Math.round(main?.getBoundingClientRect().height ?? 0),
    }
    const key = JSON.stringify(frame)
    if (key !== last) store.guiFrames.push(frame)
    last = key
    requestAnimationFrame(note)
  }
  requestAnimationFrame(note)
}

/** Clicks a visible item of the app menu by label, as the user would in the menu bar. */
function clickMenu(session: GuiSession, label: string) {
  return session.app.evaluate(({ Menu }, name) => {
    const find = (items: Electron.MenuItem[]): Electron.MenuItem | undefined => {
      for (const item of items) {
        if (item.label === name && item.visible) return item
        const inner = item.submenu && find(item.submenu.items)
        if (inner) return inner
      }
      return undefined
    }
    const item = find(Menu.getApplicationMenu()?.items ?? [])
    if (!item) throw new Error(`No menu item "${name}"`)
    item.click()
  }, label)
}

/** A loopback port nothing listens on (until the test does). */
function freePort() {
  return new Promise<number>((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close(() => resolve(port))
    })
  })
}

const toolbar = (session: GuiSession) => session.chrome.getByRole('banner')
const serverStatus = (session: GuiSession) =>
  toolbar(session).getByRole('button', { name: /^Dev server: / })
const address = (session: GuiSession) => toolbar(session).getByLabel('App address')
/** The drawer's Dev server tab, shown; there only while the drawer is open. */
const logsTab = (session: GuiSession) =>
  session.chrome.getByRole('tab', { name: 'Dev server', selected: true })
/** The drawer is open on the dev server's output. */
const logsOpen = async (session: GuiSession) => {
  const { drawer } = await session.state()
  return drawer.open && drawer.tab === 'server'
}
const drawerOpen = async (session: GuiSession) => (await session.state()).drawer.open

/** The preview as the window had it, each time it changed (`recordPreview`). */
interface Shown {
  /** When, in ms from the start of the recording */
  at: number
  status: DevServerStatus
  visible: boolean
  /** The message of the card that says the app couldn't load, while it shows */
  error: string | null
}

/** In the window: notes the dev server's status and the preview each time they change. */
function recordPreview() {
  const store = window as unknown as { guiShown: Shown[] }
  store.guiShown = []
  const start = performance.now()
  let last = ''
  window.gui.onState(({ devServer, preview }) => {
    const shown = {
      status: devServer.status,
      visible: preview.visible,
      error: preview.error?.message ?? null,
    }
    const key = JSON.stringify(shown)
    if (key === last) return
    last = key
    store.guiShown.push({ at: Math.round(performance.now() - start), ...shown })
  })
}

const recordedPreview = (session: GuiSession) =>
  session.chrome.evaluate(() => (window as unknown as { guiShown: Shown[] }).guiShown)

/**
 * In Gui's main process, from now on: the address of each page that fails to load in the
 * window's views, after Gui has heard of it (its own listeners come first).
 */
async function recordFailedLoads(session: GuiSession) {
  await session.app.evaluate(({ webContents }) => {
    const store = globalThis as unknown as { guiFailedLoads: string[] }
    store.guiFailedLoads = []
    for (const contents of webContents.getAllWebContents()) {
      contents.on('did-fail-load', (_event, code, _description, url, isMainFrame) => {
        // -3 is a load that another one took over.
        if (isMainFrame && code !== -3) store.guiFailedLoads.push(url)
      })
    }
  })
}

const forgetFailedLoads = (session: GuiSession) =>
  session.app.evaluate(() => {
    ;(globalThis as unknown as { guiFailedLoads: string[] }).guiFailedLoads = []
  })

/** Gui waits for the app's page: its load failed while the server runs, and no error shows. */
async function waitingForPage(session: GuiSession) {
  const failed = await session.app.evaluate(
    () => (globalThis as unknown as { guiFailedLoads: string[] }).guiFailedLoads.length,
  )
  const { devServer, preview } = await session.state()
  const waiting = devServer.status === 'running' && !preview.visible && !preview.error
  return failed > 0 && waiting ? devServer : null
}

/**
 * Listens at `url`'s port, on both loopback addresses, for `ms`: how many requests came. A
 * preview still waiting for the app there would load its page.
 */
async function requestsAt(url: string, ms: number) {
  const port = Number(new URL(url).port)
  let requests = 0
  const servers = ['127.0.0.1', '::1'].map((host) => {
    const server = createHttpServer((_request, response) => {
      requests++
      response.setHeader('Content-Type', 'text/html')
      response.end('<h1>Something else</h1>')
    })
    return new Promise<typeof server>((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, host, () => resolve(server))
    })
  })
  const listening = await Promise.all(servers)
  await sleep(ms)
  await Promise.all(listening.map((server) => new Promise((done) => server.close(done))))
  return requests
}

test('preview history stops before the internal blank page and reload recovers a stranded preview', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  const running = await session.waitForPreview()
  const first = running.preview.url ?? ''
  const back = toolbar(session).getByRole('button', { name: 'Back', exact: true })
  const forward = toolbar(session).getByRole('button', { name: 'Forward', exact: true })
  // Back and Forward are in the address field only while there's somewhere to go.
  await expect(back).toHaveCount(0)
  await expect(forward).toHaveCount(0)

  const second = new URL('/second', first).href
  await address(session).fill(second)
  await address(session).press('Enter')
  await expect(address(session)).toHaveValue(second)
  await expect(back).toBeEnabled()
  await back.click()
  await expect(address(session)).toHaveValue(first)
  await expect(back).toHaveCount(0)
  // A repeated Back request cannot enter Electron's initial about:blank entry.
  await session.chrome.evaluate(() => window.gui.back())
  const preview = await session.previewPage()
  await expect(preview).toHaveURL(first)
  await expect(forward).toBeEnabled()
  await forward.click()
  await expect(preview).toHaveURL(second)

  // Recreate a preview already stranded by the old Back behavior. Its last app address
  // remains in Gui's state, so the visible Reload action must restore that address.
  await session.app.evaluate(async ({ webContents }, url) => {
    const page = webContents.getAllWebContents().find((wc) => wc.getURL() === url)
    if (!page) throw new Error('The preview is missing')
    await page.loadURL('about:blank')
  }, second)
  await expect(preview).toHaveURL('about:blank')
  await expect(address(session)).toHaveValue(second)
  await toolbar(session).getByRole('button', { name: 'Reload preview', exact: true }).click()
  await expect(preview).toHaveURL(second)
  await expect(preview.getByRole('heading', { name: 'Gui Vite fixture' })).toBeVisible()
})

test('the start tab offers project actions; a project fills the toolbar, without the agent menu', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite', open: 'recent' })
  const { root } = session.fixture
  // A dev script that takes a moment, so the starting state can be seen.
  const pkg = join(root, 'package.json')
  writeFileSync(pkg, readFileSync(pkg, 'utf8').replace('"dev": "vite"', '"dev": "sleep 4 && vite"'))

  // Before opening a project, its actions live on the start screen.
  await expect(toolbar(session)).toHaveCount(0)
  await expect(
    session.chrome.getByRole('button', { name: 'Open project…', exact: true }),
  ).toBeVisible()
  await expect(address(session)).toHaveCount(0)
  await expect(toolbar(session).getByRole('button', { name: /^Viewport: / })).toHaveCount(0)
  await session.shot('start-tab')

  await session.chrome.evaluate((path) => window.gui.openRecent(path), root)
  // Starting: the status says so, and the field shows no address it doesn't have.
  await expect(serverStatus(session)).toHaveAccessibleName('Dev server: Starting…')
  await expect(address(session)).toHaveValue('')
  await expect(address(session)).toHaveAttribute('placeholder', 'Starting…')
  // Alone in the window, a message sits near its middle however short its words are.
  const canvas = session.chrome.getByRole('main')
  const area = await canvas.boundingBox()
  const words = await canvas.getByText('Starting your app…', { exact: true }).boundingBox()
  if (!area || !words) throw new Error('no message while the app starts')
  expect(Math.abs(words.x + words.width / 2 - (area.x + area.width / 2))).toBeLessThan(48)
  await session.shot('starting')

  const state = await session.waitForPreview()
  await expect(serverStatus(session)).toHaveAccessibleName('Dev server: Running')
  await expect(address(session)).toHaveValue(state.preview.url ?? '')
  const bar = toolbar(session)
  await expect(bar.getByRole('button', { name: 'gui-e2e-vite' })).toBeVisible()
  for (const name of ['Reload preview', 'Screenshot', 'Hide chat']) {
    await expect(bar.getByRole('button', { name, exact: true })).toBeVisible()
  }
  // No history yet: no Back or Forward sitting there disabled.
  for (const name of ['Back', 'Forward']) {
    await expect(bar.getByRole('button', { name, exact: true })).toHaveCount(0)
  }
  // Each names its shortcut in its tooltip, and to assistive tech.
  // The chat shows, so its button says what a click does: hide it.
  const chat = bar.getByRole('button', { name: 'Hide chat', exact: true })
  await expect(chat).toHaveAttribute('title', 'Hide chat (⌘B)')
  await expect(chat).toHaveAttribute('aria-keyshortcuts', 'Meta+B')
  await expect(bar.getByRole('button', { name: 'Viewport: Desktop', exact: true })).toBeVisible()
  await expect(bar.getByRole('button', { name: 'Design mode', exact: true })).toBeVisible()
  // The agent is switched from the chat's header (and the start screen), not the toolbar.
  await expect(bar.getByRole('button', { name: agentName(state.agentId) })).toHaveCount(0)
  await session.shot('running')
})

test('a start command that exits cleanly before the app came up is a failed start, with a fix', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite', open: 'recent' })
  const { root } = session.fixture
  // Exits 0 without ever serving anything.
  const pkg = join(root, 'package.json')
  writeFileSync(
    pkg,
    readFileSync(pkg, 'utf8').replace('"dev": "vite"', '"dev": "echo Error: nothing to serve"'),
  )
  await session.chrome.evaluate((path) => window.gui.openRecent(path), root)
  const state = await waitFor(async () => {
    const state = await session.state()
    return state.devServer.status === 'exited' ? state : null
  }, 'the start command to exit')
  expect(state.devServer.exitCode).toBe(0)
  expect(state.devServer.cameUp).toBe(false)
  await expect(serverStatus(session)).toHaveAccessibleName('Dev server: Stopped with an error')
  const canvas = session.chrome.getByRole('main')
  await expect(canvas.getByText('Your app stopped', { exact: true })).toBeVisible()
  await expect(canvas).toContainText('nothing to serve')
  await expect(canvas).not.toContainText('without an error')
  await expect(canvas.getByRole('button', { name: /^Fix with / })).toBeVisible()
})

test('logs open in the drawer from the status menu and ⌘J; a crash dims the page under a card that offers them', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  const { root } = session.fixture

  // Closed, nothing of the logs shows under the canvas.
  expect(await drawerOpen(session)).toBe(false)
  await expect(logsTab(session)).toHaveCount(0)

  // The address bar's status opens the dev-server menu, whose "Show Logs" opens the drawer on
  // the dev server's output.
  await session.app.evaluate(answerDevServerMenu, 'Show Logs')
  await serverStatus(session).click()
  await waitFor(() => logsOpen(session), 'the logs to open from the status menu')
  await expect(logsTab(session)).toBeVisible()
  const offered = await session.app.evaluate(
    () => (globalThis as unknown as MenuStore).guiMenuItems,
  )
  expect(offered).toEqual(['Restart Dev Server', 'Stop Dev Server', 'Show Logs', 'Open in Browser'])
  await session.shot('logs')
  await session.chrome.getByRole('button', { name: 'Hide terminal', exact: true }).click()
  await waitFor(async () => !(await drawerOpen(session)), 'the drawer to close')
  await expect(logsTab(session)).toHaveCount(0)

  // View → Show Terminal (⌘J) opens it again on the tab it showed, the logs, without
  // starting a shell, and Hide Terminal closes it.
  await clickMenu(session, 'Show Terminal')
  await waitFor(() => logsOpen(session), 'the logs to open from the menu')
  expect((await session.state()).drawer.terminals).toEqual([])
  await clickMenu(session, 'Hide Terminal')
  await waitFor(async () => !(await drawerOpen(session)), 'the drawer to close from the menu')

  // The dev server crashes: its last page stays, dimmed so it doesn't pass for live, the
  // status turns red, and instead of raw output a card over it says why, with the logs.
  // Every frame the window draws on the way is recorded: none shows the bar that goes under a
  // page still on screen, and the canvas keeps its size (no shift before the card).
  await session.chrome.evaluate(recordFrames)
  killAll(devServerPids(root))
  const crashed = await waitFor(async () => {
    const state = await session.state()
    return state.devServer.status === 'exited' && !state.preview.visible ? state : null
  }, 'the dev server to exit and its page to dim')
  expect(crashed.devServer.exitCode).not.toBe(0)
  expect(crashed.preview.still).toMatch(/^data:image\/jpeg;base64,/)
  expect(crashed.drawer.open).toBe(false)
  await expect(session.chrome.locator('[data-preview-still]')).toBeVisible()
  await expect(serverStatus(session)).toHaveAccessibleName('Dev server: Stopped with an error')
  const canvas = session.chrome.getByRole('main')
  await expect(canvas.getByText('Your app stopped', { exact: true })).toBeVisible()
  await expect(canvas).toContainText('terminated by signal SIGKILL')
  const { frames, barInserted } = await session.chrome.evaluate(() => {
    const { guiFrames, guiBarInserted } = window as unknown as Recorded
    return { frames: guiFrames, barInserted: guiBarInserted }
  })
  expect(barInserted).toBe(false)
  expect(frames.filter((frame) => frame.bar)).toEqual([])
  expect(new Set(frames.map((frame) => frame.height)).size).toBe(1)
  // The card comes with the picture, in the same frame.
  expect(frames.filter((frame) => frame.card !== frame.still)).toEqual([])
  // The card says it to a screen reader as it appears, without taking the keyboard; the bar
  // under a page that's still on screen isn't shown over it to say it twice.
  const alert = session.chrome.getByRole('alert')
  await expect(alert).toHaveCount(1)
  await expect(alert).toContainText('Your app stopped')
  await expect(alert).toContainText('terminated by signal SIGKILL')
  await expect(alert.getByRole('button')).toHaveCount(0)
  expect(await canvas.evaluate((main) => main.contains(document.activeElement))).toBe(false)
  await session.shot('crash-card')

  await canvas.getByRole('button', { name: 'Show logs' }).click()
  await waitFor(() => logsOpen(session), 'the logs to open from the crash card')
  await expect(canvas.getByRole('button', { name: 'Hide logs' })).toHaveAttribute(
    'aria-expanded',
    'true',
  )
  const drawer = session.chrome.getByRole('region', { name: 'Terminal' })
  await expect(drawer).toContainText('Stopped with an error')
  await session.shot('crash-logs')

  await drawer.getByRole('button', { name: 'Restart' }).click()
  await session.waitForPreview()
  await expect(serverStatus(session)).toHaveAccessibleName('Dev server: Running')
  await expect(drawer).not.toContainText('Stopped with an error')
  await expect(session.chrome.locator('[data-preview-still]')).toHaveCount(0)
  await expect(canvas.getByText('Your app stopped', { exact: true })).toHaveCount(0)
})

test('a preview that fails to load says why, and Try again loads it once it can', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  const running = await session.waitForPreview()
  const port = await freePort()
  const url = `http://127.0.0.1:${port}/`

  await session.chrome.evaluate((target) => window.gui.navigate(target), url)
  const failed = await waitFor(async () => {
    const state = await session.state()
    return state.preview.error ? state : null
  }, 'the load to fail')
  // Plain words in the card; Chromium's code stays behind Details.
  expect(failed.preview.error?.message).toContain('Nothing is answering at')
  expect(failed.preview.error?.detail).toContain('ERR_CONNECTION_REFUSED')
  expect(failed.preview.visible).toBe(false)
  // Chromium's error page fires dom-ready like any page; the failure must outlast it.
  await sleep(1_500)
  expect((await session.state()).preview).toMatchObject({ visible: false, url })
  await expect(session.chrome.getByText('Your app couldn’t load')).toBeVisible()
  await expect(address(session)).toHaveValue(url)
  await session.shot('load-failed')

  // Once something answers there, Try again loads it.
  const server = createHttpServer((_request, response) => {
    response.setHeader('Content-Type', 'text/html')
    response.end('<h1>Back again</h1>')
  })
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve))
  try {
    await session.chrome.getByRole('button', { name: 'Try again' }).click()
    const loaded = await waitFor(async () => {
      const state = await session.state()
      return state.preview.visible && !state.preview.error ? state : null
    }, 'the page to load')
    expect(loaded.preview.url).toBe(url)
    await expect(session.chrome.getByText('Your app couldn’t load')).toHaveCount(0)

    // And the app itself loads as before.
    const app = running.preview.url ?? ''
    await session.chrome.evaluate((target) => window.gui.navigate(target), app)
    await waitFor(async () => {
      const { preview } = await session.state()
      return preview.visible && preview.url === app
    }, 'the app to load again')
  } finally {
    server.close()
  }
})

// A dev server can restart just as its page loads (Vite restarting itself right after it
// starts, `node --watch` after an edit): Gui waits for it, as the user would, rather than say
// the app couldn't load. app-wait.ts.
test('an app whose server restarts as its page loads shows by itself, with no error', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite', open: 'recent' })
  const { root } = session.fixture
  restartingApp(root, { closed: 1_500 })
  await session.chrome.evaluate(recordPreview)
  await session.chrome.evaluate((path) => window.gui.openRecent(path), root)

  const loaded = await waitFor(
    async () => {
      const { preview } = await session.state()
      return preview.visible || preview.error ? preview : null
    },
    'the page, or the message that it couldn’t load',
    { timeout: 30_000 },
  )
  expect(loaded.error).toBeNull()
  const preview = await session.previewPage()
  // What the app answered once it was back, not before it went.
  await expect(preview.locator('h1')).toHaveText('Page 2')
  // Every state on the way: starting, then loading, then the page. Never the message.
  const seen = await recordedPreview(session)
  expect(seen.filter((shown) => shown.error)).toEqual([])
  expect(seen.at(-1)).toMatchObject({ status: 'running', visible: true })
})

test('a page whose server went away before its script came loads again, and is never blank', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite', open: 'recent' })
  const { root } = session.fixture
  restartingApp(root, { closed: 1_500, scripted: true })
  await session.chrome.evaluate(recordPreview)
  await session.chrome.evaluate((path) => window.gui.openRecent(path), root)

  await waitFor(async () => (await session.state()).preview.visible, 'the page to show', {
    timeout: 30_000,
  })
  const preview = await session.previewPage()
  // Drawn as soon as it showed: the page that came first, without its script, never did.
  expect(await preview.locator('h1').allTextContents()).toEqual(['Page 3'])
  const seen = await recordedPreview(session)
  expect(seen.filter((shown) => shown.error)).toEqual([])
})

test('an app that stays away says it couldn’t load, then shows by itself once it answers', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite', open: 'recent' })
  const { root } = session.fixture
  // Its port closed, then hanging up on each connection, for longer than Gui waits.
  restartingApp(root, { closed: 2_500, hangUp: 5_500 })
  await session.chrome.evaluate(recordPreview)
  await session.chrome.evaluate((path) => window.gui.openRecent(path), root)

  // Today's message and buttons, once Gui has waited a few seconds.
  const error = await waitFor(
    async () => (await session.state()).preview.error,
    'the message that it couldn’t load',
    { timeout: 30_000 },
  )
  expect(error.message).toMatch(/^localhost:\d+ stopped answering\./)
  await expect(session.chrome.getByText('Your app couldn’t load')).toBeVisible()
  await expect(session.chrome.getByRole('button', { name: 'Try again' })).toBeVisible()

  // Then the page, by itself, once the app answers.
  await waitFor(
    async () => {
      const { preview } = await session.state()
      return preview.visible && !preview.error
    },
    'the page',
    { timeout: 30_000 },
  )
  await expect(session.chrome.getByText('Your app couldn’t load')).toHaveCount(0)
  const preview = await session.previewPage()
  await expect(preview.locator('h1')).toHaveText(/^Page \d+$/)

  // It said it was loading, not that it couldn't, for the first few seconds; then the message
  // stayed until the page was there, without going back to loading in between.
  const seen = await recordedPreview(session)
  const running = seen.find((shown) => shown.status === 'running')
  const message = seen.findIndex((shown) => shown.error)
  const page = seen.findIndex((shown) => shown.visible)
  expect(running).toBeDefined()
  expect(seen[message].at - (running?.at ?? 0)).toBeGreaterThan(4_500)
  expect(seen.slice(message, page).filter((shown) => !shown.error)).toEqual([])
  expect(seen.slice(page)).toEqual([expect.objectContaining({ visible: true, error: null })])
})

test('the wait for an app’s page ends when its server stops or its tab closes', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite', open: 'recent' })
  const { root } = session.fixture
  // Gone for good once Gui has looked at it.
  restartingApp(root, { closed: 600_000 })
  await recordFailedLoads(session)
  await session.chrome.evaluate((path) => window.gui.openRecent(path), root)
  const canvas = session.chrome.getByRole('main')
  // Longer than Gui's slowest look at a port it's waiting on.
  const afterwards = 4_000

  // Stopped from Gui once the message shows: the card says it isn't running instead, and
  // something answering there later isn't loaded.
  let server = await waitFor(() => waitingForPage(session), 'Gui to wait for the page')
  await expect(canvas.getByText('Your app couldn’t load')).toBeVisible({ timeout: 15_000 })
  await session.chrome.evaluate(() => window.gui.stopDevServer())
  await expect(canvas.getByText('Your app isn’t running')).toBeVisible()
  expect(await requestsAt(server.url ?? '', afterwards)).toBe(0)

  // It quits by itself: the card that says it stopped, as for any app that quits.
  await forgetFailedLoads(session)
  await session.chrome.evaluate(() => window.gui.startDevServer())
  server = await waitFor(() => waitingForPage(session), 'Gui to wait for the page again')
  killAll(pidsInDirectory(root))
  await expect(canvas.getByText('Your app stopped', { exact: true })).toBeVisible()
  expect(await requestsAt(server.url ?? '', afterwards)).toBe(0)

  // Its tab closes, and the project with it.
  await forgetFailedLoads(session)
  await session.chrome.evaluate(() => window.gui.restartDevServer())
  server = await waitFor(() => waitingForPage(session), 'Gui to wait for the page once more')
  const { activeTab } = await session.state()
  await session.chrome.evaluate(() => window.gui.newTab())
  await session.chrome.evaluate((id) => window.gui.closeTab(id), activeTab)
  await waitFor(async () => {
    const state = await session.state()
    return state.tabs.length === 1 && !state.project
  }, 'the tab to close')
  expect(await requestsAt(server.url ?? '', afterwards)).toBe(0)
})

test('an app stopped or restarted while its page is on its way never says it couldn’t load', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite', open: 'recent' })
  const { root } = session.fixture
  restartingApp(root, { holds: true })
  await session.chrome.evaluate(recordPreview)
  await session.chrome.evaluate((path) => window.gui.openRecent(path), root)
  const onItsWay = () =>
    waitFor(async () => {
      const { devServer, preview } = await session.state()
      return devServer.status === 'running' && preview.loading ? devServer.url : null
    }, 'the page to be on its way')
  const canvas = session.chrome.getByRole('main')

  await onItsWay()
  await session.chrome.evaluate(() => window.gui.stopDevServer())
  await expect(canvas.getByText('Your app isn’t running')).toBeVisible()
  await waitFor(async () => !(await session.state()).preview.loading, 'nothing to be loading')

  await session.chrome.evaluate(() => window.gui.startDevServer())
  const before = await onItsWay()
  await session.chrome.evaluate(() => window.gui.restartDevServer())
  await waitFor(async () => {
    const { devServer } = await session.state()
    return devServer.status !== 'running' || devServer.url !== before
  }, 'the server to start over')
  await onItsWay()
  await sleep(500)
  // The first load's failure, or the second's, came as its server went: never as an error.
  const seen = await recordedPreview(session)
  expect(seen.filter((shown) => shown.error)).toEqual([])
})

test('⌘B shows and hides the chat; ⌘L puts the cursor in its message box', async ({ launch }) => {
  test.skip(takesFocus, TAKES_FOCUS)
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()

  // The View menu: the terminal on ⌘J, the chat on ⌘B, and no logs of their own. Each says
  // what it will do: the chat is showing, the terminal isn't.
  const toggles = await session.app.evaluate(({ Menu }) =>
    Menu.getApplicationMenu()
      ?.items.find((item) => item.label === 'View')
      ?.submenu?.items.filter((item) => item.visible && /^(Show|Hide) /.test(item.label))
      .map((item) => [item.label, item.accelerator]),
  )
  expect(toggles).toEqual([
    ['Hide Chat', 'CmdOrCtrl+B'],
    ['Show Terminal', 'CmdOrCtrl+J'],
  ])

  // Where the keyboard is depends on Gui being the active app, as it is when the user presses
  // ⌘L; a script's Gui may be behind another app.
  await session.app.evaluate(({ app, BrowserWindow }) => {
    app.focus({ steal: true })
    BrowserWindow.getAllWindows()[0]?.focus()
  })
  await waitFor(
    () =>
      session.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isFocused()),
    'the window to be focused',
  )

  const visible = async () => (await session.state()).chatVisible
  /** The chat panel has the keyboard, and in it the message box. */
  const inMessageBox = async () => {
    const focused = await session.app.evaluate(({ webContents }) =>
      webContents
        .getAllWebContents()
        .some((wc) => wc.getURL().endsWith('/chat.html') && wc.isFocused()),
    )
    const composer = await session.chat.evaluate(
      () => document.activeElement?.hasAttribute('data-composer') === true,
    )
    return focused && composer
  }

  // Hidden (with the toolbar's button): ⌘L shows it, with the cursor in the message box.
  await toolbar(session).getByRole('button', { name: 'Hide chat', exact: true }).click()
  await waitFor(async () => !(await visible()), 'the chat to hide')
  await clickMenu(session, 'Focus Message Box')
  await waitFor(visible, 'the chat to show')
  await waitFor(inMessageBox, 'the cursor in the message box')

  // Shown, with the keyboard elsewhere: ⌘L brings it back to the message box.
  await session.app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]?.webContents.focus(),
  )
  await address(session).focus()
  expect(await inMessageBox()).toBe(false)
  await clickMenu(session, 'Focus Message Box')
  await waitFor(inMessageBox, 'the cursor back in the message box')
  expect(await visible()).toBe(true)

  // From the message box ⌘L leaves it be; ⌘B hides the chat, and shows it again.
  await clickMenu(session, 'Focus Message Box')
  expect(await visible()).toBe(true)
  await clickMenu(session, 'Hide Chat')
  await waitFor(async () => !(await visible()), 'the chat to hide')
  await clickMenu(session, 'Show Chat')
  await waitFor(visible, 'the chat to show again')
})

test('the toolbar leaves draggable titlebar space beside the address field and overflows when narrow', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite', prefs: { chatSidebar: true } })
  await session.waitForPreview()

  const measure = () =>
    session.chrome.evaluate(() => {
      const bar = document.querySelector<HTMLElement>('header.drag')
      const flex = bar?.querySelector<HTMLElement>('[data-fit-flex]')
      const form = flex?.querySelector<HTMLElement>('form')
      if (!bar || !flex || !form) return null
      const region = (el: Element | null): string => {
        for (let node = el; node instanceof HTMLElement; node = node.parentElement) {
          const value = getComputedStyle(node).getPropertyValue('app-region').trim()
          if (value && value !== 'none') return value
        }
        return 'none'
      }
      const flexBox = flex.getBoundingClientRect()
      const formBox = form.getBoundingClientRect()
      const midY = flexBox.top + flexBox.height / 2
      const leftGap = formBox.left - flexBox.left
      const rightGap = flexBox.right - formBox.right
      return {
        flexWidth: flexBox.width,
        formWidth: formBox.width,
        leftGap,
        rightGap,
        leftRegion:
          leftGap >= 4 ? region(document.elementFromPoint(flexBox.left + leftGap / 2, midY)) : null,
        rightRegion:
          rightGap >= 4
            ? region(document.elementFromPoint(formBox.right + rightGap / 2, midY))
            : null,
        formRegion: region(document.elementFromPoint(formBox.left + formBox.width / 2, midY)),
      }
    })

  // On the default window, the address field stays capped with draggable room on both sides.
  const wide = await measure()
  if (!wide) throw new Error('Toolbar address bar missing')
  expect(wide.formWidth).toBeLessThanOrEqual(400)
  expect(wide.flexWidth - wide.formWidth).toBeGreaterThanOrEqual(80)
  expect(wide.leftGap).toBeGreaterThanOrEqual(40)
  expect(wide.rightGap).toBeGreaterThanOrEqual(40)
  expect(wide.leftRegion).toBe('drag')
  expect(wide.rightRegion).toBe('drag')
  expect(wide.formRegion).toBe('no-drag')

  // Narrowing the window shrinks the field smoothly and overflows tools into the "…" menu.
  await session.app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]
    if (!win) return
    const [, height] = win.getSize()
    win.setSize(960, height)
  })
  await expect(
    toolbar(session).getByRole('button', { name: 'More tools', exact: true }),
  ).toBeVisible()
  const narrow = await measure()
  if (!narrow) throw new Error('Toolbar address bar missing when narrow')
  expect(narrow.formWidth).toBeGreaterThanOrEqual(240)
  expect(narrow.formWidth).toBeLessThan(400)
})

/** Runs in main: inspects the window's floating tooltip view when mounted and visible. */
async function tooltipState({ BrowserWindow, WebContentsView }: ElectronModule) {
  const win = BrowserWindow.getAllWindows()[0]
  if (!win) return null
  const view = win.contentView.children.find(
    (child): child is InstanceType<typeof WebContentsView> =>
      child instanceof WebContentsView &&
      child.webContents.getURL().startsWith('data:text/html') &&
      child.webContents.getURL().includes('data-gui-tooltip') &&
      child.getVisible(),
  )
  if (!view) return null
  const text = (await view.webContents.executeJavaScript(`(() => {
    const tip = document.getElementById('tip');
    if (!tip || !tip.classList.contains('shown')) return null;
    return {
      label: document.getElementById('label')?.textContent ?? '',
      shortcut: document.getElementById('shortcut')?.textContent ?? '',
      detail: document.getElementById('detail')?.textContent ?? '',
    };
  })()`)) as { label: string; shortcut: string; detail: string } | null
  if (!text) return null
  return { ...text, bounds: view.getBounds() }
}

test('hovering toolbar icons shows floating tooltips over the preview and switches cleanly across icons', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()

  const bar = toolbar(session)
  const barBox = await bar.boundingBox()
  if (!barBox) throw new Error('Toolbar missing')

  // Hovering a top-right icon displays the floating tooltip view cleanly below the toolbar.
  const select = bar.getByRole('button', { name: 'Design mode', exact: true })
  await select.hover()
  const first = await waitFor(
    () => session.app.evaluate(tooltipState),
    'Design mode tooltip to show',
  )
  expect(first.label).toBe('Design mode')
  expect(first.shortcut).toBe(process.platform === 'darwin' ? '⌘D' : 'Ctrl+D')
  expect(first.bounds.y).toBeGreaterThanOrEqual(Math.round(barBox.y + barBox.height))
  await session.shot('tooltip-design-mode')

  // Moving to neighboring top-right icons updates the tooltip immediately and stays inside the window.
  const chat = bar.getByRole('button', { name: 'Hide chat', exact: true })
  await chat.hover()
  const second = await waitFor(async () => {
    const tip = await session.app.evaluate(tooltipState)
    return tip?.label === 'Hide chat' ? tip : null
  }, 'Hide chat tooltip to show')
  expect(second.shortcut).toBe(process.platform === 'darwin' ? '⌘B' : 'Ctrl+B')
  const [contentWidth = 0] = await session.app.evaluate(
    ({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.getContentSize() ?? [0, 0],
  )
  expect(second.bounds.x + second.bounds.width).toBeLessThanOrEqual(contentWidth)
  await session.shot('tooltip-chat')

  // Hovering the dev server status button clearly names it and its menu actions.
  const status = serverStatus(session)
  await status.hover()
  const serverTip = await waitFor(async () => {
    const tip = await session.app.evaluate(tooltipState)
    return tip?.label === 'Dev server: Running' ? tip : null
  }, 'Dev server tooltip to show')
  expect(serverTip.detail).toContain('Restart, stop, logs')
  await session.shot('tooltip-dev-server')

  // Moving off the toolbar hides the tooltip and restores the native title attribute.
  await session.chrome.mouse.move(10, barBox.y + barBox.height + 40)
  await waitFor(
    async () => (await session.app.evaluate(tooltipState)) === null,
    'tooltip to hide after leaving toolbar',
  )
  await expect(select).toHaveAttribute(
    'title',
    process.platform === 'darwin' ? 'Design mode (⌘D)' : 'Design mode (Ctrl+D)',
  )
  await expect(status).toHaveAttribute('title', /^Dev server: Running\n/)
})

test('the dev server can be stopped and started from the Dev server drawer header and the View menu', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()

  // Open the Dev server drawer tab: Stop and Restart controls are directly visible while running.
  await session.chrome.evaluate(() => window.gui.showLogs())
  await waitFor(() => logsOpen(session), 'the Dev server drawer to open')
  const drawer = session.chrome.getByRole('region', { name: 'Terminal' })
  await expect(drawer.getByRole('button', { name: 'Restart', exact: true })).toBeVisible()
  await expect(drawer.getByRole('button', { name: 'Stop', exact: true })).toBeVisible()
  await session.shot('drawer-dev-server-controls')

  // Stopping from the drawer stops the dev server (idle / Not running) and swaps to Start.
  await drawer.getByRole('button', { name: 'Stop', exact: true }).click()
  await waitFor(
    async () => (await session.state()).devServer.status === 'idle',
    'the dev server to stop from the drawer',
  )
  await expect(serverStatus(session)).toHaveAccessibleName('Dev server: Not running')
  await expect(drawer.getByRole('button', { name: 'Start', exact: true })).toBeVisible()

  // Starting from the View menu brings the dev server back up, and Stop Dev Server stops it again.
  await clickMenu(session, 'Start Dev Server')
  await session.waitForPreview()
  await expect(serverStatus(session)).toHaveAccessibleName('Dev server: Running')
  await clickMenu(session, 'Stop Dev Server')
  await waitFor(
    async () => (await session.state()).devServer.status === 'idle',
    'the dev server to stop from the View menu',
  )
  await expect(serverStatus(session)).toHaveAccessibleName('Dev server: Not running')
})
