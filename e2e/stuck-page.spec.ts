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

let times = 0

/**
 * The page runs `code` and then only computes, until it's let go: without a word, or with a
 * `turn` for other work now and then. Back once it has begun, as the page itself says with a
 * cookie, which is all that gets in and out of one that's stuck: no answer may be a slow machine.
 */
async function getStuck(session: GuiSession, { code = '', turn = '' } = {}) {
  const name = `busy${++times}`
  await inPreview(
    session,
    `${code}
    setTimeout(async () => {
      document.cookie = '${name}=1'
      while (document.cookie.includes('${name}=')) {
        for (const pause = performance.now() + 5; performance.now() < pause; );
        ${turn}
      }
    }, 50)`,
  )
  const cookie = (remove: boolean) =>
    session.app.evaluate(
      async ({ webContents }, { name, remove }) => {
        const preview = webContents.getAllWebContents().find((wc) => /^https?:/.test(wc.getURL()))
        if (!preview) return false
        const { cookies } = preview.session
        if (remove) await cookies.remove(preview.getURL(), name)
        return (await cookies.get({ name })).length > 0
      },
      { name, remove },
    )
  await waitFor(() => cookie(false), 'the page to be busy')
  return { letGo: () => cookie(true) }
}

const computed = (session: GuiSession) =>
  session.app.evaluate(({ app, webContents }) => {
    const preview = webContents.getAllWebContents().find((wc) => /^https?:/.test(wc.getURL()))
    const pid = preview?.getOSProcessId()
    return app.getAppMetrics().find((it) => it.pid === pid)?.cpu.cumulativeCPUUsage ?? 0
  })

/**
 * Until the page has computed for so long, which is what Gui goes by. On a busy machine that
 * takes longer than on the clock. Gui needs 1.5 seconds for a key, and may miss some of them.
 */
async function computes(session: GuiSession, seconds = 3) {
  const before = await computed(session)
  await waitFor(
    async () => (await computed(session)) - before >= seconds,
    `the page to compute for ${seconds} seconds`,
  )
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
  await computes(session, 12)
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
  await computes(session)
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
  const keys = `
    addEventListener('keydown', (event) => {
      window.pressed = (window.pressed ?? '') + event.key
      event.preventDefault()
    })`
  // `document.open` takes the preload's listeners with the page's own.
  const anew = `document.open(); document.write('<p>New</p>'); document.close(); pressed = '';`
  for (const before of ['', anew]) {
    const { letGo } = await getStuck(session, {
      code: before + keys,
      turn: 'await scheduler.yield()',
    })
    for (let presses = 0; presses < 3; presses++) {
      await press(session, 't')
      await computes(session)
    }
    await letGo()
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
  const { letGo } = await getStuck(session)
  await press(session, 't')
  await computes(session)
  await press(session, 't')
  await waitFor(async () => (await tabCount(session)) === 2, 'the new tab')
  expect((await seen()).ignored).toBe(true)
  await letGo()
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
  await waitFor(async () => (await seen()).unheard > 0, 'the page to say so')
  await pause(300)
  expect((await seen()).unheard).toBe(1)
})

test('Gui’s keys work in a page that’s stuck, once for each press', async ({ launch }) => {
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  const tabs = () => tabCount(session)
  const newTab = () => press(session, 't')
  expect(await tabs()).toBe(1)

  const { letGo } = await getStuck(session, {
    code: `addEventListener('keydown', (event) => { window.pressed = (window.pressed ?? '') + event.key })`,
  })
  await newTab()
  await computes(session)
  expect(await tabs()).toBe(1)
  await newTab()
  await waitFor(async () => (await tabs()) === 2, 'the new tab')
  // Free again, when it has the first press to hand on still.
  await letGo()
  await waitFor(async () => (await inPreview(session, '1')) === 1, 'the page to be free again')
  await pause(1000)
  // It got the first one, never the second, and neither ran again.
  expect(await inPreview(session, 'window.pressed')).toBe('t')
  expect(await tabs()).toBe(2)
})
