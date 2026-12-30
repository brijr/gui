import { spawn } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import { inPage, pickIn } from './helpers/ended-page'
import { sleep, waitFor } from './helpers/env'
import { FIXTURES, lineOf } from './helpers/fixtures'
import { namedSites, siteArgs } from './helpers/named-site'
import type { GuiSession } from './helpers/session'
import { expect, test } from './helpers/test'

// Laravel Herd, Valet, DDEV and people's own hosts entries give a project an address such as
// https://myapp.test, served on this computer by a proxy Gui didn't start. Gui asks once whether
// it's the person's own app. Here the names and the proxy are the test's: nothing of the system's
// is touched (helpers/named-site.ts).

const YES = 'Yes, it’s mine'
const closers: (() => unknown)[] = []
test.afterEach(async () => {
  for (const close of closers.splice(0)) await close()
})

async function serve(...sites: Parameters<typeof namedSites>) {
  const served = await namedSites(...sites)
  closers.push(served.close)
  return served
}

const canvas = (session: GuiSession) => session.chrome.getByRole('main')
const question = (session: GuiSession, name: string) =>
  canvas(session).getByText(`Is ${name} your own app?`)
const button = (session: GuiSession, name: string) =>
  canvas(session).getByRole('button', { name, exact: true })

/** Answers the question on screen. A click counts only once it's been there for a moment. */
async function answer(session: GuiSession, label: string) {
  const asked = async () => (await session.state()).nameQuestion?.id
  const id = await waitFor(asked, 'a question')
  const over = async () => {
    if ((await asked()) !== id) return true
    await button(session, label).click({ timeout: 1_000 })
    return (await asked()) !== id
  }
  await waitFor(over, 'the answer to count')
}

const answersFile = (session: GuiSession) => join(session.fixture.userData, 'own-names.json')
const answers = (session: GuiSession) =>
  existsSync(answersFile(session)) ? JSON.parse(readFileSync(answersFile(session), 'utf8')) : {}

/** The project's package.json with `dev` as its only script, or none. */
function devScript(session: GuiSession, dev?: string) {
  const file = join(session.fixture.root, 'package.json')
  const pkg = JSON.parse(readFileSync(file, 'utf8'))
  writeFileSync(file, JSON.stringify({ ...pkg, scripts: dev ? { dev } : {} }, null, 2))
}

async function openProject(session: GuiSession) {
  await session.chrome.evaluate((root) => window.gui.openRecent(root), session.fixture.root)
  await waitFor(async () => (await session.state()).project, 'the project to open')
}

async function type(session: GuiSession, address: string) {
  await session.chrome.getByLabel('App address').fill(address)
  await session.chrome.getByLabel('App address').press('Enter')
}

/**
 * The page on screen, once it's at `url`: the app, or a website. Right after an answer or an
 * address typed, the state still tells of the page before, which may have been at `url` as well.
 */
const shown = (session: GuiSession, url: string, as: 'app' | 'website') =>
  waitFor(async () => {
    const { preview } = await session.state()
    const there = preview.visible && preview.url === url && !preview.loading
    return there && preview.selectable === (as === 'app') ? preview : null
  }, `the ${as} at ${url}`)

/** The preview's page goes to `url` by itself, as with a link in it. */
const follow = (session: GuiSession, url: string) =>
  inPage(session, `void setTimeout(() => location.assign(${JSON.stringify(url)}))`)

async function settingsPage(
  session: GuiSession,
  section: 'projects' | 'connect' = 'projects',
): Promise<Page> {
  await session.chrome.evaluate((at) => window.gui.openSettings(at), section)
  const find = () =>
    session.app
      .context()
      .pages()
      .find((page) => page.url().endsWith('/settings.html'))
  return waitFor(find, 'the Settings window', { timeout: 30_000 })
}

async function freePort() {
  const probe = createServer().listen(0, '127.0.0.1')
  await new Promise((resolve) => probe.once('listening', resolve))
  const { port } = probe.address() as AddressInfo
  await new Promise((resolve) => probe.close(resolve))
  return port
}

/** Lets agents outside Gui use it, in Settings; what calls one of their tools, at `port`. */
async function outsideAgent(session: GuiSession, port: number) {
  const settings = await settingsPage(session, 'connect')
  await settings.getByRole('switch', { name: 'Let other agents use Gui' }).click()
  const url = `http://127.0.0.1:${port}/mcp`
  const up = () =>
    fetch(url, { method: 'POST' }).then(
      ({ status }) => status === 401,
      () => false,
    )
  await waitFor(up, 'Gui listening for other agents')
  await settings.close()
  const token = readFileSync(join(session.fixture.userData, 'outside-agents-token'), 'utf8')
  return async (name: string, args: Record<string, string>) => {
    const reply = await fetch(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token.trim()}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    })
    const { result } = (await reply.json()) as { result: { isError?: boolean; content: unknown } }
    expect(result.isError ?? false, JSON.stringify(result.content)).toBe(false)
  }
}

/** The project's own Vite, run in a terminal as DDEV or `composer dev` would; the port it's at. */
async function runVite(root: string) {
  const port = await freePort()
  const vite = join('node_modules', 'vite', 'bin', 'vite.js')
  const child = spawn(process.execPath, [vite, '--port', String(port), '--strictPort'], {
    cwd: root,
    stdio: 'ignore',
  })
  closers.push(() => child.kill('SIGKILL'))
  const up = () =>
    fetch(`http://localhost:${port}/`).then(
      () => true,
      () => false,
    )
  await waitFor(up, 'Vite')
  return port
}

test('an app at a name of its own is asked about once, and then it’s the app', async ({
  launch,
}) => {
  const [fixture] = FIXTURES
  const proxy = await serve({ 'myapp.test': { html: '' }, 'second.test': { html: '' } })
  const session = await launch({ fixture: 'vite', open: 'recent', args: siteArgs(proxy) })
  const { root } = session.fixture
  proxy.sites['myapp.test'] = { port: await runVite(root) }
  // Nothing in it for Gui to start, so it shows the folder's index.html until it's told where.
  devScript(session)
  await openProject(session)
  await session.waitForPreview()

  const url = proxy.url('myapp.test')
  await session.chrome.evaluate(
    (address) => window.gui.setStartCommand({ mode: 'attach', url: address }),
    url,
  )
  await expect(question(session, 'myapp.test')).toBeVisible()
  await expect(canvas(session).getByText(url).first()).toBeVisible()
  // The start command's address, so a hot-reload port auto-detect picked can be set by hand.
  await expect(canvas(session).getByRole('button', { name: 'Change' })).toBeVisible()
  await session.shot('ask')

  // Only the card answers, and only what it asked: not the chat, whose page shows what an agent
  // wrote, and not an answer to another question.
  const asked = (await session.state()).nameQuestion
  expect(asked).toMatchObject({ name: 'myapp.test', url })
  // Long enough on screen for an answer to count.
  await sleep(1_000)
  const id = asked?.id ?? ''
  await session.chat.evaluate((it) => window.gui.answerName(it, 'myapp.test', true), id)
  await session.chrome.evaluate(() => window.gui.answerName('another', 'myapp.test', true))
  await session.chrome.evaluate((it) => window.gui.answerName(it, 'second.test', true), id)
  await sleep(1_000)
  expect((await session.state()).nameQuestion?.id).toBe(asked?.id)
  // Nothing was asked of the address, let alone shown.
  expect(proxy.asked).toEqual([])
  expect(answers(session)).toEqual({})

  await answer(session, YES)
  await session.waitForPreview()
  expect(await shown(session, url, 'app')).toMatchObject({ error: null })
  expect(answers(session)).toEqual({ [root]: { 'myapp.test': 'own' } })
  await session.shot('app')
  // The app like any other: a pick finds the line that wrote it, by maps read through the same
  // checks and certificate as the page.
  const picked = await pickIn(session, fixture.selector)
  expect(picked.source).toMatchObject({
    file: fixture.file,
    line: lineOf(root, fixture.file, fixture.marker),
    approximate: false,
  })

  // After a save moved it, the line is still exact: the app's script is read once more, through
  // the same checks, to see that the page runs the file as saved.
  const app = join(root, fixture.file)
  writeFileSync(
    app,
    `// more\n// lines\n${readFileSync(app, 'utf8').replace(fixture.heading, 'Moved down')}`,
  )
  await expect
    .poll(() => inPage(session, `document.querySelector('h1')?.textContent`))
    .toBe('Moved down')
  const moved = await pickIn(session, 'h1')
  expect(moved.source).toMatchObject({
    file: fixture.file,
    line: lineOf(root, fixture.file, 'Moved down'),
    approximate: false,
  })

  // What the check of every answer goes by, which Electron doesn't document (name-guard.ts).
  const from = await session.app.evaluate(async ({ session: sessions }, address) => {
    const probe = sessions.fromPartition('app-names-probe')
    const seen = new Promise((resolve) =>
      probe.webRequest.onHeadersReceived((details, callback) => {
        resolve((details as { ip?: string }).ip)
        callback({})
      }),
    )
    await probe.fetch(address)
    return seen
  }, url)
  expect(from).toBe('127.0.0.1')

  // Known from now on.
  await session.chrome.evaluate(() => window.gui.restartDevServer())
  await session.waitForPreview()
  expect((await session.state()).nameQuestion).toBeNull()

  // Taken back in Settings: the page goes, and it's asked again.
  const settings = await settingsPage(session)
  await settings.getByRole('button', { name: /^Revoke myapp\.test/ }).click()
  await expect(question(session, 'myapp.test')).toBeVisible()
  expect(answers(session)).toEqual({})
  expect((await session.state()).preview).toMatchObject({ visible: false, selectable: false })
})

/** This computer's own private address, which its own servers can be asked at without a network */
const ownAddress = Object.values(networkInterfaces())
  .flatMap((at) => at ?? [])
  .find(
    ({ address, family, internal }) =>
      family === 'IPv4' && !internal && /^(10|192\.168|172\.(1[6-9]|2\d|3[01]))\./.test(address),
  )?.address

/**
 * Has Gui take this computer's own address for a virtual machine's, or not any more. Gui never does
 * that by itself, so two things it hears from the system are changed: which networks there are (the
 * one of a machine's tool, where this computer has another address) and which address it goes to the
 * machine from. No machine is needed then: what the browser looks up, the certificate it gets and
 * the address each answer comes from are all real.
 */
const machines = (session: GuiSession, machine: string | null) =>
  session.app.evaluate((_, at) => {
    const os = process.getBuiltinModule('node:os')
    const { Socket } = process.getBuiltinModule('node:dgram')
    const kept = globalThis as { guiSocketAddress?: typeof Socket.prototype.address }
    kept.guiSocketAddress ??= Socket.prototype.address
    const real = kept.guiSocketAddress
    const name =
      { darwin: 'bridge100', win32: 'vEthernet (WSL)' }[process.platform as string] ?? 'virbr0'
    const tools = at?.replace(/\d+$/, (last) => (last === '1' ? '2' : '1')) ?? ''
    const network = { address: tools, cidr: `${tools}/24`, mac: '', family: 'IPv4' }
    os.networkInterfaces = () => (at ? { [name]: [network] } : {}) as never
    Socket.prototype.address = function () {
      const found = real.call(this)
      return at && found.address === at ? { ...found, address: tools } : found
    }
    process.getBuiltinModule('node:module').syncBuiltinESMExports()
  }, machine)

test('an app in a virtual machine is asked about, by name or number, and opens only while it’s there', async ({
  launch,
}) => {
  test.skip(!ownAddress, 'This computer has no private address')
  const address = ownAddress ?? ''
  const here = await serve({ 'myapp.test': { html: '<h1>App</h1>' } })
  // Its certificate is its own, which nobody trusts, and for the names alone.
  const machine = await serve(
    { 'vm.test': { html: '<h1>In a machine</h1>' }, [address]: { html: '<h1>By number</h1>' } },
    address,
  )
  const session = await launch({
    fixture: 'vite',
    open: 'recent',
    args: siteArgs(here, [machine]),
  })
  const { root } = session.fixture
  await openProject(session)
  await session.waitForPreview()

  // Any other computer's address is a website's, as ever, and its certificate isn't taken. Chromium
  // keeps that refusal, so the yes further on finds it there (local-certificate.ts).
  await machines(session, null)
  const url = machine.url('vm.test')
  await type(session, url)
  const failed = async () => (await session.state()).preview.error
  expect((await waitFor(failed, 'the website to fail')).detail).toContain('CERT')
  expect((await session.state()).nameQuestion).toBeNull()
  expect(machine.asked).toEqual([])
  await sleep(1_500)

  await machines(session, address)
  for (const [name, heading] of [
    ['vm.test', 'In a machine'],
    [address, 'By number'],
  ] as const) {
    await type(session, machine.url(name))
    await expect(question(session, name)).toBeVisible()
    await expect(canvas(session).getByText('leads to a virtual machine or container')).toBeVisible()
    await session.shot(name === address ? 'ask-number' : 'ask-machine')
    await answer(session, YES)
    expect(await shown(session, machine.url(name), 'app')).toMatchObject({ error: null })
    expect(await inPage(session, `document.querySelector('h1').textContent`)).toBe(heading)
  }
  expect(answers(session)).toEqual({ [root]: { 'vm.test': 'own-vm', [address]: 'own-vm' } })
  await session.shot('app-machine')

  // The machine is off, or the user is elsewhere: whoever has the address now isn't even asked.
  await machines(session, null)
  await sleep(1_500)
  machine.asked.length = 0
  await type(session, url)
  const off = await waitFor(failed, 'the address to be refused')
  expect(off.message).toMatch(
    /^vm\.test:\d+ doesn’t lead to what it did when you said it’s your app/,
  )
  expect(off.detail).toContain('ERR_BLOCKED_BY_CLIENT')
  expect(machine.asked).toEqual([])
  await session.shot('machine-off')
})

test('an address typed in Gui is asked about too, and a no opens it as a website', async ({
  launch,
}) => {
  const proxy = await serve({
    'second.test': { html: '<h1>Second</h1>' },
    'third.test': { html: '<h1>Third</h1>' },
  })
  const session = await launch({ fixture: 'vite', args: siteArgs(proxy) })
  await session.waitForPreview()

  const url = proxy.url('second.test')
  await type(session, url)
  await expect(question(session, 'second.test')).toBeVisible()
  // The app's page makes way: nothing of a page's is beside the question.
  const views = await session.app.evaluate(({ BrowserWindow, WebContentsView }) =>
    BrowserWindow.getAllWindows()
      .flatMap((win) => win.contentView.children)
      .flatMap((view) => (view.getVisible() ? [view, ...view.children] : []))
      .filter((view) => view instanceof WebContentsView)
      .map((view) => (view as Electron.WebContentsView).webContents.getURL())
      .filter((address) => address.startsWith('http')),
  )
  expect(views).toEqual([])
  await expect(session.chrome.getByRole('button', { name: 'Design mode' })).toBeDisabled()
  // Nor how the app starts, which has nothing to do with it.
  await expect(canvas(session).getByRole('button')).toHaveCount(2)
  await session.shot('ask-typed')

  await answer(session, 'No, open it as a website')
  await shown(session, url, 'website')
  expect(answers(session)).toEqual({ [session.fixture.root]: { 'second.test': 'website' } })
  const loads = proxy.asked.length
  await type(session, url)
  await waitFor(() => proxy.asked.length > loads, 'the page once more')
  await shown(session, url, 'website')
  expect((await session.state()).nameQuestion).toBeNull()

  // Where a page goes by itself is never asked about.
  const page = await session.previewPage()
  const third = proxy.url('third.test')
  await page.evaluate((to) => void setTimeout(() => location.assign(to)), third)
  await shown(session, third, 'website')
  expect((await session.state()).nameQuestion).toBeNull()
})

test('a question is answered by a click meant for it, and only for the name it shows', async ({
  launch,
}) => {
  const proxy = await serve({ 'mine.test': { html: 'Mine' }, 'next.test': { html: 'Next' } })
  const session = await launch({ fixture: 'vite', args: siteArgs(proxy) })
  await session.waitForPreview()
  // Everything that's asked, and a click on yes in the very moment each question comes up.
  await session.chrome.evaluate((yes) => {
    const seen: string[] = []
    Object.assign(window, { seen })
    new MutationObserver(() => {
      const asks = /Is \S+ your own app\?/.exec(document.querySelector('main')?.textContent ?? '')
      if (!asks || seen.at(-1) === asks[0]) return
      seen.push(asks[0])
      const buttons = [...document.querySelectorAll<HTMLElement>('main button')]
      buttons.find(({ textContent }) => textContent === yes)?.click()
    }).observe(document.body, { subtree: true, childList: true, characterData: true })
  }, YES)

  await type(session, proxy.url('mine.test'))
  await expect(question(session, 'mine.test')).toBeVisible()
  // `gui --url …` from a terminal, or from an agent that has one: its question waits.
  await session.app.evaluate(
    ({ app }, { root, url }) =>
      void app.emit('second-instance', {}, ['Gui', '--gui-url', url, root], root),
    { root: session.fixture.root, url: proxy.url('next.test') },
  )
  await waitFor(
    async () => (await session.state()).project?.custom?.url === proxy.url('next.test'),
    'the other address to be set',
  )
  await answer(session, YES)
  await expect(question(session, 'next.test')).toBeVisible()
  await answer(session, 'No, open it as a website')

  const { root } = session.fixture
  expect(answers(session)).toEqual({ [root]: { 'mine.test': 'own', 'next.test': 'website' } })
  const seen = await session.chrome.evaluate(() => (window as { seen?: string[] }).seen)
  expect(seen).toEqual(['Is mine.test your own app?', 'Is next.test your own app?'])
})

// Gui's main process times a click when it hears of it, which can be long after it was made.
test('a click right after a question comes up is no answer, however busy Gui is then', async ({
  launch,
}) => {
  const proxy = await serve({ 'mine.test': { html: 'Mine' } })
  const session = await launch({ fixture: 'vite', args: siteArgs(proxy) })
  await session.waitForPreview()
  // Once the card is on screen, main is held up for longer than a click has to wait.
  await session.app.evaluate(({ ipcMain }) => {
    const busy = () => {
      const until = Date.now() + 700
      while (Date.now() < until);
    }
    ipcMain.once('setup:name-card-shown', () => setTimeout(busy))
    Object.assign(globalThis, { busy })
  })
  // A click on yes a tenth of a second after the question comes up, and again when its window
  // comes forward with it.
  await session.chrome.evaluate((yes) => {
    const early: number[] = []
    Object.assign(window, { early })
    let last = -1
    window.gui.onState(({ nameQuestion }) => {
      if (!nameQuestion || nameQuestion.seen === last) return
      last = nameQuestion.seen
      const click = () => {
        const buttons = [...document.querySelectorAll<HTMLElement>('main button')]
        buttons.find(({ textContent }) => textContent === yes)?.click()
        early.push(nameQuestion.seen)
      }
      setTimeout(click, 100)
    })
  }, YES)
  const early = () => session.chrome.evaluate(() => (window as { early?: number[] }).early)

  await type(session, proxy.url('mine.test'))
  await expect.poll(early).toEqual([0])
  await sleep(1_500)
  expect((await session.state()).nameQuestion).toMatchObject({ name: 'mine.test', seen: 0 })
  const { root } = session.fixture
  await session.app.evaluate(({ app }, path) => {
    app.emit('second-instance', {}, ['Gui', path], path)
    setTimeout((globalThis as unknown as { busy: () => void }).busy, 50)
  }, root)
  await expect.poll(early).toEqual([0, 1])
  await sleep(1_500)
  expect((await session.state()).nameQuestion).toMatchObject({ name: 'mine.test', seen: 1 })

  await answer(session, 'No, open it as a website')
  await shown(session, proxy.url('mine.test'), 'website')
  expect(answers(session)).toEqual({ [root]: { 'mine.test': 'website' } })
})

test('taken back in Settings, the page goes, though the project was moved while open', async ({
  launch,
}) => {
  const proxy = await serve({ 'myapp.test': { html: '<h1>App</h1>' } })
  const session = await launch({ fixture: 'vite', args: siteArgs(proxy) })
  const { devServer } = await session.waitForPreview()
  const { root } = session.fixture
  const moved = `${root}-moved`
  renameSync(root, moved)
  symlinkSync(moved, root, 'junction')
  closers.push(() => {
    rmSync(root)
    renameSync(moved, root)
  })
  const url = proxy.url('myapp.test')
  await type(session, url)
  await answer(session, YES)
  await shown(session, url, 'app')
  expect(answers(session)).toEqual({ [moved]: { 'myapp.test': 'own' } })

  const settings = await settingsPage(session)
  await settings.getByRole('button', { name: /^Revoke myapp\.test/ }).click()
  // Back to the address the project's own command serves.
  await shown(session, devServer.url ?? '', 'app')
  expect(answers(session)).toEqual({})
})

test('nothing a name served before the yes runs in the app', async ({ launch }) => {
  let version = 'before'
  const app = createServer((req, res) => {
    const script = req.url === '/app.js'
    res.writeHead(200, {
      'content-type': script ? 'text/javascript' : 'text/html',
      // The browser needn't ask again for a year.
      ...(script && { 'cache-control': 'public, max-age=31536000, immutable' }),
    })
    res.end(
      script
        ? `document.title = '${version}'`
        : '<!doctype html><h1>App</h1><script src="/app.js"></script>',
    )
  }).listen(0, 'localhost')
  closers.push(() => app.close())
  await new Promise((resolve) => app.once('listening', resolve))
  const proxy = await serve({ 'myapp.test': { port: (app.address() as AddressInfo).port } })
  const session = await launch({ fixture: 'vite', args: siteArgs(proxy) })
  await session.waitForPreview()

  // A page went there by itself, which nobody is asked about.
  const url = proxy.url('myapp.test')
  await follow(session, url)
  await shown(session, url, 'website')
  const title = () => inPage(session, 'document.title')
  await expect.poll(title).toBe('before')
  await inPage(
    session,
    `localStorage.setItem('signed-in', 'yes')
    caches.open('scripts').then((scripts) => scripts.put('/app.js', new Response('stored')))`,
  )

  version = 'after'
  const before = proxy.connected()
  proxy.over.length = 0
  await type(session, url)
  await answer(session, YES)
  expect(await shown(session, url, 'app')).toMatchObject({ error: null })
  await expect.poll(title).toBe('after')
  const kept = `caches.keys().then((scripts) => ({ scripts, data: { ...localStorage } }))`
  expect(await inPage(session, kept)).toEqual({ scripts: [], data: { 'signed-in': 'yes' } })
  // None of it on a connection from before the yes, which may be to where the name led then.
  expect(proxy.over).not.toEqual([])
  expect(Math.min(...proxy.over)).toBeGreaterThan(before)

  // From now on each page's scripts come from the app itself, whatever the browser kept of them.
  version = 'later'
  const { devServer } = await session.state()
  await type(session, devServer.url ?? '')
  await shown(session, devServer.url ?? '', 'app')
  await type(session, url)
  await shown(session, url, 'app')
  await expect.poll(title).toBe('later')
})

test('a window the app opened at a name closes when that name becomes the app, or no longer is', async ({
  launch,
}) => {
  const proxy = await serve({ 'myapp.test': { html: '<h1>App</h1>' } })
  const session = await launch({ fixture: 'vite', args: siteArgs(proxy) })
  await session.waitForPreview()
  const { devServer } = await session.state()
  const url = proxy.url('myapp.test')
  /** The user clicks in the app, and it opens a window at the name. */
  const popUp = async () => {
    await inPage(
      session,
      `void addEventListener('click', () => open(${JSON.stringify(url)}, 'pop-up', 'width=500,height=500'), { once: true })`,
    )
    await session.app.evaluate(({ webContents }, app) => {
      const page = webContents.getAllWebContents().find((it) => it.getURL() === app)
      for (const type of ['mouseDown', 'mouseUp'] as const)
        page?.sendInputEvent({ type, x: 5, y: 5, button: 'left', clickCount: 1 })
    }, devServer.url)
    await expect.poll(windows).toEqual([url])
  }
  const windows = () =>
    session.app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()
        .map((win) => win.webContents.getURL())
        .filter((at) => at.startsWith('https:')),
    )

  await popUp()
  await type(session, url)
  await answer(session, YES)
  await shown(session, url, 'app')
  expect(await windows()).toEqual([])

  await type(session, devServer.url ?? '')
  await shown(session, devServer.url ?? '', 'app')
  await popUp()
  const settings = await settingsPage(session)
  await settings.getByRole('button', { name: /^Revoke myapp\.test/ }).click()
  await expect.poll(windows).toEqual([])
})

// Chromium starts a process in the place of the one a yes ends, and may give it the app's page if
// that's of the same site. On a slow computer it's still on its way out then, and takes the page
// along without a word. Here it's held until the page was asked for, then ended.
test('the app opens though what’s left of the page before is slow to go', async ({ launch }) => {
  test.skip(process.platform === 'win32', 'Windows can’t hold a process')
  const proxy = await serve({ 'myapp.test': { html: '<h1>App</h1>' } })
  const session = await launch({ fixture: 'vite', args: siteArgs(proxy) })
  await session.waitForPreview()
  const url = proxy.url('myapp.test')
  await follow(session, url)
  await shown(session, url, 'website')

  await type(session, url)
  await waitFor(async () => (await session.state()).nameQuestion, 'the question')
  await session.app.evaluate(({ app, webContents }, at) => {
    const wc = webContents.getAllWebContents().find((it) => it.getURL() === at)
    const pages = () => app.getAppMetrics().filter(({ type }) => type === 'Tab')
    const before = pages().map(({ pid }) => pid)
    const started: number[] = []
    const send = (signal: string, pids: number[]) => {
      for (const pid of pids) {
        try {
          process.kill(pid, signal)
        } catch {
          // Gone already.
        }
      }
    }
    wc?.once('render-process-gone', () => {
      // Two start now, and either may be seen first. The later one is the blank page's: it goes on.
      const look = setInterval(() => {
        const seen = [...before, ...started]
        const more = pages().flatMap(({ pid }) => (seen.includes(pid) ? [] : [pid]))
        send('SIGSTOP', more)
        started.push(...more)
        if (started.length < 2) return
        clearInterval(look)
        started.sort((a, b) => a - b)
        send('SIGCONT', started.splice(1))
      }, 1)
    })
    const end = () => send('SIGKILL', started.splice(0))
    wc?.on('did-start-navigation', ({ url }) => {
      if (url === at) setTimeout(end, 10)
    })
    app.once('will-quit', end)
  }, url)
  await answer(session, YES)
  expect(await shown(session, url, 'app')).toMatchObject({ error: null })
  expect(await inPage(session, 'document.body.innerText')).toBe('App')
})

// Asked by Chromium, a page on Linux crashes itself ("Crashing because hung"), and is there until the
// system has saved a dump of it. That took longer than Gui waits, and the yes was lost. Here what
// Chromium asks does nothing at all.
test('a yes counts though the page before won’t end when Chromium asks', async ({ launch }) => {
  const proxy = await serve({ 'myapp.test': { html: '<h1>App</h1>' } })
  const session = await launch({ fixture: 'vite', args: siteArgs(proxy) })
  await session.waitForPreview()
  const url = proxy.url('myapp.test')
  await follow(session, url)
  await shown(session, url, 'website')
  await type(session, url)
  await waitFor(async () => (await session.state()).nameQuestion, 'the question')
  await session.app.evaluate(({ webContents }, at) => {
    const wc = webContents.getAllWebContents().find((it) => it.getURL() === at)
    if (!wc) throw new Error('No page to end')
    wc.forcefullyCrashRenderer = () => undefined
  }, url)
  await answer(session, YES)
  expect(await shown(session, url, 'app')).toMatchObject({ error: null })
  expect(answers(session)).toEqual({ [session.fixture.root]: { 'myapp.test': 'own' } })
})

test('a page that brings an address of its own along doesn’t open', async ({ launch }) => {
  const proxy = await serve({ 'myapp.test': { html: '<h1>App</h1>' } })
  const url = proxy.url('myapp.test')
  // Chromium goes to the address in it when the rest isn't in order, as here.
  const address = Buffer.from(url)
  const length = Buffer.alloc(2)
  length.writeUInt16BE(address.length)
  const body = Buffer.concat([Buffer.from('sxg1-b3\0'), length, address, Buffer.alloc(16)])
  const web = createServer((_req, res) => {
    res.writeHead(200, {
      'content-type': 'Application/Signed-Exchange;v=b3',
      'x-content-type-options': 'nosniff',
    })
    res.end(body)
  }).listen(0, 'localhost')
  closers.push(() => web.close())
  await new Promise((resolve) => web.once('listening', resolve))

  const session = await launch({ fixture: 'vite', open: 'recent', args: siteArgs(proxy) })
  const { root } = session.fixture
  writeFileSync(answersFile(session), JSON.stringify({ [root]: { 'myapp.test': 'own' } }))
  await openProject(session)
  await session.waitForPreview()

  const from = `http://localhost:${(web.address() as AddressInfo).port}/`
  await follow(session, from)
  const error = await waitFor(async () => (await session.state()).preview.error, 'it to fail')
  expect(error.detail).toContain('ERR_BLOCKED_BY_CLIENT')
  expect(proxy.asked).toEqual([])
})

// Where a server component was written only the app's own server can say. At a name of its own
// it's asked through the same checks as the page's requests.
test('what a Next.js server component drew names its source at a name of its own too', async ({
  launch,
}) => {
  test.setTimeout(5 * 60_000)
  const proxy = await serve({ 'myapp.test': { html: '' } })
  const session = await launch({ fixture: 'next', open: 'recent', args: siteArgs(proxy) })
  const { root } = session.fixture
  // Next.js wants to know the name, for any browser.
  writeFileSync(
    join(root, 'next.config.mjs'),
    "export default { allowedDevOrigins: ['myapp.test'] }",
  )
  await openProject(session)
  await session.waitForPreview()
  const { devServer } = await session.state()
  proxy.sites['myapp.test'] = { port: Number(new URL(devServer.url ?? '').port) }

  const url = proxy.url('myapp.test')
  await type(session, url)
  await answer(session, YES)
  expect(await shown(session, url, 'app')).toMatchObject({ error: null })
  proxy.asked.length = 0
  const { source } = await pickIn(session, 'h1')
  expect(source).toMatchObject({
    file: 'app/page.tsx',
    line: lineOf(root, 'app/page.tsx', '<h1>'),
    approximate: false,
    atTag: true,
  })
  expect(proxy.asked.filter((at) => at.includes('/__nextjs_source-map'))).toHaveLength(1)
})

test('the address a start command prints for the app is asked about, as Laravel’s Vite does', async ({
  launch,
}) => {
  const proxy = await serve({ 'myapp.test': { html: '<h1>Laravel</h1>' } })
  const session = await launch({
    fixture: 'vite',
    open: 'recent',
    args: siteArgs(proxy),
    env: { GUI_E2E_DEVICE: '1' },
  })
  const { root } = session.fixture
  devScript(session, 'node server.mjs')
  writeFileSync(
    join(root, 'server.mjs'),
    `import { createServer } from 'node:http'
const nothing = (_req, res) => res.writeHead(404, { 'content-type': 'text/html' }).end('Laravel Vite')
const server = createServer(nothing).listen(0, 'localhost', () => {
  console.log('  \\u279c  Local:   http://localhost:' + server.address().port + '/')
  console.log('  \\u279c  APP_URL: ${proxy.url('myapp.test', '')}')
})
`,
  )
  await openProject(session)
  await expect(question(session, 'myapp.test')).toBeVisible({ timeout: 60_000 })
  await expect(button(session, 'No, don’t use it')).toBeVisible()
  await session.shot('ask-printed')
  await answer(session, YES)
  await session.waitForPreview()
  const url = proxy.url('myapp.test')
  await shown(session, url, 'app')

  // A phone finds the address itself, so Gui looks where it leads each time before opening it.
  const preview = (target: 'iphone' | 'web') =>
    session.chrome.evaluate((to) => window.gui.setPreviewTarget(to), target)
  const phone = async () => ({
    opened: await session.app.evaluate(
      () => (globalThis as { guiFakeDevice?: { opened: string[] } }).guiFakeDevice?.opened,
    ),
    device: (await session.state()).preview.device,
  })
  await preview('iphone')
  await expect.poll(phone).toMatchObject({ opened: [url], device: { status: 'running' } })
  await preview('web')
  await session.app.evaluate(({ session: sessions }) => {
    const moved = async () => ({ endpoints: [{ address: '203.0.113.9', family: 'ipv4' as const }] })
    sessions.fromPartition('persist:gui-preview').resolveHost = moved
  })
  // Longer than a look-up is good for.
  await sleep(1_500)
  await preview('iphone')
  await expect.poll(phone).toMatchObject({
    opened: [],
    device: { status: 'failed', message: expect.stringContaining('leads somewhere else') },
  })
})

test('a front end that comes up while Gui asks changes neither the question nor the page after it', async ({
  launch,
}) => {
  const proxy = await serve({ 'myapp.test': { html: '<h1>App</h1>' } })
  const session = await launch({ fixture: 'vite', open: 'recent', args: siteArgs(proxy) })
  const { root } = session.fixture
  devScript(session, 'node server.mjs')
  // An API first, which makes way for a page of the project's own once that's up.
  writeFileSync(
    join(root, 'server.mjs'),
    `import { existsSync } from 'node:fs'
import { createServer } from 'node:http'
const listen = (says, type, body) => {
  const server = createServer((_req, res) => res.writeHead(200, { 'content-type': type }).end(body))
  server.listen(0, '127.0.0.1', () => console.log(says + 'http://localhost:' + server.address().port + '/'))
}
listen('API on ', 'application/json', '[]')
const waiting = setInterval(() => {
  if (!existsSync('up')) return
  clearInterval(waiting)
  listen('  Local:   ', 'text/html', '<!doctype html><h1>Front end</h1>')
}, 50)
`,
  )
  await openProject(session)
  const { devServer: api } = await session.waitForPreview()
  await waitFor(async () => !(await session.state()).preview.loading, 'the API’s answer')

  const url = proxy.url('myapp.test')
  await type(session, url)
  const asked = await waitFor(async () => (await session.state()).nameQuestion, 'the question')
  writeFileSync(join(root, 'up'), '')
  const logs = () => session.chrome.evaluate(() => window.gui.getLogs())
  await waitFor(async () => (await logs()).data.includes('Local:'), 'the front end')
  // Gui looks at what came up about once a second.
  await sleep(3_000)
  const { nameQuestion, devServer } = await session.state()
  expect(nameQuestion?.id).toBe(asked.id)
  expect(devServer.url).toBe(api.url)

  await answer(session, YES)
  expect(await shown(session, url, 'app')).toMatchObject({ error: null })
  await sleep(2_000)
  expect((await session.state()).preview).toMatchObject({ visible: true, url })
})

// Gui watches a project with nothing to start for an app to turn up in it, and for one that runs.
test('an app that turns up while Gui asks leaves the question as it is, and a yes opens the address', async ({
  launch,
}) => {
  const proxy = await serve({
    'first.test': { html: '<h1>First</h1>' },
    'myapp.test': { html: '<h1>App</h1>' },
  })
  const port = await freePort()
  const session = await launch({
    fixture: 'vite',
    open: 'recent',
    args: siteArgs(proxy),
    env: { GUI_E2E_OUTSIDE_MCP_PORT: String(port) },
  })
  const { root } = session.fixture
  for (const name of ['package.json', 'index.html']) rmSync(join(root, name))
  const server = `import { createServer } from 'node:http'
const page = (_req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end('<h1>Own</h1>')
const server = createServer(page).listen(0, 'localhost', () => {
  console.log('  Local:   http://localhost:' + server.address().port + '/')
})
`
  writeFileSync(join(root, 'server.mjs'), server)
  // Windows doesn't say where a program works, so there it isn't offered.
  const offered = process.platform !== 'win32'
  if (offered) {
    const child = spawn(process.execPath, ['server.mjs'], {
      cwd: root,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    closers.push(() => child.kill('SIGKILL'))
    await new Promise((resolve) => child.stdout.once('data', resolve))
  }
  const call = await outsideAgent(session, port)
  await openProject(session)
  if (offered) await expect(canvas(session).getByText('Your app is already running')).toBeVisible()

  const asks = async (name: string) => {
    await call('gui_open_url', { url: proxy.url(name), root })
    await expect(question(session, name)).toBeVisible()
    return (await session.state()).nameQuestion?.id
  }
  const still = async (name: string, id: string | undefined) => {
    expect((await session.state()).nameQuestion?.id).toBe(id)
    await expect(question(session, name)).toBeVisible()
    await expect(button(session, YES)).toBeVisible()
    await expect(canvas(session).getByRole('button', { name: /^No,/ })).toBeVisible()
  }

  // Made in a terminal, and not installed yet: that one is only offered.
  const first = await asks('first.test')
  const app = join(root, 'my-app')
  mkdirSync(app)
  writeFileSync(join(app, 'server.mjs'), server)
  writeFileSync(
    join(app, 'package.json'),
    '{ "name": "my-app", "scripts": { "dev": "node server.mjs" }, "devDependencies": { "vite": "7" } }',
  )
  await waitFor(async () => (await session.state()).setup?.apps, 'the app in a folder')
  await still('first.test', first)
  await session.shot('ask-over-offers')
  await answer(session, YES)
  await shown(session, proxy.url('first.test'), 'app')

  // Installed, it starts by itself.
  const second = await asks('myapp.test')
  mkdirSync(join(app, 'node_modules', 'vite'), { recursive: true })
  const vite = '{ "name": "vite", "version": "7.0.0" }'
  writeFileSync(join(app, 'node_modules', 'vite', 'package.json'), vite)
  await waitFor(async () => {
    const { project, devServer } = await session.state()
    return project?.appDir === 'my-app' && devServer.status === 'running'
  }, 'the app in a folder to start')
  await still('myapp.test', second)
  await answer(session, YES)
  const url = proxy.url('myapp.test')
  await shown(session, url, 'app')
  expect((await session.state()).devServer).toMatchObject({
    status: 'running',
    attached: true,
    url,
  })
})

test('a Next.js app that lives at a path of its own opens there at its name too', async ({
  launch,
}) => {
  const proxy = await serve({ 'myapp.test': { html: '' } })
  const session = await launch({ fixture: 'vite', open: 'recent', args: siteArgs(proxy) })
  const { root } = session.fixture
  const app = createServer((req, res) => {
    const there = req.url === '/docs'
    res.writeHead(there ? 200 : 404, { 'content-type': 'text/html' })
    res.end(`<!doctype html><h1>${there ? 'Docs' : 'Nothing here'}</h1>`)
  }).listen(0, 'localhost')
  closers.push(() => app.close())
  await new Promise((resolve) => app.once('listening', resolve))
  proxy.sites['myapp.test'] = { port: (app.address() as AddressInfo).port }
  // As DDEV does, whose containers serve it: nothing listens on this computer but its proxy.
  writeFileSync(join(root, 'next.config.mjs'), "export default { basePath: '/docs' }\n")
  const says = `Your project can be reached at ${proxy.url('myapp.test', '')}`
  writeFileSync(
    join(root, 'server.mjs'),
    `console.log(${JSON.stringify(says)})\nsetInterval(() => {}, 1000)\n`,
  )
  devScript(session, 'node server.mjs')
  await openProject(session)
  await expect(question(session, 'myapp.test')).toBeVisible({ timeout: 60_000 })
  await answer(session, YES)
  await shown(session, proxy.url('myapp.test', '/docs'), 'app')
  expect(await inPage(session, `document.querySelector('h1')?.textContent`)).toBe('Docs')
})

test('a name that leads elsewhere, now or later, is never the app; nor is a certificate waved through', async ({
  launch,
}) => {
  const proxy = await serve({ 'myapp.test': { html: '<h1>App</h1>' } })
  const other = await serve({ 'untrusted.test': { html: '<h1>Untrusted</h1>' } })
  const session = await launch({
    fixture: 'vite',
    open: 'recent',
    args: siteArgs(proxy, [other], ['outside.test', 'moved.test']),
  })
  const { root } = session.fixture
  // Said to be the app back when it led here.
  writeFileSync(answersFile(session), JSON.stringify({ [root]: { 'moved.test': 'own' } }))
  await openProject(session)
  await session.waitForPreview()

  const opens = async (url: string) => {
    await type(session, url)
    return waitFor(async () => (await session.state()).preview.error, 'the page to fail')
  }
  // Not one request reaches it.
  const moved = await opens('https://moved.test/')
  expect(moved.message).toContain('moved.test doesn’t lead to')
  expect(moved.detail).toContain('ERR_BLOCKED_BY_CLIENT')
  await session.shot('moved')

  await type(session, other.url('untrusted.test'))
  await answer(session, YES)
  const untrusted = await waitFor(async () => {
    const { error } = (await session.state()).preview
    return error?.detail.includes('CERT') ? error : null
  }, 'the certificate to be refused')
  expect(untrusted.message).toContain('doesn’t trust the certificate of untrusted.test')
  expect(other.asked).toEqual([])
  await session.shot('untrusted')

  // In the form for an app that already runs, before anything is saved.
  await session.chrome.evaluate(() => window.gui.stopDevServer())
  await button(session, 'Change').click()
  await canvas(session).getByRole('tab', { name: 'Already running' }).click()
  await canvas(session).locator('#attach-url').fill('https://outside.test')
  await button(session, 'Connect').click()
  await expect(canvas(session).getByText('outside.test leads somewhere else.')).toBeVisible()
  expect((await session.state()).project?.custom).toBeNull()
  await session.shot('refused')
})
