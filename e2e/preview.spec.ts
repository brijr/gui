import { waitFor } from './helpers/env'
import { FIXTURES } from './helpers/fixtures'
import { slowHome } from './helpers/slow-home'
import { expect, test } from './helpers/test'

const LOOPBACK_URL = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\]):\d+/

// The first thing a user sees: open a project, the dev server starts without a prompt
// (the project is trusted), and the app shows up in the preview.
for (const fixture of FIXTURES) {
  test(`${fixture.name}: starts the dev server and shows the app`, async ({ launch }) => {
    const session = await launch({ fixture: fixture.name })
    const state = await session.waitForPreview()

    expect(state.project?.devCommand).toBe('bun run dev')
    expect(state.devServer.command).toBe('bun run dev')
    expect(state.devServer.url).toMatch(LOOPBACK_URL)
    expect(state.preview.url).toMatch(LOOPBACK_URL)
    expect(state.preview.error).toBeNull()
    // Element picking is only offered on local origins.
    expect(state.preview.selectable).toBe(true)

    const preview = await session.previewPage()
    await expect(preview.locator('h1')).toHaveText(fixture.heading, { timeout: 30_000 })
    await expect(preview.locator(fixture.selector)).toBeVisible()
    await session.shot('preview')
  })
}

// A home page that reads a database first is waited for once: the preview asks for it while Gui
// still looks whether it's the app, and shows it once it is.
test('a slow home page is asked for while Gui still looks for the app', async ({ launch }) => {
  const session = await launch({ fixture: 'vite', open: 'recent' })
  const { root } = session.fixture
  slowHome(root, 'page')
  await session.chrome.evaluate((path) => window.gui.openRecent(path), root)
  await session.waitForPreview()
  const page = await session.previewPage()
  await session.chrome.evaluate(() => window.gui.restartDevServer())
  await expect(page.locator('h1')).toHaveText('Slow home')
  // Gui's look and the preview's, at once, and none after.
  const { data } = await session.chrome.evaluate(() => window.gui.getLogs())
  expect(data.match(/home asked \d+/g)).toEqual(['home asked 2', 'home asked 2'])
})

test('a slow API printed before the web app never comes into the preview', async ({ launch }) => {
  const session = await launch({ fixture: 'vite', open: 'recent' })
  const { root } = session.fixture
  slowHome(root, 'api')
  await session.chrome.evaluate((path) => window.gui.openRecent(path), root)
  const { devServer, preview } = await session.waitForPreview()
  await expect((await session.previewPage()).locator('h1')).toHaveText('Web app')
  expect(preview.url).toBe(devServer.url)
  expect(preview.canGoBack).toBe(false)
  const { data } = await session.chrome.evaluate(() => window.gui.getLogs())
  expect(data.match(/home asked \d+/g)).toEqual(['home asked 2', 'home asked 2'])
})

test('Stop while the home page is still being made says nothing of the page', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite', open: 'recent' })
  const { root } = session.fixture
  slowHome(root, 'never')
  await session.chrome.evaluate((path) => window.gui.openRecent(path), root)
  const asked = async () => {
    const { data } = await session.chrome.evaluate(() => window.gui.getLogs())
    return data.includes('home asked 2')
  }
  await waitFor(asked, 'the preview to ask for the page')
  await session.chrome.evaluate(() => window.gui.stopDevServer())
  await waitFor(
    async () => (await session.state()).devServer.status === 'idle',
    'the server to stop',
  )
  // The request ends with its server, a moment later.
  await new Promise((resolve) => setTimeout(resolve, 1000))
  const { preview } = await session.state()
  expect(preview.error).toBeNull()
  expect(preview.loading).toBe(false)
})

test('an app that quits while its home page is made leaves no blank page', async ({ launch }) => {
  const session = await launch({ fixture: 'vite', open: 'recent' })
  const { root } = session.fixture
  slowHome(root, 'quits')
  await session.chrome.evaluate((path) => window.gui.openRecent(path), root)
  await session.waitForPreview()
  await session.chrome.evaluate(() => window.gui.restartDevServer())
  await waitFor(
    async () => (await session.state()).devServer.status === 'exited',
    'the app to quit',
  )
  // The page of the first run stays, or goes for the card that says the app stopped.
  const { preview } = await session.state()
  expect(preview.error).toBeNull()
  if (preview.visible) {
    await expect((await session.previewPage()).locator('h1')).toHaveText('First run')
  } else {
    await expect(session.chrome.getByText('Your app stopped')).toBeVisible()
  }
})

test('an error that takes long to come shows as it comes', async ({ launch }) => {
  const session = await launch({ fixture: 'vite', open: 'recent' })
  const { root } = session.fixture
  slowHome(root, 'error')
  await session.chrome.evaluate((path) => window.gui.openRecent(path), root)
  await session.waitForPreview()
  await expect((await session.previewPage()).locator('h1')).toHaveText('Broken')
  const { data } = await session.chrome.evaluate(() => window.gui.getLogs())
  expect(data.match(/home asked \d+/g)).toEqual(['home asked 2', 'home asked 2'])
})

test('an address asked for early that turns out not to be the app is not behind Back', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite', open: 'recent' })
  const { root } = session.fixture
  slowHome(root, 'wrong')
  await session.chrome.evaluate((path) => window.gui.openRecent(path), root)
  await session.waitForPreview()
  const page = await session.previewPage()
  await session.chrome.evaluate(() => window.gui.restartDevServer())
  await expect(page.locator('h1')).toHaveText('Web app')
  await waitFor(async () => !(await session.state()).preview.loading, 'the page to load')
  expect((await session.state()).preview.canGoBack).toBe(false)
})

test('a form gets its error in an app with a service worker', async ({ launch }) => {
  const session = await launch({ fixture: 'vite', open: 'recent' })
  const { root } = session.fixture
  slowHome(root, 'worker')
  await session.chrome.evaluate((path) => window.gui.openRecent(path), root)
  await session.waitForPreview()
  const page = await session.previewPage()
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null)
  await session.chrome.evaluate(() => window.gui.restartDevServer())
  await expect(page.locator('h1')).toContainText('Second run')
  await waitFor(async () => !(await session.state()).preview.loading, 'the page to load')
  await page.evaluate(() => document.forms[0]?.submit())
  await expect(page.locator('h1')).toHaveText('Name taken')
})

// A stopped server's page no longer updates, so it doesn't pass for live: it's hidden, a dimmed
// picture of it stays under the card that says the app isn't running, and Start brings it back.
test('Stop dims the page under the card that starts the app again', async ({ launch }) => {
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()

  await session.chrome.evaluate(() => window.gui.stopDevServer())
  const stopped = async () => {
    const { devServer, preview } = await session.state()
    return devServer.status === 'idle' && !preview.visible ? preview : null
  }
  const preview = await waitFor(stopped, 'the page to be hidden once stopped')
  expect(preview.still).toMatch(/^data:image\/jpeg;base64,/)
  expect(preview.selecting).toBe(false)
  await expect(session.chrome.locator('[data-preview-still]')).toBeVisible()
  await expect(session.chrome.getByText('Your app isn’t running')).toBeVisible()
  await session.shot('stopped')

  await session.chrome.getByRole('button', { name: 'Start dev server' }).click()
  const live = await session.waitForPreview()
  expect(live.preview.still).toBeNull()
  await expect(session.chrome.locator('[data-preview-still]')).toHaveCount(0)
})
