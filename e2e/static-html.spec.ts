import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test as base, expect } from '@playwright/test'
import { sleep, waitFor } from './helpers/env'
import { FIXTURES, type FixtureCopy, git } from './helpers/fixtures'
import { devServerPids, killAll, pidsInDirectory } from './helpers/processes'
import { type GuiSession, launchGui } from './helpers/session'
import { ask, installToolAgent } from './helpers/tool-agent'

interface StaticFixture {
  openStatic: (
    files: Record<string, string>,
    options?: { trusted?: boolean },
  ) => Promise<{ session: GuiSession; root: string }>
  keepTemp: boolean
}

function makeStaticCopy(files: Record<string, string>): FixtureCopy {
  const base = mkdtempSync(join(realpathSync(tmpdir()), 'gui-e2e-static-'))
  const root = join(base, 'plain-html')
  const userData = join(base, 'user-data')
  mkdirSync(root, { recursive: true })
  mkdirSync(userData, { recursive: true })
  for (const [rel, body] of Object.entries(files)) {
    const file = join(root, rel)
    mkdirSync(join(file, '..'), { recursive: true })
    writeFileSync(file, body)
  }
  git(root, 'init', '--quiet')
  git(root, 'add', '-A')
  git(root, 'commit', '--quiet', '-m', 'static fixture')
  return { spec: FIXTURES[0], base, root, userData }
}

const test = base.extend<StaticFixture>({
  keepTemp: [process.env.GUI_E2E_KEEP === '1', { option: true }],

  openStatic: async ({ keepTemp }, use, testInfo) => {
    const copies: FixtureCopy[] = []
    const sessions: GuiSession[] = []

    await use(async (files, options = {}) => {
      const copy = makeStaticCopy(files)
      copies.push(copy)
      const session = await launchGui(copy, { fixture: copy.spec.name, ...options }, testInfo)
      sessions.push(session)
      return { session, root: copy.root }
    })

    const failed = testInfo.status !== testInfo.expectedStatus
    for (const session of sessions) {
      if (failed) await session.captureDiagnostics()
      await session.close()
    }
    const problems: string[] = []
    for (const copy of copies) {
      const gone = async () => devServerPids(copy.root).length === 0
      await waitFor(gone, 'dev server shutdown', { timeout: 15_000 }).catch(() => undefined)
      const left = devServerPids(copy.root)
      if (left.length > 0) problems.push(`Dev server still listening after quit (pids ${left})`)
      killAll(pidsInDirectory(copy.root))
      if (keepTemp) console.log(`[e2e] kept ${copy.base}`)
      else spawn('rm', ['-rf', copy.base], { detached: true, stdio: 'ignore' }).unref()
    }
    if (problems.length > 0) throw new Error(problems.join('\n'))
  },
})

test('plain HTML folder serves statically, reloads on CSS edit, and switches to a new package.json dev script', async ({
  openStatic,
}) => {
  const { session, root } = await openStatic({
    'index.html': `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>Plain Static</title>
    <link rel="stylesheet" href="./styles.css" />
  </head>
  <body>
    <h1>Hello plain HTML</h1>
  </body>
</html>
`,
    'styles.css': 'h1 { color: rgb(200, 0, 0); }\n',
  })

  const state = await session.waitForPreview()
  expect(state.project?.staticSite).toBe(true)
  expect(state.project?.devCommand).toBeNull()
  expect(state.devServer.status).toBe('running')
  expect(state.devServer.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/)

  const preview = await session.previewPage()
  await expect(preview.locator('h1')).toHaveText('Hello plain HTML', { timeout: 30_000 })
  await expect(preview.locator('h1')).toHaveCSS('color', 'rgb(200, 0, 0)', { timeout: 15_000 })

  // Edit CSS on disk: the static server watches the folder and reloads the preview.
  writeFileSync(join(root, 'styles.css'), 'h1 { color: rgb(0, 128, 0); }\n')
  await expect(preview.locator('h1')).toHaveCSS('color', 'rgb(0, 128, 0)', { timeout: 15_000 })

  // Add a package.json with a dev script: Gui switches over from the static server to it.
  writeFileSync(
    join(root, 'server.js'),
    `const server = Bun.serve({
  port: 0,
  fetch: () =>
    new Response('<!doctype html><title>Dev Server</title><h1>From dev script</h1>', {
      headers: { 'content-type': 'text/html' },
    }),
})
console.log('Local: ' + server.url)
`,
  )
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify(
      {
        name: 'upgraded-static',
        private: true,
        packageManager: 'bun@1.2.0',
        scripts: { dev: 'bun server.js' },
      },
      null,
      2,
    ),
  )

  await waitFor(
    async () => {
      const next = await session.state()
      return next.project?.devCommand === 'bun run dev' &&
        !next.project?.staticSite &&
        next.devServer.status === 'running' &&
        next.preview.visible
        ? next
        : null
    },
    'Gui to move from the static server to the new package.json dev script',
    { timeout: 60_000 },
  )

  const upgraded = await session.previewPage()
  await expect(upgraded.locator('h1')).toHaveText('From dev script', { timeout: 30_000 })
})

test('a page with another name shows once it is written, and stays the page over a restart', async ({
  openStatic,
}) => {
  const { session, root } = await openStatic({ 'README.md': '# Harbor Coffee\n' })
  const canvas = session.chrome.getByRole('main')
  await expect(canvas.getByText('Start building your app', { exact: true })).toBeVisible()

  writeFileSync(join(root, 'landing.html'), '<!doctype html><h1>Harbor Coffee</h1>\n')
  const state = await session.waitForPreview()
  expect(state.project).toMatchObject({ staticSite: true, staticPage: 'landing.html' })
  const page = await session.previewPage()
  await expect(page.locator('h1')).toHaveText('Harbor Coffee')

  // A second page beside it isn't guessed at. Deleted, both leave the card that was there before.
  writeFileSync(join(root, 'about.html'), '<!doctype html><h1>About</h1>\n')
  await installToolAgent(session)
  await ask(session, [{ name: 'dev_server_restart' }])
  await session.waitForPreview()
  await expect((await session.previewPage()).locator('h1')).toHaveText('Harbor Coffee')
  rmSync(join(root, 'about.html'))
  rmSync(join(root, 'landing.html'))
  await expect(canvas.getByText('Start building your app', { exact: true })).toBeVisible()

  // One in public/ shows as well, and text typed over in it goes into that file.
  const file = join(root, 'public/index.html')
  mkdirSync(join(root, 'public'))
  writeFileSync(file, '<!doctype html><h1>Harbor Coffee</h1>\n')
  await session.waitForPreview()
  const inPublic = await session.previewPage()
  await expect(inPublic.locator('h1')).toHaveText('Harbor Coffee')
  await session.editText('h1')
  await inPublic.keyboard.type('Harbor Tea')
  await inPublic.keyboard.press('Enter')
  const written = async () => readFileSync(file, 'utf8') === '<!doctype html><h1>Harbor Tea</h1>\n'
  await waitFor(written, 'the file in public/ to be rewritten')
})

test('a page with another name gives way to the app once there is one', async ({ openStatic }) => {
  const { session, root } = await openStatic({
    'landing.html': '<!doctype html><h1>Harbor Coffee</h1>\n',
  })
  await session.waitForPreview()
  await expect((await session.previewPage()).locator('h1')).toHaveText('Harbor Coffee')

  // Broken at first: the card says so, not the page.
  writeFileSync(join(root, 'package.json'), '{ "scripts": ')
  const unreadable = session.chrome.getByText('Gui couldn’t read package.json', { exact: true })
  await expect(unreadable).toBeVisible()
  writeFileSync(
    join(root, 'server.js'),
    `const server = Bun.serve({
  port: 0,
  fetch: () =>
    new Response('<!doctype html><h1>From dev script</h1>', {
      headers: { 'content-type': 'text/html' },
    }),
})
console.log('Local: ' + server.url)
`,
  )
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ packageManager: 'bun@1.2.0', scripts: { dev: 'bun server.js' } }),
  )
  const started = async () => {
    const { project, devServer, preview } = await session.state()
    return (
      project?.devCommand === 'bun run dev' && devServer.status === 'running' && preview.visible
    )
  }
  await waitFor(started, 'the app in the page’s place', { timeout: 60_000 })
  await expect((await session.previewPage()).locator('h1')).toHaveText('From dev script')
  expect((await session.state()).project?.staticSite).toBeUndefined()
})

test('text of a plain HTML page is written to its file at once, the one that was clicked, with Undo', async ({
  openStatic,
}) => {
  // Windows line ends, words that are there twice, and a script that makes and changes texts.
  const html = `<!doctype html>
<html>
  <head><meta charset="utf-8" /><title>Shop</title></head>
  <body style="height: 4000px">
    <h1>Our shop &amp; café</h1>
    <p class="first">Open all day</p>
    <p class="second">Open all day</p>
    <p class="script"></p>
    <p class="changed">Before</p>
    <p class="after">Closed on Monday</p>
    <script>
      document.querySelector('.script').textContent = ['Made', 'here'].join(' ')
      document.querySelector('.changed').firstChild.data = ['Closed', 'on', 'Monday'].join(' ')
      document.querySelector('.after').remove()
    </script>
  </body>
</html>
`.replaceAll('\n', '\r\n')
  const { session, root } = await openStatic({
    'index.html': '<h1>Home</h1>',
    'shop/index.html': html,
  })
  const file = join(root, 'shop/index.html')
  await session.declineConsentDialogs()
  await session.waitForPreview()
  const preview = await session.previewPage()
  await preview.evaluate(() => location.assign('/shop/'))
  const second = preview.locator('.second')
  await expect(second).toHaveText('Open all day')

  // Put back with Esc, it's still the file's own.
  await session.editText('.second')
  await preview.keyboard.type('Thrown away')
  await preview.keyboard.press('Escape')
  await preview.evaluate(() => window.scrollTo(0, 120))
  await session.editText('.second')
  await preview.keyboard.type('Open at night – é')
  const scrolled = await preview.evaluate(() => window.scrollY)
  expect(scrolled).toBeGreaterThan(50)
  await preview.keyboard.press('Enter')
  const edited = html.replace('second">Open all day', 'second">Open at night – é')
  await waitFor(async () => readFileSync(file, 'utf8') === edited, 'the file to be rewritten')
  const written = async () => (await session.chatSnapshot()).turns[0] ?? null
  const turn = await waitFor(written, 'the edit to show in the chat')
  expect(turn.editedFile).toBe('shop/index.html')
  // The page is loaded again, from the file, where it was scrolled to.
  await expect(preview.locator('.first')).toHaveText('Open all day')
  await expect(second).toHaveText('Open at night – é')
  // Asked in the middle of a reload, the page has no answer yet.
  const scrollY = () => preview.evaluate(() => window.scrollY).catch(() => null)
  await expect.poll(scrollY).toBe(scrolled)

  await session.expandChat()
  const line = session.chat.locator(`[data-direct-edit="${turn.id}"]`)
  await line.getByRole('button', { name: 'Undo' }).click()
  await waitFor(async () => readFileSync(file, 'utf8') === html, 'the edit to be undone')
  await expect(second).toHaveText('Open all day')

  // What a script made, or gave the words of another text, is the agent's: the file stays.
  for (const which of ['.script', '.changed']) {
    await session.editText(which)
    await preview.keyboard.type('Not in the file')
    await preview.keyboard.press('Enter')
    await sleep(1500)
    expect(readFileSync(file, 'utf8')).toBe(html)
  }
})

test('a folder with no package.json and its index.html only in docs/ says why nothing starts', async ({
  openStatic,
}) => {
  const { session } = await openStatic({ 'docs/index.html': '<!doctype html><h1>Docs</h1>\n' })
  const opened = async () => (await session.state()).project ?? null
  const project = await waitFor(opened, 'the project to open')
  expect(project.devCommand).toBeNull()
  expect(project.staticSite).toBeUndefined()

  await installToolAgent(session)
  const [restarted] = await ask(session, [{ name: 'dev_server_restart' }])
  const text = restarted.content.map((item) => item.text ?? '').join('\n')
  expect(text).toContain(
    'Gui found nothing to start the app (no package.json, and no page at the project root to serve); if a command starts it, call set_start_command',
  )
})

// Django's by its files, and a server with nothing to install: Python's own.
const DJANGO_LIKE = `# django
import http.server, socketserver, sys
class Page(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.send_header('content-type', 'text/html')
        self.end_headers()
        self.wfile.write(b'<!doctype html><h1>' + ' '.join(sys.argv).encode() + b'</h1>')
server = socketserver.TCPServer(('127.0.0.1', 0), Page)
print('Starting development server at http://127.0.0.1:%d/' % server.server_address[1], flush=True)
server.serve_forever()
`

test('an app that isn’t JavaScript shows its command once the folder is trusted, and one press starts it', async ({
  openStatic,
}) => {
  const { session, root } = await openStatic({ 'manage.py': DJANGO_LIKE }, { trusted: false })
  const canvas = session.chrome.getByRole('main')
  const start = canvas.getByRole('button', { name: 'Start dev server' })
  const agree = canvas.getByRole('button', { name: 'Continue', exact: true })
  await expect(agree).toBeVisible()
  await expect(start).toHaveCount(0)
  expect((await session.state()).project?.offer).toBeUndefined()

  await agree.click()
  await expect(start).toBeVisible()
  const command = (await session.state()).project?.offer ?? ''
  expect(command).toMatch(/^(?:python3?|py) manage\.py runserver$/)
  await expect(canvas.getByText(command)).toBeVisible()
  await session.shot('offer')
  // Shown, not run.
  expect((await session.state()).devServer.status).toBe('idle')
  expect(devServerPids(root)).toEqual([])

  await start.click()
  await session.waitForPreview()
  const page = await session.previewPage()
  await expect(page.locator('h1')).toHaveText('manage.py runserver')
  expect((await session.state()).project?.custom).toMatchObject({ command })
})

test('the card about an unreadable package.json goes once the file is mended, app or no app', async ({
  openStatic,
}) => {
  const { session, root } = await openStatic({ 'package.json': '{ "scripts": { "start": ' })
  const card = session.chrome.getByText('Gui couldn’t read package.json', { exact: true })
  await expect(card).toBeVisible({ timeout: 30_000 })
  await session.shot('unreadable-package-json')

  // Mended, but with nothing Gui can run: the card says that instead.
  writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { start: 'next start' } }))
  const production = session.chrome.getByText('Your app has no dev script', { exact: true })
  await expect(production).toBeVisible({ timeout: 15_000 })
  await expect(card).toBeHidden()
})

test('a package.json with a syntax error is not served as plain HTML, and the app starts once it is fixed', async ({
  openStatic,
}) => {
  const { session, root } = await openStatic({
    'index.html': '<!doctype html><h1>Unbuilt page</h1>\n',
    'package.json': '{ "scripts": { "dev": "bun server.js" }, }\n',
    'server.js': `const server = Bun.serve({
  port: 0,
  fetch: () =>
    new Response('<!doctype html><h1>From dev script</h1>', {
      headers: { 'content-type': 'text/html' },
    }),
})
console.log('Local: ' + server.url)
`,
  })
  const opened = async () => (await session.state()).project ?? null
  const project = await waitFor(opened, 'the project to open')
  expect(project.devCommand).toBeNull()
  expect(project.staticSite).toBeUndefined()

  await installToolAgent(session)
  const [restarted] = await ask(session, [{ name: 'dev_server_restart' }])
  const text = restarted.content.map((item) => item.text ?? '').join('\n')
  expect(text).toContain("Gui couldn't read package.json to find how the app starts.")

  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ packageManager: 'bun@1.2.0', scripts: { dev: 'bun server.js' } }),
  )
  const state = await session.waitForPreview()
  expect(state.project?.devCommand).toBe('bun run dev')
  const preview = await session.previewPage()
  await expect(preview.locator('h1')).toHaveText('From dev script', { timeout: 30_000 })
})
