import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { waitFor } from './helpers/env'
import type { GuiSession } from './helpers/session'
import { expect, test } from './helpers/test'

// An API and a front end started by one command, the front end slower than Gui waits for a page
// before it shows what there is. It comes up once `up` is in the project's folder.
const SERVER = `
import { existsSync } from 'node:fs'
import { createServer } from 'node:http'
const listen = (say, type, body) => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': type })
    res.end(body)
  })
  server.listen(0, '127.0.0.1', () => console.log(say + 'http://localhost:' + server.address().port + '/'))
}
listen('API on ', 'application/json', JSON.stringify(Array.from({ length: 400 }, (_, id) => ({ id })), null, 1))
const waiting = setInterval(() => {
  if (!existsSync('up')) return
  clearInterval(waiting)
  listen('  Local:   ', 'text/html', '<!doctype html><title>Shop</title><h1>Shop</h1>')
}, 50)
`

/** Opens the project, and waits until the API's answer is what the preview shows. */
async function openApi(session: GuiSession) {
  const { root } = session.fixture
  const file = join(root, 'package.json')
  const pkg = JSON.parse(readFileSync(file, 'utf8'))
  pkg.scripts = { dev: 'node server.mjs' }
  writeFileSync(file, JSON.stringify(pkg, null, 2))
  writeFileSync(join(root, 'server.mjs'), SERVER)
  await session.chrome.evaluate((path) => window.gui.openRecent(path), root)
  const { devServer } = await session.waitForPreview()
  await waitFor(async () => !(await session.state()).preview.loading, 'the API’s answer')
  return { api: devServer.url as string, frontEndUp: () => writeFileSync(join(root, 'up'), '') }
}

const log = async (session: GuiSession) =>
  (await session.chrome.evaluate(() => window.gui.getLogs())).data

test('the app takes the place of its API once it’s up, and Back goes to the API', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite', open: 'recent' })
  const { api, frontEndUp } = await openApi(session)
  frontEndUp()
  await waitFor(async () => (await session.state()).devServer.url !== api, 'the app’s address')
  await expect((await session.previewPage()).locator('h1')).toHaveText('Shop')
  const { devServer, preview } = await session.state()
  expect(preview.url).toBe(devServer.url)
  expect(devServer.status).toBe('running')
  expect(preview.canGoBack).toBe(true)
  await session.chrome.evaluate(() => window.gui.back())
  await waitFor(async () => (await session.state()).preview.url === api, 'the API’s answer again')
})

for (const [name, use] of [
  ['scrolled', async (session) => (await session.previewPage()).mouse.wheel(0, 300)],
  ['clicked', async (session) => (await session.previewPage()).mouse.click(200, 200)],
  ['picking', async (session) => session.chrome.evaluate(() => window.gui.toggleSelect())],
  ['writing to the agent', async (session) => session.chat.keyboard.type('The ids')],
  ['typing an address', async (session) => session.chrome.keyboard.type('u')],
  ['reloaded', async (session) => session.chrome.evaluate(() => window.gui.reload())],
] as [string, (session: GuiSession) => Promise<unknown>][]) {
  test(`somebody who uses the API’s answer keeps it (${name})`, async ({ launch }) => {
    const session = await launch({ fixture: 'vite', open: 'recent' })
    const { api, frontEndUp } = await openApi(session)
    await use(session)
    frontEndUp()
    await waitFor(async () => (await log(session)).includes('Local:'), 'the front end')
    // Gui tries a printed address every second.
    await new Promise((resolve) => setTimeout(resolve, 2500))
    const { devServer, preview } = await session.state()
    expect(devServer.url).toBe(api)
    expect(preview.url).toBe(api)
  })
}
