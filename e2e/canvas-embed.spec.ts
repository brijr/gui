import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { waitFor } from './helpers/env'
import { FIXTURES } from './helpers/fixtures'
import { launchGui } from './helpers/session'

test('canvas thumbnail includes a nested frame’s logo and button text, and bounds stalled assets', async () => {
  const base = await mkdtemp(join(tmpdir(), 'gui-embed-'))
  const root = join(base, 'project')
  const userData = join(base, 'profile')
  await Promise.all([mkdir(root), mkdir(userData)])
  let stalled = false
  const server = createServer((req, res) => {
    if (req.url === '/stall.svg') {
      stalled = true
      return
    }
    setTimeout(() => {
      res.setHeader('Content-Type', 'image/svg+xml')
      res.end(
        '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100" fill="lime"/></svg>',
      )
    }, 500)
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  try {
    const session = await launchGui(
      { base, root, userData, spec: FIXTURES[0] },
      { fixture: 'vite', open: 'recent', reducedMotion: 'reduce' },
      test.info(),
    )
    try {
      await session.chrome.getByRole('button', { name: /New canvas/ }).click()
      const canvas = await waitFor(async () => (await session.state()).board, 'the canvas')
      const canvasRoot = (await session.state()).project?.root ?? ''
      await session.app.evaluate(({ session }) => {
        session.fromPartition('gui-canvas-capture').webRequest.onBeforeRequest((request, done) => {
          if (request.url.endsWith('/assets/after.html')) {
            setTimeout(() => done({}), 400)
          } else {
            done({})
          }
        })
      })
      const { port } = server.address() as AddressInfo
      await writeFile(
        join(canvasRoot, 'assets', 'after.html'),
        `<!doctype html><body style="margin:0">
        <header><img loading="lazy" decoding="async" width="100" height="100" style="display:block">
          <button hidden style="background:white;color:black;border:0;font:bold 24px sans-serif">Lawyers</button>
        </header>
        <script>
          const logo = document.images[0];
          logo.onload = () => { document.querySelector('button').hidden = false; };
          onload = () => requestAnimationFrame(() => {
            logo.src = 'http://127.0.0.1:${port}/logo.svg';
          });
        </script>`,
      )
      await writeFile(
        join(canvasRoot, 'assets', 'mobile.html'),
        `<!doctype html><body style="margin:0">
        <iframe title="Mobile page" style="display:block;border:0;width:390px;height:400px"></iframe>
        <script>onload = () => requestAnimationFrame(() => {
          document.querySelector('iframe').src = 'after.html';
        })</script>`,
      )
      const comparison = `<!doctype html><body style="margin:0">
        <iframe title="After" src="../assets/mobile.html" style="display:block;border:0;width:390px;height:400px"></iframe>`
      await writeFile(join(canvasRoot, 'frames', 'comparison.html'), comparison)
      const captured = (id: string) =>
        waitFor(
          async () =>
            (await session.state()).board?.frames.find(
              (frame) => frame.id === id && frame.captured,
            ),
          `the ${id} thumbnail`,
          { timeout: 8_000 },
        )
      await captured('comparison')
      await session.chrome.evaluate(() => window.gui.boardOpenFrame('comparison'))
      const live = await session.previewPage()
      const mobile = live
        .frameLocator('iframe[title="After"]')
        .frameLocator('iframe[title="Mobile page"]')
      await expect(mobile.locator('img')).toHaveJSProperty('naturalWidth', 100)
      await expect(mobile.getByRole('button', { name: 'Lawyers' })).toBeVisible()
      await session.chrome.evaluate(() => window.gui.boardOpenFrame(null))
      await waitFor(async () => (await session.state()).board?.open === null, 'back on the canvas')
      await expect(session.chrome.locator('[data-frame="comparison"]').last()).toHaveAttribute(
        'data-thumb',
        /^[1-9][0-9]*$/,
      )
      const thumbnail = join(userData, 'canvas-thumbnails', canvas.id, 'comparison.jpg')
      const read = () =>
        session.app.evaluate(({ nativeImage }, path) => {
          const image = nativeImage.createFromPath(path)
          const logo = Array.from(
            image.crop({ x: 40, y: 40, width: 1, height: 1 }).toBitmap().subarray(0, 3),
          )
          const button = image.crop({ x: 0, y: 200, width: 200, height: 64 }).toBitmap()
          let darkPixels = 0
          for (let offset = 0; offset < button.length; offset += 4) {
            if (button[offset] < 80 && button[offset + 1] < 80 && button[offset + 2] < 80)
              darkPixels++
          }
          return { logo, darkPixels }
        }, thumbnail)
      // A thumbnail waits 1.5 s for what comes late (READY_TIMEOUT_MS), and this page takes 0.9:
      // a slow machine can run out of it, so it's taken again. One that doesn't wait for the
      // frames within is never whole.
      let { logo, darkPixels } = await read()
      for (let again = 1; again <= 4 && darkPixels <= 100; again++) {
        const { mtimeMs } = await stat(thumbnail)
        await writeFile(
          join(canvasRoot, 'frames', 'comparison.html'),
          `${comparison}<!-- ${again} -->`,
        )
        await waitFor(
          async () => (await stat(thumbnail).catch(() => ({ mtimeMs }))).mtimeMs !== mtimeMs,
          'the thumbnail taken again',
          { timeout: 8_000 },
        )
        ;({ logo, darkPixels } = await read())
      }
      expect.soft(logo[1]).toBeGreaterThan(220)
      expect.soft(logo[2]).toBeLessThan(40)
      expect.soft(darkPixels).toBeGreaterThan(100)

      await writeFile(
        join(canvasRoot, 'assets', 'stalled.html'),
        `<!doctype html><img loading="lazy"><script>
          onload = () => requestAnimationFrame(() => {
            document.images[0].src = 'http://127.0.0.1:${port}/stall.svg';
          });
        </script>`,
      )
      await writeFile(
        join(canvasRoot, 'frames', 'stalled.html'),
        `<!doctype html><iframe title="Inaccessible frame" sandbox srcdoc="<p>Opaque origin</p>"></iframe>
        <iframe title="Stalled image" src="../assets/stalled.html"></iframe>`,
      )
      await captured('stalled')
      expect(stalled).toBe(true)
      await writeFile(join(canvasRoot, 'frames', 'next.html'), '<!doctype html><h1>Next frame</h1>')
      await captured('next')
    } finally {
      await session.close()
    }
  } finally {
    server.close()
    server.closeAllConnections()
    await rm(base, { recursive: true, force: true })
  }
})
