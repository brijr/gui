import { waitFor } from './helpers/env'
import { expect, test } from './helpers/test'

test.skip(process.platform !== 'linux', 'Only Chromium on Linux takes the page for covering Gui')

// Playwright has every page it's connected to count as seen, so the bars never stop drawing
// here. What's looked at is whether Gui keeps them from it, which is what cures it outside.
test('the bars are kept drawing while the page is zoomed in, and only while they are seen', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  /** Whether the bars' page stops drawing once Chromium takes it for covered. */
  const mayRest = () =>
    session.app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]?.webContents.getBackgroundThrottling(),
    )
  const keptDrawing = async () => (await mayRest()) === false
  expect(await mayRest()).toBe(true)
  await session.chrome.evaluate(() => window.gui.zoomPreview(1))
  await waitFor(keptDrawing, 'the bars kept drawing beside the zoomed page')

  // Minimized, they rest like the page and the chat.
  const minimize = (on: boolean) =>
    session.app.evaluate(({ BrowserWindow }, value) => {
      const win = BrowserWindow.getAllWindows()[0]
      if (value) win?.minimize()
      else win?.restore()
    }, on)
  await minimize(true)
  await waitFor(mayRest, 'the bars at rest, minimized')
  await minimize(false)
  await waitFor(keptDrawing, 'the bars kept drawing again')

  // Under a sheet the page is out of sight, and covers nothing.
  const sheet = (open: boolean) =>
    session.chrome.evaluate((on) => window.gui.setShortcutsOpen(on), open)
  await sheet(true)
  await waitFor(mayRest, 'the page away under the sheet')
  await sheet(false)
  await waitFor(keptDrawing, 'the zoomed page back')

  await session.chrome.evaluate(() => window.gui.zoomPreview(0))
  await waitFor(mayRest, 'the bars free to rest at 100%')
})
