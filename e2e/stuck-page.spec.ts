import { writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { waitFor } from './helpers/env'
import type { GuiSession } from './helpers/session'
import { expect, test } from './helpers/test'
import { ask, installToolAgent } from './helpers/tool-agent'

// src/main/stuck-page.ts: a page in an endless loop holds back the one asked for, so its process
// is ended. Playwright gives a page up for good once its process ends, so what's in the preview
// is asked for through Electron here.

const html = (heading: string, script = '') =>
  `<!doctype html><meta charset="utf-8"><title>Shop</title><meta name="viewport" content="width=device-width"><body style="margin:0;height:4000px"><h1>${heading}</h1><script>${script}</script>`

/** Runs `code` in the preview's page: null if it doesn't answer within half a second. */
function inPreview(session: GuiSession, code: string): Promise<unknown> {
  return session.app.evaluate(async ({ webContents }, code) => {
    const preview = webContents.getAllWebContents().find((wc) => /^https?:/.test(wc.getURL()))
    if (!preview) return null
    return Promise.race([
      preview.mainFrame.executeJavaScript(code).catch(() => null),
      new Promise((resolve) => setTimeout(resolve, 500, null)),
    ])
  }, code)
}

const previewProcess = (session: GuiSession) =>
  session.app.evaluate(({ webContents }) =>
    webContents
      .getAllWebContents()
      .find((wc) => /^https?:/.test(wc.getURL()))
      ?.getOSProcessId(),
  )

const shows = (session: GuiSession, heading: string) =>
  waitFor(
    async () => (await inPreview(session, 'document.querySelector("h1")?.textContent')) === heading,
    `the page that says ${heading}`,
    { timeout: 30_000 },
  )

/** The page there now never answers again. */
async function getStuck(session: GuiSession) {
  await inPreview(session, 'setTimeout(() => { for (;;); }, 50)')
  await waitFor(async () => (await inPreview(session, '1')) === null, 'the page to be stuck')
}

test('Reload and the agent get past a page stuck in an endless loop', async ({ launch }) => {
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  const page = join(session.fixture.root, 'index.html')
  writeFileSync(page, html('Ready'))
  // Vite doesn't reload the page for this file in this fixture.
  await session.chrome.evaluate(() => window.gui.reload())
  await shows(session, 'Ready')
  await session.chrome.evaluate(() => window.gui.setViewport('iphone-17'))
  await waitFor(async () => (await inPreview(session, 'innerWidth')) === 402, 'the phone’s size')
  await inPreview(session, `sessionStorage.cart = '3 apples'`)
  // The page says where it's scrolled with its next frame, and Gui remembers that.
  await expect
    .poll(() =>
      inPreview(
        session,
        `scrollTo(0, 900)
        new Promise((drawn) => requestAnimationFrame(() => setTimeout(() => drawn(scrollY), 50)))`,
      ),
    )
    .toBe(900)

  await getStuck(session)
  const stuck = await previewProcess(session)
  writeFileSync(page, html('Mended', 'console.error("the new page’s own")'))
  await session.chrome.evaluate(() => window.gui.reload())
  await shows(session, 'Mended')
  expect(await previewProcess(session)).not.toBe(stuck)
  const left = '({ cart: sessionStorage.cart, width: innerWidth, y: Math.round(scrollY) })'
  await expect
    .poll(() => inPreview(session, left))
    .toEqual({ cart: '3 apples', width: 402, y: 900 })
  const { preview } = await session.state()
  expect(preview).toMatchObject({ visible: true, loading: false, error: null })
  await expect
    .poll(async () => JSON.stringify((await session.chatSnapshot()).meta.problems))
    .toContain('the new page’s own')

  // Picking works on the new page, at the size it's drawn.
  await inPreview(session, 'scrollTo(0, 0)')
  const scale = preview.frame?.scale ?? preview.zoom
  const picked = await session.pickAt({ x: 40 * scale, y: 40 * scale })
  expect('tag' in picked && picked.tag).toBe('h1')
  await session.chrome.evaluate(() => window.gui.stopSelecting())

  // The agent's reload, then an address: each answers once the page asked for is there.
  await installToolAgent(session)
  await getStuck(session)
  writeFileSync(page, html('Mended again'))
  const [reloaded, , snapshot] = await ask(session, [
    { name: 'preview_reload' },
    { name: 'preview_wait', args: { text: 'Mended again', ms: 10_000 } },
    { name: 'preview_snapshot' },
  ])
  expect(reloaded.isError, JSON.stringify(reloaded)).toBeFalsy()
  expect(JSON.stringify(snapshot.content)).toContain('Mended again')

  // This one's heading comes two seconds after the page does.
  const slow = createServer((_request, response) => void setTimeout(() => response.end(), 2000))
  await new Promise<void>((resolve) => slow.listen(0, '127.0.0.1', resolve))
  try {
    const { port } = slow.address() as AddressInfo
    await getStuck(session)
    writeFileSync(page, `<script src="http://127.0.0.1:${port}/"></script>${html('On sale')}`)
    const [opened, there] = await ask(session, [
      { name: 'preview_navigate', args: { path: '/?sale' } },
      { name: 'preview_snapshot' },
    ])
    expect(opened.isError, JSON.stringify(opened)).toBeFalsy()
    expect(JSON.stringify(there.content)).toContain('?sale')
    expect(JSON.stringify(there.content)).toContain('On sale')
  } finally {
    slow.closeAllConnections()
    slow.close()
  }
})

test('a page that takes its time is left to finish, and nothing ends a stuck one unasked', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  const before = await previewProcess(session)
  // Busy for a while, then done: the page asked for meanwhile comes in the same process.
  await inPreview(
    session,
    'setTimeout(() => { const end = performance.now() + 5000; while (performance.now() < end); }, 50)',
  )
  await waitFor(async () => (await inPreview(session, '1')) === null, 'the page to be busy')
  await session.chrome.evaluate(() => window.gui.reload())
  await waitFor(
    async () =>
      (await inPreview(session, 'performance.getEntriesByType("navigation")[0].type')) === 'reload',
    'the reload',
    { timeout: 30_000 },
  )
  expect(await previewProcess(session)).toBe(before)

  await getStuck(session)
  await new Promise((resolve) => setTimeout(resolve, 13_000))
  expect(await previewProcess(session)).toBe(before)
  expect((await session.state()).preview.error).toBeNull()
})

const tabCount = (session: GuiSession) =>
  session.app.evaluate(
    ({ webContents }) =>
      webContents.getAllWebContents().filter((wc) => wc.getURL().endsWith('/chat.html')).length,
  )

/** ⌘ or Ctrl and the key, pressed in the page. */
const press = (session: GuiSession, keyCode: string) =>
  session.app.evaluate(({ webContents }, keyCode) => {
    const preview = webContents.getAllWebContents().find((wc) => /^https?:/.test(wc.getURL()))
    const modifiers = [process.platform === 'darwin' ? ('meta' as const) : ('control' as const)]
    for (const type of ['keyDown', 'keyUp'] as const)
      preview?.sendInputEvent({ type, keyCode, modifiers })
  }, keyCode)

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

test('a page that crashes after Gui ran a key for it leaves Gui working', async ({ launch }) => {
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  await getStuck(session)
  await press(session, 't')
  await pause(3000)
  await press(session, 't')
  await waitFor(async () => (await tabCount(session)) === 2, 'the new tab')
  await session.app.evaluate(({ webContents }) => {
    const preview = webContents.getAllWebContents().find((wc) => /^https?:/.test(wc.getURL()))
    if (preview) process.kill(preview.getOSProcessId(), 'SIGKILL')
  })
  await pause(1500)
  const alive = session.app.evaluate(() => 'alive')
  expect(await Promise.race([alive, pause(8000)])).toBe('alive')
})

test('a page that splits its work up hears its keys, and keeps them', async ({ launch }) => {
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  const splits = `
    addEventListener('keydown', (event) => {
      window.pressed = (window.pressed ?? '') + event.key
      event.preventDefault()
    })
    setTimeout(async () => {
      for (const end = performance.now() + 8000; performance.now() < end; await scheduler.yield())
        for (const pause = performance.now() + 5; performance.now() < pause; );
    }, 50)`
  // `document.open` takes the preload's listeners with the page's own.
  const anew = `document.open(); document.write('<p>New</p>'); document.close(); pressed = '';`
  for (const before of ['', anew]) {
    await inPreview(session, before + splits)
    await pause(300)
    for (let times = 0; times < 3; times++) {
      await press(session, 't')
      await pause(2200)
    }
    await waitFor(async () => (await inPreview(session, '1')) === 1, 'the work to be done')
    expect(await inPreview(session, 'window.pressed')).toBe('ttt')
    expect(await tabCount(session)).toBe(1)
  }
})

test('a page that’s free again but has a lot to do gets its keys back', async ({ launch }) => {
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  await session.app.evaluate(({ webContents }) => {
    const preview = webContents.getAllWebContents().find((wc) => /^https?:/.test(wc.getURL()))
    if (!preview) return
    const seen = { ignored: false, unheard: 0 }
    // One with a lot to do may leave Gui's own question to the last: here it never answers that.
    const frame = preview.mainFrame
    const run = frame.executeJavaScript.bind(frame)
    frame.executeJavaScript = (code) => (code === '0' ? new Promise(() => {}) : run(code))
    Object.assign(globalThis, { seen, frame })
    const ignore = preview.setIgnoreMenuShortcuts.bind(preview)
    preview.setIgnoreMenuShortcuts = (on) => {
      seen.ignored = on
      ignore(on)
    }
    preview.on('ipc-message', (_event, channel) => {
      if (channel === 'preview-view:keys-unheard') seen.unheard++
    })
  })
  const seen = () =>
    session.app.evaluate(
      () => (globalThis as unknown as { seen: { ignored: boolean; unheard: number } }).seen,
    )
  await inPreview(
    session,
    'setTimeout(() => { const end = performance.now() + 5000; while (performance.now() < end); }, 50)',
  )
  await waitFor(async () => (await inPreview(session, '1')) === null, 'the page to be stuck')
  await press(session, 't')
  await pause(2500)
  await press(session, 't')
  await waitFor(async () => (await tabCount(session)) === 2, 'the new tab')
  expect((await seen()).ignored).toBe(true)
  await waitFor(async () => (await inPreview(session, '1')) === 1, 'the page to be free again')
  await pause(1000)
  expect((await seen()).ignored).toBe(true)
  await press(session, 'k')
  await waitFor(async () => !(await seen()).ignored, 'the menu to have its keys back')

  // However often a page takes its own document apart, it says so once.
  await inPreview(
    session,
    `(async () => {
      for (let times = 0; times < 50; times++) {
        const note = document.appendChild(document.createComment(''))
        note.remove()
        await new Promise((resolve) => setTimeout(resolve))
      }
    })()`,
  )
  await pause(300)
  expect((await seen()).unheard).toBe(1)
})

test('Gui’s keys work in a page that’s stuck, once for each press', async ({ launch }) => {
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  const tabs = () => tabCount(session)
  const newTab = () => press(session, 't')
  expect(await tabs()).toBe(1)

  // Free again after six seconds, when it has the first press to hand on still.
  await inPreview(
    session,
    `addEventListener('keydown', (event) => { window.pressed = (window.pressed ?? '') + event.key })
    setTimeout(() => { const end = performance.now() + 6000; while (performance.now() < end); }, 50)`,
  )
  await waitFor(async () => (await inPreview(session, '1')) === null, 'the page to be stuck')
  await newTab()
  await pause(3000)
  expect(await tabs()).toBe(1)
  await newTab()
  await waitFor(async () => (await tabs()) === 2, 'the new tab')
  await waitFor(async () => (await inPreview(session, '1')) === 1, 'the page to be free again')
  await pause(1000)
  // It got the first one, never the second, and neither ran again.
  expect(await inPreview(session, 'window.pressed')).toBe('t')
  expect(await tabs()).toBe(2)
})
