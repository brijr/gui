import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { GuiSession } from './helpers/session'
import { expect, test } from './helpers/test'
import { ask, installToolAgent } from './helpers/tool-agent'

// A page with unsaved work (an editor, a form, a router's blocker) has the browser ask "Leave
// site?". Nothing asks in the preview, so the page can't hold back what was asked for.

const PAGE = `<!doctype html><title>Editor</title>
<input id="draft"><a id="link" href="/?linked">Elsewhere</a>
<script>
  addEventListener('beforeunload', (event) => {
    event.preventDefault()
    event.returnValue = ''
  })
</script>`

/** Types in the page as the user does, without which Chromium never asks; its own mark is on it. */
async function type(session: GuiSession) {
  const page = await session.previewPage()
  await page.locator('#draft').click()
  // Chromium puts back what was typed when the page comes back from the history.
  await page.locator('#draft').clear()
  await page.keyboard.type('unsaved')
  await expect(page.locator('#draft')).toHaveValue('unsaved')
  await page.evaluate(() => {
    document.documentElement.dataset.before = 'yes'
  })
}

/** Another page is there, at `path`, and the address bar says so. */
async function left(session: GuiSession, path: string) {
  const page = await session.previewPage()
  await expect(page.locator('html:not([data-before]) #draft')).toBeVisible()
  await expect
    .poll(async () => {
      const { url, loading, error } = (await session.state()).preview
      return { path: url?.replace(/^http:\/\/[^/]+/, ''), loading, error }
    })
    .toEqual({ path, loading: false, error: null })
}

test('Reload, links, the app’s own reload, Back and the agent leave a page with unsaved work', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  writeFileSync(join(session.fixture.root, 'index.html'), PAGE)
  // Vite doesn't reload the page for this file in this fixture.
  await session.chrome.evaluate(() => window.gui.reload())
  const page = await session.previewPage()
  await expect(page.locator('#draft')).toBeVisible()
  // Playwright answers a dialog nobody listens for, and trips over one Gui has answered already.
  page.on('dialog', () => undefined)

  await type(session)
  await session.chrome.evaluate(() => window.gui.reload())
  await left(session, '/')

  await type(session)
  await page.locator('#link').click()
  await left(session, '/?linked')

  // As Vite does when it can't update the page in place.
  await type(session)
  await page.evaluate(() => void setTimeout(() => location.reload()))
  await left(session, '/?linked')

  await type(session)
  await session.chrome.evaluate(() => window.gui.back())
  await left(session, '/')

  await installToolAgent(session)
  await type(session)
  const [reloaded] = await ask(session, [{ name: 'preview_reload' }])
  expect(reloaded.isError, JSON.stringify(reloaded)).toBeFalsy()
  await left(session, '/')

  await type(session)
  const [opened] = await ask(session, [{ name: 'preview_navigate', args: { path: '/?agent' } }])
  expect(opened.isError, JSON.stringify(opened)).toBeFalsy()
  await left(session, '/?agent')
})
