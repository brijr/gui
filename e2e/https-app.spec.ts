import { readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:https'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { pickIn } from './helpers/ended-page'
import { waitFor } from './helpers/env'
import { FIXTURES, lineOf } from './helpers/fixtures'
import { certificate } from './helpers/named-site'
import { expect, test } from './helpers/test'

// Vite's basic-ssl, Next.js's --experimental-https, Angular and ASP.NET serve an app over https
// with a certificate made on the spot, which no system trusts.
test('an app with a certificate of its own opens and works, and only on this computer', async ({
  launch,
}) => {
  const [fixture] = FIXTURES
  const { key, cert } = certificate(['localhost'])
  const session = await launch({
    fixture: 'vite',
    open: 'recent',
    args: ['--host-resolver-rules=MAP mapped.test 127.0.0.1'],
  })
  const { root } = session.fixture
  writeFileSync(join(root, 'key.pem'), key)
  writeFileSync(join(root, 'cert.pem'), cert)
  const config = join(root, 'vite.config.ts')
  const https = "server: {\n    https: { key: './key.pem', cert: './cert.pem' },"
  writeFileSync(config, readFileSync(config, 'utf8').replace('server: {', https))
  await session.chrome.evaluate((folder) => window.gui.openRecent(folder), root)

  const { preview } = await session.waitForPreview()
  expect(preview.url).toMatch(/^https:\/\/localhost:\d+\/$/)
  expect(preview).toMatchObject({ error: null, selectable: true })
  const page = await session.previewPage()
  await expect(page.locator('h1')).toHaveText(fixture.heading)

  // A pick finds the line that wrote it, by maps read with the same certificate.
  const picked = await pickIn(session, fixture.selector)
  expect(picked.source).toMatchObject({
    file: fixture.file,
    line: lineOf(root, fixture.file, fixture.marker),
    approximate: false,
  })

  // Hot reload's web socket gets through: the page changes and stays the same page.
  await page.evaluate(() => Object.assign(window, { before: true }))
  const app = join(root, fixture.file)
  writeFileSync(app, readFileSync(app, 'utf8').replace(fixture.heading, 'Changed'))
  await expect(page.locator('h1')).toHaveText('Changed')
  expect(await page.evaluate(() => 'before' in window)).toBe(true)

  // Another server with that certificate, by the ways a page can ask it.
  const asked: string[] = []
  const api = createServer({ key, cert }, (req, res) => {
    asked.push(req.headers.host ?? '')
    res.writeHead(200, { 'access-control-allow-origin': '*' }).end('API')
  }).listen(0, '127.0.0.1')
  await new Promise((resolve) => api.once('listening', resolve))
  const { port } = api.address() as AddressInfo
  const from = (host: string) =>
    page.evaluate(
      (url) =>
        fetch(url).then(
          (answer) => answer.text(),
          () => 'refused',
        ),
      `https://${host}:${port}/`,
    )
  try {
    for (const host of ['localhost', '127.0.0.1', 'app.localhost'])
      expect(await from(host), host).toBe('API')
    // A name that's only mapped to this computer can lead elsewhere tomorrow.
    expect(await from('mapped.test')).toBe('refused')

    // Of Gui's sessions, the two previews' alone take it: not a website's, a canvas picture's, or
    // the one its own pages use.
    const by = (partition: string | null, host = 'localhost') =>
      session.app.evaluate(
        ({ session: sessions }, { partition, url }) => {
          const one = partition ? sessions.fromPartition(partition) : sessions.defaultSession
          return one.fetch(url).then(
            (answer) => answer.text(),
            () => 'refused',
          )
        },
        { partition, url: `https://${host}:${port}/` },
      )
    for (const partition of ['persist:gui-preview', 'persist:remote-preview']) {
      expect(await by(partition), partition).toBe('API')
      expect(await by(partition, 'mapped.test'), partition).toBe('refused')
    }
    for (const partition of [null, 'gui-canvas-capture', 'gui-website-1'])
      expect(await by(partition), String(partition)).toBe('refused')
  } finally {
    api.closeAllConnections()
    api.close()
  }
  expect(asked.filter((host) => host.startsWith('mapped'))).toEqual([])

  // Reload shows it again.
  await session.chrome.evaluate(() => window.gui.reload())
  await waitFor(async () => !(await page.evaluate(() => 'before' in window)), 'the page anew')
  await expect(page.locator('h1')).toHaveText('Changed')
})
