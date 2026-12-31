import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import type { Locator } from '@playwright/test'
import { sleep, waitFor } from './helpers/env'
import { chooseFromGuideMenu } from './helpers/menus'
import { type GuiSession, launchGui } from './helpers/session'
import { expect, test } from './helpers/test'

// The start screen's projects and canvases as pictures (recent-tiles.tsx): what each is opened,
// put away and read out by, and the pictures of the projects' apps (app-picture.ts).

const picturesIn = (session: GuiSession) => join(session.fixture.userData, 'project-pictures')

function pictures(session: GuiSession): string[] {
  try {
    return readdirSync(picturesIn(session)).filter((name) => name.endsWith('.jpg'))
  } catch {
    return []
  }
}

/** The file with the picture of the project in `root`. */
const nameOf = (root: string) =>
  `${createHash('sha256').update(root).digest('hex').slice(0, 32)}.jpg`

/** The one picture there is, once there is one. */
const picture = (session: GuiSession) =>
  waitFor(async () => pictures(session)[0], 'the app’s picture', { timeout: 30_000 }).then((name) =>
    join(picturesIn(session), name),
  )

/** The size of a picture, and the color (red, green, blue) near its bottom left corner. */
const look = (session: GuiSession, path: string) =>
  session.app.evaluate(({ nativeImage }, path) => {
    const image = nativeImage.createFromPath(path)
    const { width, height } = image.getSize()
    const at = ((height - 8) * width + 8) * 4
    const [blue = 0, green = 0, red = 0] = image.toBitmap().subarray(at, at + 3)
    return { width, height, color: [red, green, blue] }
  }, path)

const tile = (session: GuiSession, name: string) =>
  session.chrome.getByRole('button', { name: new RegExp(`^${name}`) })

const more = (session: GuiSession, name: string) =>
  session.chrome.getByRole('button', { name: `More for ${name}`, exact: true })

const names = (session: GuiSession) =>
  session.chrome
    .getByRole('button', { name: /^More for / })
    .evaluateAll((buttons) =>
      buttons.map((button) => (button.getAttribute('aria-label') ?? '').replace('More for ', '')),
    )

const chooseFrom = (session: GuiSession, choice: string, open: () => Promise<void>) =>
  chooseFromGuideMenu(session.app, choice, open)

/** Projects on the list, the first used last, each in a folder of its own beside the fixture. */
async function listProjects(session: GuiSession, projects: string[]) {
  const recent = projects.map((name, index) => {
    const root = join(session.fixture.base, name)
    mkdirSync(root)
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name }))
    return { root, name, openedAt: Date.now() - (index + 1) * 3600_000 }
  })
  writeFileSync(join(session.fixture.userData, 'recent-projects.json'), JSON.stringify(recent))
  // A new tab reads the list afresh.
  await session.chrome.evaluate(() => window.gui.newTab())
  await expect.poll(() => names(session)).toEqual(projects)
  return recent
}

/** Clicks the page as a user does, at a place where nothing is. */
const clickPage = (session: GuiSession) =>
  session.app.evaluate(({ webContents }) => {
    const page = webContents.getAllWebContents().find((wc) => /^https?:\/\//.test(wc.getURL()))
    for (const type of ['mouseDown', 'mouseUp'] as const)
      page?.sendInputEvent({ type, x: 5, y: 5, button: 'left', clickCount: 1 })
  })

test('a project opens from its tile, which has its app as you left it', async ({ launch }) => {
  const session = await launch({ fixture: 'vite', open: 'recent' })
  const { chrome } = session
  const [project] = await waitFor(async () => (await session.state()).recent, 'the recent list')
  const { root } = project
  // Never opened in this Gui: it says where it is instead.
  await expect(tile(session, project.name)).toBeVisible()
  await expect(tile(session, project.name).locator('img')).toHaveCount(0)
  await tile(session, project.name).click()
  // Opened, it has the name its package.json gives it.
  const name = (await session.waitForPreview()).project?.name ?? ''

  // Pictured by itself once it's left alone, and small.
  const path = await picture(session)
  const first = await look(session, path)
  expect(first.width).toBeGreaterThan(100)
  expect(first.width).toBeLessThanOrEqual(640)
  expect(first.height).toBeLessThanOrEqual(400)
  expect(readFileSync(path).length).toBeLessThan(200 * 1024)

  // Changed, used, and at once out of sight: the picture has the change.
  const page = await session.previewPage()
  await page.evaluate(() => {
    document.documentElement.style.background = 'rgb(0, 90, 250)'
    document.body.style.background = 'rgb(0, 90, 250)'
  })
  await clickPage(session)
  await sleep(200)
  const { activeTab } = await session.state()
  await chrome.evaluate(() => window.gui.newTab())
  await expect
    .poll(async () => {
      const [red, , blue] = (await look(session, path)).color
      return blue > 200 && red < 60
    })
    .toBe(true)

  // Its tile shows it, and that it's open; then that it was just closed.
  const shown = tile(session, name).locator('img')
  await expect
    .poll(() => shown.evaluate((image: HTMLImageElement) => image.naturalWidth))
    .toBeGreaterThan(100)
  await expect(tile(session, name)).toContainText('Open now')
  await session.shot('start-screen-picture', true)
  await chrome.evaluate((id) => window.gui.closeTab(id), activeTab)
  await expect(tile(session, name)).toContainText('just now')

  // Opened again and Gui quit with it: that's when it was left.
  await tile(session, name).click()
  await waitFor(async () => (await session.state()).project, 'the project again')
  const quitting = Date.now()
  await session.close()
  const times = JSON.parse(
    readFileSync(join(session.fixture.userData, 'last-used.json'), 'utf8'),
  ) as Record<string, number>
  expect(times[root]).toBeGreaterThanOrEqual(quitting)
})

/** Runs in main: the next phone takes until `guiOpenOnPhone()` to open the app. */
function slowToOpen() {
  Object.defineProperty(globalThis, 'guiFakeDevice', {
    set: (phone: { open: () => Promise<void> }) => {
      phone.open = () =>
        new Promise((resolve) => Object.assign(globalThis, { guiOpenOnPhone: resolve }))
    },
  })
}

test('an app on a phone is pictured whole, once it’s open there', async ({ launch }) => {
  const session = await launch({ fixture: 'vite', env: { GUI_E2E_DEVICE: '1' } })
  const { app, chrome } = session
  const name = (await session.waitForPreview()).project?.name ?? ''
  const path = await picture(session)
  const web = readFileSync(path)
  await app.evaluate(slowToOpen)
  await chrome.evaluate(() => window.gui.setPreviewTarget('iphone'))
  await expect.poll(async () => (await session.state()).preview.device.status).toBe('running')
  // The phone itself, still starting, is nobody's app: not by itself, nor as its tab is left.
  await sleep(12_000)
  const { activeTab } = await session.state()
  await chrome.evaluate(() => window.gui.newTab())
  await sleep(1_000)
  expect(readFileSync(path).equals(web)).toBe(true)
  await chrome.evaluate((id) => window.gui.selectTab(id), activeTab)

  await app.evaluate(() => (globalThis as { guiOpenOnPhone?: () => void }).guiOpenOnPhone?.())
  await expect
    .poll(() => look(session, path), { timeout: 30_000 })
    .toMatchObject({ width: 185, height: 400 })

  await chrome.evaluate(() => window.gui.newTab())
  const shown = tile(session, name).locator('img')
  await expect
    .poll(() => shown.evaluate((image: HTMLImageElement) => image.naturalHeight))
    .toBe(400)
  // All of it is in the tile, none cut off.
  const [inner, outer] = [await shown.boundingBox(), await shown.locator('../..').boundingBox()]
  expect(inner?.height).toBeLessThan(outer?.height ?? 0)
  expect((inner?.width ?? 0) / (inner?.height ?? 1)).toBeCloseTo(185 / 400, 1)
  await session.shot('start-screen-phone', true)
})

test('neither a page that isn’t the app nor the app’s error is pictured', async ({ launch }) => {
  const session = await launch({ fixture: 'vite' })
  const app = (await session.waitForPreview()).preview.url ?? ''
  const path = await picture(session)
  const before = readFileSync(path)
  const { activeTab } = await session.state()

  /** Out of sight and back, by when a picture of what was there would have been taken. */
  const leave = async () => {
    await session.chrome.evaluate(() => window.gui.newTab())
    await sleep(3_000)
    expect(readFileSync(path).equals(before)).toBe(true)
    await session.chrome.evaluate((id) => window.gui.selectTab(id), activeTab)
  }

  const elsewhere = createServer((_request, response) => {
    response.setHeader('Content-Type', 'text/html')
    response.end('<title>Elsewhere</title><body style="background: red">Sign in</body>')
  })
  await new Promise<void>((resolve) => elsewhere.listen(0, '127.0.0.1', resolve))
  try {
    const url = `http://127.0.0.1:${(elsewhere.address() as AddressInfo).port}/`
    await session.chrome.evaluate((to) => window.gui.navigate(to), url)
    await waitFor(async () => {
      const { preview } = await session.state()
      return preview.visible && !preview.loading && preview.url === url
    }, 'the other page')
    await leave()
  } finally {
    elsewhere.close()
  }

  await session.chrome.evaluate((to) => window.gui.navigate(to), app)
  await waitFor(async () => {
    const { preview } = await session.state()
    return preview.visible && !preview.loading && preview.url === app
  }, 'the app again')
  writeFileSync(join(session.fixture.root, 'src/App.tsx'), 'export default function (')
  const page = await session.previewPage()
  await expect(page.locator('vite-error-overlay')).toBeAttached({ timeout: 30_000 })
  await leave()

  // Mended behind another tab, as an agent does: it's pictured once it's in sight again.
  await session.chrome.evaluate(() => window.gui.newTab())
  writeFileSync(
    join(session.fixture.root, 'src/App.tsx'),
    'export default function App() { return <h1 style={{ background: "red" }}>Mended</h1> }',
  )
  await expect(page.getByRole('heading', { name: 'Mended' })).toBeAttached({ timeout: 30_000 })
  await sleep(12_000)
  expect(readFileSync(path).equals(before)).toBe(true)
  await session.chrome.evaluate((id) => window.gui.selectTab(id), activeTab)
  await expect.poll(() => readFileSync(path).equals(before)).toBe(false)
})

test('a tile’s menu, from its button or a right-click, takes a project off the list with its picture', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite', open: 'recent' })
  const [shop, notes] = await listProjects(session, ['shop', 'notes'])
  mkdirSync(picturesIn(session), { recursive: true })
  // Damaged ones: each tile is as it is without a picture.
  for (const { root } of [shop, notes])
    writeFileSync(join(picturesIn(session), nameOf(root)), 'not a picture')
  await session.chrome.evaluate(() => window.gui.newTab())
  await expect(tile(session, 'shop')).toContainText(/shop.*shop/)
  await expect(tile(session, 'shop').locator('img')).toHaveCount(0)

  const offered = await chooseFrom(session, 'Remove from Recents', () =>
    more(session, 'shop').click(),
  )
  expect(offered).toEqual([
    'Open',
    expect.stringMatching(/^(Reveal in Finder|Show in )/),
    'Remove from Recents',
  ])
  await expect.poll(() => names(session)).toEqual(['notes'])
  await expect.poll(() => pictures(session)).toEqual([nameOf(notes.root)])

  await chooseFrom(session, 'Remove from Recents', () =>
    tile(session, 'notes').click({ button: 'right' }),
  )
  // Nothing recent: the start screen a first start has.
  await expect(session.chrome.getByRole('heading', { name: 'Recent' })).toBeHidden()
  await expect.poll(() => pictures(session)).toEqual([])
})

test('a picture left of a project that’s off the list is deleted once Gui started', async ({
  copyFixture,
}, testInfo) => {
  const copy = copyFixture('vite')
  const folder = join(copy.userData, 'project-pictures')
  mkdirSync(folder)
  for (const root of [copy.root, '/off/the/list'])
    writeFileSync(join(folder, nameOf(root)), 'not a picture')
  const session = await launchGui(copy, { fixture: 'vite', open: 'recent' }, testInfo)
  try {
    await expect.poll(() => pictures(session)).toEqual([nameOf(copy.root)])
  } finally {
    await session.close()
  }
})

test('the start screen works with the keyboard alone, and reads out', async ({ launch }) => {
  const session = await launch({ fixture: 'vite', open: 'recent' })
  const { chrome } = session
  await listProjects(session, ['shop', 'notes', 'blog'])
  await session.declineConsentDialogs()
  const press = (key: string) => chrome.keyboard.press(key)
  const focused = (locator: Locator) => expect(locator).toBeFocused()

  await expect(tile(session, 'shop')).toHaveAccessibleName(/^shop 1 hour ago$/)
  await expect(tile(session, 'shop')).toHaveAccessibleDescription(/shop$/)
  await expect(tile(session, 'shop')).toHaveAttribute('title', /^shop\n.*shop$/)
  await expect(chrome.getByRole('list').filter({ has: tile(session, 'shop') })).toHaveCount(1)

  // From tile to its menu, and to the next one.
  await tile(session, 'shop').focus()
  await press('Tab')
  await focused(more(session, 'shop'))
  await press('Tab')
  await focused(tile(session, 'notes'))
  await press('Tab')
  await focused(more(session, 'notes'))
  // One that's taken away leaves the keyboard on the next.
  await chooseFrom(session, 'Remove from Recents', () => press('Enter'))
  await expect.poll(() => names(session)).toEqual(['shop', 'blog'])
  await focused(tile(session, 'blog'))
  await press('Shift+Tab')
  await press('Shift+Tab')
  await focused(tile(session, 'shop'))
  await press('Enter')
  await waitFor(async () => (await session.state()).project?.name === 'shop', 'the project to open')
})
