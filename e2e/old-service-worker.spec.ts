import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { basename, join } from 'node:path'
import { inPage } from './helpers/ended-page'
import { waitFor } from './helpers/env'
import type { GuiSession } from './helpers/session'
import { expect, test } from './helpers/test'

// Projects take turns at a port. A service worker one of them leaves there answers for the next
// with its own page, whatever the new one's server says, after a reload and a restart too.

/**
 * Its worker keeps the page and answers with it, first from what it kept. With `slow`, the
 * server's own first answers are, so Gui would have the preview ask for the page ahead
 * (early-page.ts).
 */
const server = (
  name: string,
  port: number,
  slow: boolean,
) => `import { createServer } from 'node:http'
const worker = \`
self.skipWaiting()
addEventListener('activate', (event) => event.waitUntil(clients.claim()))
addEventListener('fetch', (event) => {
  if (event.request.mode !== 'navigate') return
  event.respondWith(caches.match('/').then((kept) => kept ?? fetch(event.request)))
})\`
const up = Date.now()
createServer(async (req, res) => {
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, up + ${slow ? 1500 : 0} - Date.now())))
  const [type, body] = req.url === '/worker.js'
    ? ['text/javascript', worker]
    : ['text/html', '<!doctype html><title>${name}</title><h1>${name}</h1><script>localStorage.${name} = 1 + Number(localStorage.${name} ?? 0)</script>']
  res.writeHead(200, { 'content-type': type }).end(body)
}).listen(${port}, '127.0.0.1', () => console.log('Local: http://localhost:${port}/'))
`

async function freePort() {
  const probe = createServer()
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const { port } = probe.address() as AddressInfo
  await new Promise((resolve) => probe.close(resolve))
  return port
}

const heading = async (session: GuiSession) => (await session.previewPage()).locator('h1')

test('a service worker an earlier project left at the port doesn’t answer for the next', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite', open: 'recent' })
  const port = await freePort()
  const project = (name: string) => {
    const root = join(session.fixture.root, '..', `${name}-app`)
    mkdirSync(root)
    const pkg = { name, private: true, scripts: { dev: 'node server.mjs' } }
    writeFileSync(join(root, 'package.json'), JSON.stringify(pkg))
    writeFileSync(join(root, 'server.mjs'), server(name, port, name === 'Blog'))
    return realpathSync(root)
  }
  const folders = { Shop: project('Shop'), Blog: project('Blog') }
  const roots = Object.values(folders)
  const { root: fixture, userData } = session.fixture
  writeFileSync(join(userData, 'trusted-projects.json'), JSON.stringify([fixture, ...roots]))
  const recent = [fixture, ...roots].map((root) => ({ root, name: basename(root), openedAt: 1 }))
  writeFileSync(join(userData, 'recent-projects.json'), JSON.stringify(recent))
  /** Closes the project that's open, and waits until its server has let go of the port. */
  const leave = async () => {
    const { activeTab } = await session.state()
    await session.chrome.evaluate((tab) => {
      window.gui.newTab()
      window.gui.closeTab(tab)
    }, activeTab)
    await waitFor(async () => !(await session.state()).project, 'the start screen')
    const taken = () =>
      fetch(`http://127.0.0.1:${port}/`).then(
        () => true,
        () => false,
      )
    await waitFor(async () => !(await taken()), 'the port to be free')
  }
  const show = async (name: keyof typeof folders) => {
    await leave()
    await session.chrome.evaluate((root) => window.gui.openRecent(root), folders[name])
    await waitFor(async () => {
      const { project: open, preview, devServer } = await session.state()
      return (
        open?.root === folders[name] &&
        devServer.status === 'running' &&
        preview.visible &&
        !preview.loading
      )
    }, `${name}’s page`)
  }
  const workers = () =>
    inPage(session, 'navigator.serviceWorker.getRegistrations().then((all) => all.length)')
  const install = () =>
    inPage(
      session,
      `caches.open('pages').then((pages) => pages.add('/'))
        .then(() => navigator.serviceWorker.register('/worker.js'))
        .then(() => navigator.serviceWorker.ready).then(() => true)`,
    )

  // Clearing is quick; slow, it shows that no page is asked for before it's done.
  await session.app.evaluate(({ session: sessions }) => {
    const preview = sessions.fromPartition('persist:gui-preview')
    const clear = preview.clearStorageData.bind(preview)
    preview.clearStorageData = async (options) => {
      await new Promise((resolve) => setTimeout(resolve, 400))
      await clear(options)
    }
  })

  await show('Shop')
  await expect(await heading(session)).toHaveText('Shop')
  await install()
  const runs = await inPage(session, 'localStorage.Shop')
  expect(Number(runs)).toBeGreaterThan(0)

  await show('Blog')
  await expect(await heading(session)).toHaveText('Blog')
  expect(await workers()).toBe(0)
  expect(await inPage(session, 'caches.keys()')).toEqual([])
  // Nor did it run unseen. What isn't code stays, as in a browser.
  expect(await inPage(session, 'localStorage.Shop')).toBe(runs)
  await install()

  // And back, to a server that answers at once
  await show('Shop')
  await expect(await heading(session)).toHaveText('Shop')
  expect(await workers()).toBe(0)
  await install()

  // The same project again: its own worker stays, and answers without its server.
  await show('Shop')
  expect(await workers()).toBe(1)
  await inPage(
    session,
    `caches.open('pages').then((pages) => pages.put('/',
    new Response('<h1>Shop, kept</h1>', { headers: { 'content-type': 'text/html' } })))`,
  )
  await session.chrome.evaluate(() => window.gui.reload())
  await expect(await heading(session)).toHaveText('Shop, kept')
})
