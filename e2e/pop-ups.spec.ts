import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { delimiter, join } from 'node:path'
import { sleep, TAKES_FOCUS, takesFocus, waitFor } from './helpers/env'
import type { GuiSession } from './helpers/session'
import { expect, test } from './helpers/test'
import { ask, installToolAgent } from './helpers/tool-agent'

// The windows the user's own app opens (src/main/pop-ups.ts): a sign-in that answers the page that
// asked for it, and a file the app made. The provider here is a page of the test's own.

let server: Server
let provider: string

test.beforeAll(async () => {
  server = createServer((request, response) => {
    if (request.url === '/export.csv') {
      response.writeHead(200, { 'content-disposition': 'attachment; filename="export.csv"' })
      return response.end('a,b\n1,2\n')
    }
    response.writeHead(200, { 'content-type': 'text/html' })
    response.end(`<!doctype html><title>accounts.google.com</title>
<button id="yes" onclick="opener.postMessage({ token: 'signed-in' }, '*'); window.close()">Allow</button>
<button id="more" onclick="document.title = String(window.open('/more', 'more', 'width=500'))">More</button>
<a id="tab" href="/tab" target="_blank">Privacy</a>
<a id="file" href="file:///etc/hosts">File</a>
<a id="app" href="zoommtg://join">App</a>`)
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()))
  provider = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

test.afterAll(() => {
  server.closeAllConnections()
  server.close()
})

const page = () => `<!doctype html><title>Shop</title><h1>Shop</h1>
<button id="sign-in" onclick="note(window.open('${provider}/login', 'auth', 'width=500,height=600,left=-4000,frame=no,title=Google'))">Sign in</button>
<button id="late" onclick="w = window.open('', 'late', 'width=400,height=600'); note(w); setTimeout(() => { w.location.href = '${provider}/login' }, 300)">Sign in later</button>
<button id="own" onclick="note(window.open('/?callback', 'own', 'width=500,height=600'))">Own</button>
<button id="report" onclick="note(window.open(file('<h1>Report</h1>', 'text/html')))">Report</button>
<a id="report-link" target="_blank">Report</a>
<button id="pdf" onclick="note(window.open(file(pdf(), 'application/pdf')))">PDF</button>
<button id="written" onclick="w = window.open(); note(w); w.document.write('<h1>Invoice</h1>')">Invoice</button>
<button id="csv" onclick="note(window.open('${provider}/export.csv', 'csv', 'width=500'))">Export</button>
<button id="slow" onclick="setTimeout(() => note(window.open('${provider}/slow', 'slow', 'width=500')), 5500)">Slow</button>
<button id="fourth" onclick="note(window.open('${provider}/fourth', 'fourth', 'width=500'))">Fourth</button>
<button id="soon" onclick="setTimeout(() => note(window.open('${provider}/soon', 'soon', 'width=500')), 1000)">Soon</button>
<button id="alone" onclick="note(window.open('${provider}/alone'))">Alone</button>
<button id="shut" onclick="note(window.open('${provider}/shut', '', 'noopener,width=500'))">Shut</button>
<a id="link" target="_blank" href="${provider}/link">Link</a>
<a id="own-link" target="_blank" href="/?own-link">Own link</a>
<script>
  window.answers = []
  window.opened = []
  const note = (w) => opened.push(w ? 'window' : 'null')
  const pdf = () => {
    const parts = ['1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj', '2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj', '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj']
    return '%PDF-1.4\\n' + parts.join('\\n') + '\\ntrailer<</Root 1 0 R/Size 4>>\\n%%EOF'
  }
  const file = (text, type) => URL.createObjectURL(new Blob([text], { type }))
  document.getElementById('report-link').href = file('<h1>Linked</h1>', 'text/html')
  addEventListener('message', (event) => answers.push(event.data))
</script>`

/** Gui with the shop in its preview, and what it opens in the user's browser noted, not opened. */
async function shop(
  launch: (options: { fixture: 'vite'; env?: Record<string, string> }) => Promise<GuiSession>,
  env: Record<string, string> = {},
) {
  const session = await launch({ fixture: 'vite', env })
  const { base } = session.fixture
  // On Linux Gui runs xdg-open for that (src/main/desktop-open.ts).
  if (process.platform === 'linux')
    writeFileSync(join(base, 'xdg-open'), `#!/bin/sh\necho "$1" >> '${join(base, 'opened')}'\n`, {
      mode: 0o755,
    })
  await session.app.evaluate(
    ({ shell }, first) => {
      const store = globalThis as { inBrowser?: string[] }
      store.inBrowser = []
      shell.openExternal = async (url) => void store.inBrowser?.push(url)
      process.env.PATH = first + process.env.PATH
    },
    process.platform === 'linux' ? base + delimiter : '',
  )
  await session.waitForPreview()
  writeFileSync(join(session.fixture.root, 'index.html'), page())
  await session.chrome.evaluate(() => window.gui.reload())
  const preview = await session.previewPage()
  await expect(preview.locator('#sign-in')).toBeVisible()
  await preview.evaluate(() => {
    document.documentElement.dataset.before = 'yes'
  })
  return { session, preview }
}

const inBrowser = async (session: GuiSession) => {
  const opened = join(session.fixture.base, 'opened')
  if (existsSync(opened)) return readFileSync(opened, 'utf8').trim().split('\n')
  return session.app.evaluate(() => (globalThis as { inBrowser?: string[] }).inBrowser ?? [])
}

/** Every window but Gui's own */
function popUps(session: GuiSession) {
  return session.app.evaluate(({ BrowserWindow, screen, session: sessions }) =>
    BrowserWindow.getAllWindows()
      // One that closes itself has lost its page a moment before.
      .filter((win) => !win.webContents.isDestroyed())
      .filter((win) => !win.webContents.getURL().endsWith('/index.html'))
      .map((win) => {
        const { workArea } = screen.getDisplayMatching(win.getBounds())
        const { x, y } = win.getBounds()
        // Electron has this and leaves it out of its types.
        const preferences = (
          win.webContents as unknown as {
            getLastWebPreferences(): { preload?: string; sandbox?: boolean } | null
          }
        ).getLastWebPreferences()
        return {
          url: win.webContents.getURL(),
          title: win.getTitle(),
          visible: win.isVisible(),
          seen: win.getOpacity(),
          focused: win.isFocused(),
          onScreen: x >= workArea.x && y >= workArea.y,
          child: win.getParentWindow() !== null,
          preload: preferences?.preload ?? null,
          sandbox: preferences?.sandbox ?? null,
          sameSession: win.webContents.session === sessions.fromPartition('persist:gui-preview'),
        }
      }),
  )
}

/** What `code` gives in the pop-up's page, as after a click there. (Playwright loses its place over
 * a link refused there.) */
const inPopUp = (session: GuiSession, code: string) =>
  session.app.evaluate(
    ({ BrowserWindow }, js) =>
      BrowserWindow.getAllWindows()
        .find((win) => !win.webContents.getURL().endsWith('/index.html'))
        ?.webContents.mainFrame.executeJavaScript(js, true),
    code,
  )

/**
 * As a click on the close button does, once Gui is done with what it's doing. The debugger runs
 * this in the middle of anything, and a window gone while Electron is telling of it leaves Gui
 * stuck behind an error box.
 */
const closePopUps = (session: GuiSession) =>
  session.app.evaluate(({ BrowserWindow }) => {
    for (const win of BrowserWindow.getAllWindows())
      if (!win.webContents.getURL().endsWith('/index.html'))
        setImmediate(() => !win.isDestroyed() && win.close())
  })

const onePopUp = async (session: GuiSession, url: string | RegExp) =>
  waitFor(async () => {
    const [only, ...others] = await popUps(session)
    const there = typeof url === 'string' ? only?.url === url : only && url.test(only.url)
    return there && others.length === 0 ? only : null
  }, `the pop-up at ${url}`)

const pageAt = (session: GuiSession, part: string) =>
  waitFor(
    () =>
      session.app
        .context()
        .pages()
        .find((it) => it.url().includes(part)),
    `the page at ${part}`,
  )

test('a sign-in in a pop-up answers the app, and says whose page it is', async ({ launch }) => {
  const { session, preview } = await shop(launch)

  await preview.locator('#sign-in').click()
  // Until the sign-in has come, the window is the app's own, and says so.
  await expect.poll(async () => (await popUps(session))[0]?.title).toBe(provider)
  const there = await onePopUp(session, `${provider}/login`)
  expect(there).toMatchObject({
    title: provider,
    visible: true,
    onScreen: true,
    child: true,
    preload: null,
    sandbox: true,
    sameSession: true,
  })
  if (process.env.GUI_E2E_HIDDEN === '1') expect(there).toMatchObject({ seen: 0, focused: false })
  // Nothing further from there: no window, no tab, no file, no other app.
  const signIn = await pageAt(session, '/login')
  for (const id of ['#more', '#tab', '#file', '#app'])
    await signIn.locator(id).click({ noWaitAfter: true })
  await expect.poll(() => inPopUp(session, 'document.title')).toBe('null')
  await onePopUp(session, `${provider}/login`)
  // Nor small or away, where its address can't be read.
  const before = await session.app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows().map((win) => win.getBounds()),
  )
  await inPopUp(
    session,
    'resizeTo(10, 10); moveTo(-5000, -5000); new Promise((done) => setTimeout(done, 300))',
  )
  expect(
    await session.app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().map((win) => win.getBounds()),
    ),
  ).toEqual(before)

  await inPopUp(session, "document.getElementById('yes').click()")
  await expect.poll(() => popUps(session)).toEqual([])
  // The app fills an empty one later, as Firebase and Auth0 do.
  await preview.locator('#late').click()
  await onePopUp(session, `${provider}/login`)
  await (await pageAt(session, '/login')).locator('#yes').click()
  await expect.poll(() => popUps(session)).toEqual([])

  expect(
    await preview.evaluate('[answers, opened, document.documentElement.dataset.before]'),
  ).toEqual([[{ token: 'signed-in' }, { token: 'signed-in' }], ['window', 'window'], 'yes'])
  expect(await inBrowser(session)).toEqual([])
})

test('a file the app made opens beside it, and the app stays', async ({ launch }) => {
  const { session, preview } = await shop(launch)
  const app = (await session.state()).preview.url
  for (const [id, words] of [
    ['#report', 'Report'],
    ['#report-link', 'Linked'],
    ['#written', 'Invoice'],
  ] as const) {
    await preview.locator(id).click()
    await expect.poll(() => inPopUp(session, 'document.body?.innerText')).toBe(words)
    const [there] = await popUps(session)
    expect(there).toMatchObject({ title: new URL(app ?? '').origin, preload: null })
    // Three clicks within ten seconds are all there are.
    await closePopUps(session)
    await expect.poll(() => popUps(session)).toEqual([])
  }
  await session.chrome.evaluate(() => window.gui.reload())
  await expect(preview.locator('html:not([data-before]) #report')).toBeVisible()
  expect((await session.state()).preview).toMatchObject({ url: app, visible: true, error: null })
})

test('links, addresses alone and pages nobody clicked in go where they went', async ({
  launch,
}) => {
  const { session, preview } = await shop(launch)
  await preview.locator('#link').click()
  await expect.poll(() => inBrowser(session)).toEqual([`${provider}/link`])
  await preview.locator('#alone').click()
  await expect.poll(() => inBrowser(session)).toHaveLength(2)
  await preview.locator('#shut').click()
  await expect.poll(() => inBrowser(session)).toHaveLength(3)
  expect(await inBrowser(session)).toEqual(
    ['link', 'alone', 'shut'].map((at) => `${provider}/${at}`),
  )

  // More than five seconds after the click, and with no click at all.
  await preview.locator('#slow').click()
  await expect
    .poll(() => preview.evaluate('opened'), { timeout: 10_000 })
    .toEqual(['null', 'null', 'null'])
  await preview.evaluate("note(window.open('', 'x', 'width=500'))")
  expect(await preview.evaluate('opened.at(-1)')).toBe('null')
  expect(await inBrowser(session)).toHaveLength(3)
  expect(await popUps(session)).toEqual([])

  await preview.locator('#own-link').click()
  await expect(preview.locator('html:not([data-before]) #report')).toBeVisible()
  expect((await session.state()).preview.url).toContain('/?own-link')
  expect(await popUps(session)).toEqual([])
})

test('a PDF shows in one, and a website in the preview gets none', async ({ launch }) => {
  const { session, preview } = await shop(launch)
  await preview.locator('#pdf').click()
  // Chromium's own viewer, in a frame of the pop-up's
  const viewer = () =>
    session.app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()
        .flatMap((win) => win.webContents.mainFrame.framesInSubtree)
        .some((frame) => frame.url.startsWith('chrome-extension://')),
    )
  await expect.poll(viewer).toBe(true)
  expect(await popUps(session)).toHaveLength(1)
  await closePopUps(session)
  await expect.poll(() => popUps(session)).toEqual([])

  await preview.evaluate((to) => {
    location.href = to
  }, `${provider}/login`)
  await preview.locator('#more').click()
  await expect.poll(() => inBrowser(session)).toEqual([`${provider}/more`])
  expect(await popUps(session)).toEqual([])
})

test('with three open, the next goes to the browser', async ({ launch }) => {
  const { session, preview } = await shop(launch)
  for (const id of ['#sign-in', '#own', '#written']) await preview.locator(id).click()
  await expect.poll(async () => (await popUps(session)).length).toBe(3)
  // Three clicks within ten seconds are all there are, so the fourth waits.
  await sleep(10_500)
  await preview.locator('#fourth').click()
  await expect.poll(() => inBrowser(session)).toEqual([`${provider}/fourth`])
  expect(await popUps(session)).toHaveLength(3)
})

test('an agent’s click opens no window', async ({ launch }) => {
  const { session, preview } = await shop(launch)
  await installToolAgent(session)
  // The user's own click just before doesn't lend the agent its turn, nor what comes a little later.
  for (const [at, selector] of ['#sign-in', '#soon'].entries()) {
    await preview
      .locator('h1, body')
      .first()
      .click({ position: { x: 5, y: 5 } })
    const [clicked] = await ask(session, [{ name: 'preview_click', args: { selector } }])
    expect(clicked.isError, JSON.stringify(clicked)).toBeFalsy()
    await expect.poll(() => preview.evaluate('opened.length')).toBe(at + 1)
  }
  expect(await popUps(session)).toEqual([])
})

test('a pop-up goes with its tab, outlasts a reload, and closes with its project', async ({
  launch,
}) => {
  const { session, preview } = await shop(launch)
  await preview.locator('#own').click()
  const own = await onePopUp(session, /\?callback$/)
  await expect(preview.locator('html[data-before]')).toHaveCount(1)
  expect(own.visible).toBe(true)
  // Filling the screen, its address couldn't be read.
  const fills = `document.documentElement.requestFullscreen().catch(() => undefined)
    new Promise((done) => setTimeout(() => done(document.fullscreenElement !== null), 700))`
  expect(await inPopUp(session, fills)).toBe(false)

  await session.chrome.evaluate(() => window.gui.reload())
  await expect(preview.locator('html:not([data-before]) #report')).toBeVisible()
  await onePopUp(session, /\?callback$/)

  const { activeTab } = await session.state()
  await session.chrome.evaluate(() => window.gui.newTab())
  await expect.poll(async () => (await popUps(session))[0]?.visible).toBe(false)
  await session.chrome.evaluate((id) => window.gui.selectTab(id), activeTab)
  await expect.poll(async () => (await popUps(session))[0]?.visible).toBe(true)

  await session.chrome.evaluate((id) => window.gui.closeTab(id), activeTab)
  await expect.poll(() => popUps(session)).toEqual([])
})

test('a pop-up has the keyboard, and Close Tab closes it rather than the tab', async ({
  launch,
}) => {
  test.skip(takesFocus, TAKES_FOCUS)
  // In the background, as the other tests run it, Gui gives no window the keyboard.
  const { session, preview } = await shop(launch, { GUI_E2E_BACKGROUND: '0' })
  await session.bringToFront()
  await preview.locator('#sign-in').click()
  await onePopUp(session, `${provider}/login`)
  await expect.poll(async () => (await popUps(session))[0]?.focused).toBe(true)
  await session.app.evaluate(({ Menu }) => {
    const items = Menu.getApplicationMenu()?.items.flatMap((item) => item.submenu?.items ?? [])
    items?.find((item) => item.label === 'Close Tab')?.click()
  })
  await expect.poll(() => popUps(session)).toEqual([])
  expect((await session.state()).project).not.toBeNull()
})

test('a pop-up for a download closes once it’s saved, and one open doesn’t keep Gui from quitting', async ({
  launch,
}) => {
  const { session, preview } = await shop(launch)
  await session.app.evaluate(
    ({ session: sessions }, to) => {
      sessions
        .fromPartition('persist:gui-preview')
        .on('will-download', (_event, item) => item.setSavePath(to))
    },
    join(session.fixture.base, 'export.csv'),
  )
  await preview.locator('#csv').click()
  await expect.poll(() => preview.evaluate('opened')).toEqual(['window'])
  await expect.poll(() => popUps(session)).toEqual([])

  await preview.locator('#sign-in').click()
  await onePopUp(session, `${provider}/login`)
  const signIn = await pageAt(session, '/login')
  await signIn.evaluate("addEventListener('beforeunload', (event) => event.preventDefault())")
  await signIn.locator('#more').click()
  const child = session.app.process()
  await session.app
    .evaluate(({ app }) => void setImmediate(() => app.quit()))
    .catch(() => undefined)
  await expect.poll(() => child.exitCode ?? child.signalCode, { timeout: 15_000 }).not.toBeNull()
})
