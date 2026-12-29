import { type ChildProcess, spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { waitFor } from './helpers/env'
import type { GuiSession } from './helpers/session'
import { expect, test } from './helpers/test'

// An app that already runs outside Gui: Next.js, Astro and Vite won't start it a second time.
// This one refuses in Next.js's words, as its real versions were seen to.
const SERVER = `import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
const lock = 'running.json'
const other = existsSync(lock) ? JSON.parse(readFileSync(lock, 'utf8')) : null
const up = other && (await fetch(other.url).then(() => true, () => false))
if (up) {
  console.error('⨯ Another next dev server is already running.\\n')
  console.error('- Local:        ' + other.url)
  console.error('- PID:          ' + other.pid)
  console.error('\\nYou can access the existing server at ' + other.url + ',')
  process.exit(1)
}
const where = process.env.STARTED ?? 'in Gui'
const server = createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'text/html' })
  res.end('<!doctype html><title>Shop</title><h1>Started ' + where + '</h1>')
})
server.listen(0, '127.0.0.1', () => {
  const url = 'http://localhost:' + server.address().port
  if (process.argv[2] !== 'quiet') writeFileSync(lock, JSON.stringify({ url, pid: process.pid }))
  console.log('- Local:        ' + url)
})
`

const children: ChildProcess[] = []
const folders: string[] = []
test.afterEach(() => {
  for (const child of children.splice(0)) child.kill('SIGKILL')
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true })
})

/** The app started in a terminal, in `folder`; its address. */
async function startOutside(folder: string, ...args: string[]) {
  const child = spawn(process.execPath, ['server.mjs', ...args], {
    cwd: folder,
    env: { ...process.env, STARTED: 'outside Gui' },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  children.push(child)
  const url = await new Promise<string>((resolve) =>
    child.stdout?.once('data', (data) => resolve(/http\S+/.exec(String(data))?.[0] ?? '')),
  )
  return { child, url }
}

async function openShop(session: GuiSession) {
  const { root } = session.fixture
  const file = join(root, 'package.json')
  const pkg = JSON.parse(readFileSync(file, 'utf8'))
  pkg.scripts = { dev: 'node server.mjs' }
  writeFileSync(file, JSON.stringify(pkg, null, 2))
  writeFileSync(join(root, 'server.mjs'), SERVER)
  return {
    root,
    open: () => session.chrome.evaluate((target) => window.gui.openRecent(target), root),
  }
}

const heading = (session: GuiSession) =>
  session.previewPage().then((page) => page.textContent('h1'))
const shows = (session: GuiSession, text: string) =>
  waitFor(async () => (await heading(session).catch(() => '')) === text, `the page “${text}”`)

test('an app already running outside Gui is shown from the card, and can be started here once it’s gone', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite', open: 'recent' })
  const { chrome } = session
  const { root, open } = await openShop(session)
  const { child, url } = await startOutside(root)
  await open()

  await expect(chrome.getByText('Your app is already running')).toBeVisible()
  await expect(chrome.getByRole('main').getByText(`${url}/`)).toBeVisible()
  const { devServer } = await session.state()
  expect(devServer).toMatchObject({
    status: 'exited',
    alreadyRunning: { url: `${url}/`, canStop: true },
  })
  // Nothing is wrong with the app: the chat doesn't offer to fix what the second one printed.
  await expect.poll(async () => (await session.state()).serverErrors).toBe(0)
  await session.shot('already-running')
  await session.app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]?.setContentSize(960, 640),
  )
  await expect.poll(() => chrome.evaluate(() => innerWidth)).toBe(960)
  await session.shot('already-running-narrow')

  await chrome.getByRole('button', { name: 'Show it' }).click()
  await session.waitForPreview()
  await shows(session, 'Started outside Gui')
  expect((await session.state()).devServer).toMatchObject({ attached: true, status: 'running' })
  // Only for now: the project still starts as it did.
  expect((await session.state()).project?.custom).toBeNull()

  child.kill()
  const again = chrome.getByRole('button', { name: 'Start it here' })
  await expect(again).toBeVisible()
  await session.shot('waiting')
  await again.click()
  await shows(session, 'Started in Gui')
  expect((await session.state()).devServer).toMatchObject({ attached: false, status: 'running' })
})

test('with nothing to start, an app started outside Gui is offered, shown, and let go of', async ({
  launch,
}) => {
  test.skip(process.platform === 'win32', 'Windows doesn’t say where a program works')
  const session = await launch({ fixture: 'vite', open: 'recent' })
  const { chrome } = session
  const { root } = session.fixture
  rmSync(join(root, 'package.json'))
  rmSync(join(root, 'index.html'))
  writeFileSync(join(root, 'server.mjs'), SERVER)
  const { child, url } = await startOutside(root)
  await chrome.evaluate((target) => window.gui.openRecent(target), root)

  await expect(chrome.getByText('Your app is already running')).toBeVisible()
  await expect(chrome.getByRole('button', { name: 'Stop it and start here' })).toHaveCount(0)
  const { devServer, preview } = await session.state()
  expect(devServer).toMatchObject({
    status: 'idle',
    alreadyRunning: { url: `${url}/`, canStop: false },
  })
  // The start command can still be set instead.
  await expect(chrome.getByRole('button', { name: 'Set', exact: true })).toBeVisible()
  // Offered, not shown.
  expect(preview.url).toBeNull()

  await chrome.getByRole('button', { name: 'Show it' }).click()
  await session.waitForPreview()
  await shows(session, 'Started outside Gui')

  child.kill()
  const disconnect = chrome.getByRole('button', { name: 'Disconnect' })
  await expect(disconnect).toBeVisible()
  await disconnect.click()
  await expect(chrome.getByText('Your app is already running')).toHaveCount(0)
  await expect(chrome.getByRole('button', { name: 'Set', exact: true })).toBeVisible()
  expect((await session.state()).devServer).toMatchObject({ status: 'idle', attached: false })
})

test('an app found running, or gone, while a start command is typed waits until that’s through', async ({
  launch,
}) => {
  test.skip(process.platform === 'win32', 'Windows doesn’t say where a program works')
  const session = await launch({ fixture: 'vite', open: 'recent' })
  const { chrome } = session
  const { root } = session.fixture
  rmSync(join(root, 'package.json'))
  rmSync(join(root, 'index.html'))
  writeFileSync(join(root, 'server.mjs'), SERVER)
  await chrome.evaluate((target) => window.gui.openRecent(target), root)
  const canvas = chrome.getByRole('main')
  const set = canvas.getByRole('button', { name: 'Set', exact: true })
  const command = canvas.getByLabel('Dev server command')
  const offer = canvas.getByText('Your app is already running')
  /** Gui looks, and knows of the app or of none. */
  const look = async (running: boolean) => {
    await chrome.evaluate(() => window.gui.startDevServer())
    await expect
      .poll(async () => (await session.state()).devServer.alreadyRunning !== null)
      .toBe(running)
  }

  await set.click()
  await command.fill('python manage.py')
  const { child } = await startOutside(root)
  await look(true)
  await expect(command).toHaveValue('python manage.py')
  await expect(command).toBeFocused()
  await canvas.getByRole('button', { name: 'Cancel' }).click()
  await expect(offer).toBeVisible()

  await set.click()
  await command.fill('bin/rails server')
  child.kill()
  await look(false)
  await expect(command).toHaveValue('bin/rails server')
  await canvas.getByRole('button', { name: 'Cancel' }).click()
  await expect(offer).toHaveCount(0)
  await expect(set).toBeVisible()
})

test('“Stop it and start here” ends the one outside, and Gui runs the app', async ({ launch }) => {
  const session = await launch({ fixture: 'vite', open: 'recent' })
  const { root, open } = await openShop(session)
  const { child, url } = await startOutside(root)
  await open()
  await session.chrome.getByRole('button', { name: 'Stop it and start here' }).click()
  await shows(session, 'Started in Gui')
  expect(child.signalCode).toBe(process.platform === 'win32' ? null : 'SIGTERM')
  expect((await session.state()).devServer.url).not.toBe(`${url}/`)
})

test('an app of another folder can be shown, never stopped', async ({ launch }) => {
  const session = await launch({ fixture: 'vite', open: 'recent' })
  const { root, open } = await openShop(session)
  const other = mkdtempSync(join(realpathSync(tmpdir()), 'gui-e2e-other-'))
  folders.push(other)
  writeFileSync(join(other, 'server.mjs'), SERVER)
  const { child, url } = await startOutside(other, 'quiet')
  writeFileSync(join(root, 'running.json'), JSON.stringify({ url, pid: child.pid }))
  await open()
  await expect(session.chrome.getByRole('button', { name: 'Show it' })).toBeVisible()
  await expect(session.chrome.getByRole('button', { name: 'Stop it and start here' })).toHaveCount(
    0,
  )
  // Nor by asking past the card.
  await session.chrome.evaluate(() => window.gui.replaceRunningApp())
  expect((await fetch(url)).ok).toBe(true)
})

test('taking back trust asks again, also while the app outside Gui is shown', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite', open: 'recent' })
  const { root, open } = await openShop(session)
  await startOutside(root)
  await open()
  await session.chrome.getByRole('button', { name: 'Show it' }).click()
  await session.waitForPreview()

  await session.chrome.evaluate(() => window.gui.openSettings('projects'))
  const settings = await waitFor(
    () =>
      session.app
        .context()
        .pages()
        .find((page) => page.url().endsWith('/settings.html')),
    'the settings window',
  )
  await settings.getByRole('button', { name: `Revoke trust for ${root}` }).click()
  await session.consentCard()
  expect((await session.state()).devServer).toMatchObject({ status: 'idle', url: null })

  await session.agreeOnCard()
  await session.waitForPreview()
  await shows(session, 'Started outside Gui')
})
