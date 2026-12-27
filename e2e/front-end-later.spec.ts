import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { waitFor } from './helpers/env'
import type { GuiSession } from './helpers/session'
import { expect, test } from './helpers/test'

/** What each server answers with, and what it prints before its address */
interface Served {
  say: string
  type: string
  status?: number
  body: string
  /** Where `/` leads to */
  to?: string
}
const API: Served = {
  say: 'API on ',
  type: 'application/json',
  body: JSON.stringify(
    Array.from({ length: 400 }, (_, id) => ({ id })),
    null,
    1,
  ),
}
const SHOP = '<!doctype html><title>Shop</title><h1>Shop</h1>'
const WEB: Served = { say: '  Local:   ', type: 'text/html', body: SHOP }

// Two servers started by one command, the second slower than Gui waits for a page before it shows
// what there is. It comes up once `up` is in the project's folder.
const server = (first: Served, second: Served) => `
import { existsSync } from 'node:fs'
import { createServer } from 'node:http'
const listen = ({ say, type, status = 200, body, to }) => {
  const server = createServer((req, res) => {
    if (to && req.url === '/') return res.writeHead(307, { location: to }).end()
    res.writeHead(status, { 'content-type': type })
    res.end(body)
  })
  server.listen(0, '127.0.0.1', () => console.log(say + 'http://localhost:' + server.address().port + '/'))
}
listen(${JSON.stringify(first)})
const waiting = setInterval(() => {
  if (!existsSync('up')) return
  clearInterval(waiting)
  listen(${JSON.stringify(second)})
}, 50)
`

/** Opens the project, and waits until the first server's answer is what the preview shows. */
async function openFirst(session: GuiSession, first = API, second = WEB) {
  const { root } = session.fixture
  const file = join(root, 'package.json')
  const pkg = JSON.parse(readFileSync(file, 'utf8'))
  pkg.scripts = { dev: 'node server.mjs' }
  writeFileSync(file, JSON.stringify(pkg, null, 2))
  writeFileSync(join(root, 'server.mjs'), server(first, second))
  await session.chrome.evaluate((path) => window.gui.openRecent(path), root)
  const { devServer } = await session.waitForPreview()
  await waitFor(async () => !(await session.state()).preview.loading, 'the first answer')
  return { api: devServer.url as string, frontEndUp: () => writeFileSync(join(root, 'up'), '') }
}

const log = async (session: GuiSession) =>
  (await session.chrome.evaluate(() => window.gui.getLogs())).data

test('the app takes the place of its API once it’s up, and Back goes to the API', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite', open: 'recent' })
  const { api, frontEndUp } = await openFirst(session)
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

for (const [name, first] of [
  ['an API that says it’s running', { ...API, type: 'text/html', body: 'API is running...' }],
  ['Supabase’s Studio', { ...WEB, say: 'Studio URL: ', body: '<h1>Tables</h1>', to: '/project' }],
] as const) {
  test(`the app takes the place of ${name}`, async ({ launch }) => {
    const session = await launch({ fixture: 'vite', open: 'recent' })
    const { api, frontEndUp } = await openFirst(session, first)
    frontEndUp()
    await waitFor(async () => (await session.state()).devServer.url !== api, 'the app’s address')
    await expect((await session.previewPage()).locator('h1')).toHaveText('Shop')
  })
}

test('a page stays when another app of the project’s comes up', async ({ launch }) => {
  const session = await launch({ fixture: 'vite', open: 'recent' })
  const { api, frontEndUp } = await openFirst(session, { ...WEB, body: '<h1>Docs</h1>' })
  frontEndUp()
  await waitFor(async () => (await log(session)).split(WEB.say).length > 2, 'the other app')
  await new Promise((resolve) => setTimeout(resolve, 2500))
  const { devServer, preview } = await session.state()
  expect(devServer.url).toBe(api)
  expect(preview.url).toBe(api)
})

test('the 404 of the Vite behind an app makes way for the app', async ({ launch }) => {
  const session = await launch({ fixture: 'vite', open: 'recent' })
  const vite = { ...WEB, status: 404, body: '<h2>This is the Vite development server</h2>' }
  const { api, frontEndUp } = await openFirst(session, vite, { ...WEB, say: '* Listening on ' })
  frontEndUp()
  await waitFor(async () => (await session.state()).devServer.url !== api, 'the app’s address')
  await expect((await session.previewPage()).locator('h1')).toHaveText('Shop')
})

for (const [name, use] of [
  ['scrolled', async (session) => (await session.previewPage()).mouse.wheel(0, 300)],
  ['clicked', async (session) => (await session.previewPage()).mouse.click(200, 200)],
  ['picking', async (session) => session.chrome.evaluate(() => window.gui.toggleSelect())],
  ['writing to the agent', async (session) => session.chat.keyboard.type('The ids')],
  ['typing an address', async (session) => session.chrome.keyboard.type('u')],
  ['clicking in the toolbar', async (session) => session.chrome.mouse.click(300, 20)],
  ['reloaded', async (session) => session.chrome.evaluate(() => window.gui.reload())],
] as [string, (session: GuiSession) => Promise<unknown>][]) {
  test(`somebody who uses the API’s answer keeps it (${name})`, async ({ launch }) => {
    const session = await launch({ fixture: 'vite', open: 'recent' })
    const { api, frontEndUp } = await openFirst(session)
    await use(session)
    frontEndUp()
    await waitFor(async () => (await log(session)).includes(WEB.say), 'the front end')
    // Gui tries a printed address every second.
    await new Promise((resolve) => setTimeout(resolve, 2500))
    const { devServer, preview } = await session.state()
    expect(devServer.url).toBe(api)
    expect(preview.url).toBe(api)
  })
}
