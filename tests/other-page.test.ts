import { afterAll, describe, expect, mock, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { StaticServer } from '../src/main/static-server'
import type { WindowState } from '../src/shared/types'
import { ELECTRON_EXPORTS } from './electron-stand-in'
import { CAN_SYMLINK_FILES } from './symlinks'

mock.module('electron', () => ELECTRON_EXPORTS)
const { AppWatch } = await import('../src/main/app-watch')
const { detectProject, otherPage } = await import('../src/main/project')
const { ProjectTab } = await import('../src/main/tab')

const roots: string[] = []
const open: { close(): unknown }[] = []
afterAll(async () => {
  for (const each of open) await each.close()
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

function add(root: string, ...files: string[]) {
  for (const file of files) {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), `<h1>${file}</h1>`)
  }
}

function folder(...files: string[]) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gui-page-'))
  roots.push(root)
  add(root, ...files)
  return root
}

/** The page Gui shows, and the folder it serves. */
async function shows(root: string, shown?: string) {
  const { project, apps, choosing } = await detectProject(root, null, 'npm', shown)
  expect(project.devCommand).toBeNull()
  expect([apps.length, choosing]).toEqual([0, false])
  if (!project.staticPage) return project.staticSite ? 'index.html' : null
  expect(project.staticSite).toBe(true)
  return [project.staticPage, project.appDir ?? '.']
}

describe('a page that is not the root index.html', () => {
  test('shows when it is the only one, with what a page has beside it', async () => {
    expect(await shows(folder('landing.html'))).toEqual(['landing.html', '.'])
    expect(await shows(folder('Über uns.HTM', '.DS_Store', '.git/HEAD'))).toEqual([
      'Über uns.HTM',
      '.',
    ])
    const more = ['style.css', 'app.js', 'img/a.png', 'assets/x.css', 'README.md', 'data.json']
    expect(await shows(folder('landing.html', ...more))).toEqual(['landing.html', '.'])
    expect(await shows(folder('public/index.html', 'README.md', 'firebase.json'))).toEqual([
      'public/index.html',
      'public',
    ])
  })

  test('gives way to the root’s own index.html', async () => {
    expect(await shows(folder('index.html', 'landing.html'))).toBe('index.html')
    expect(await shows(folder('index.html', 'public/index.html'))).toBe('index.html')
  })

  test('is not guessed among several, but the one on screen stays', async () => {
    const root = folder('landing.html', 'about.html')
    expect(await shows(root)).toBeNull()
    expect(await shows(root, 'landing.html')).toEqual(['landing.html', '.'])
    expect(await shows(root, 'gone.html')).toBeNull()
    expect(await shows(folder('landing.html', 'public/index.html'), 'landing.html')).toBeNull()
  })

  // Each may be what starts the real app, which Gui offers or the user knows.
  const OTHERS = [
    ...['manage.py', 'app.py', 'requirements.txt', 'pyproject.toml', 'Pipfile', 'config.ru'],
    ...['Gemfile', '_config.yml', 'artisan', 'composer.json', 'index.php', 'go.mod', 'main.go'],
    ...['Cargo.toml', 'pom.xml', 'build.gradle', 'App.csproj', 'Package.swift', 'hugo.toml'],
    ...['Makefile', 'Dockerfile', 'compose.yaml', 'deno.json', 'server.js', 'vite.config.js'],
    ...['package.json', 'package-lock.json', 'bun.lock', 'main.ts', 'App.tsx', 'App.vue'],
    ...['templates/base.html', 'views/x.ejs', 'src/main.js', 'backend/main.py', 'docs/a.html'],
    ...['node_modules/x/a.js', 'dist/a.js', 'coverage/index.html', 'emails/a.html', 'notes.docx'],
    // A saved page, a theme with its documentation, an email's source, a notebook's export, a key
    ...['Article_files/a.css', 'template/index.html', 'welcome.mjml', 'data.csv', 'id_rsa'],
  ]
  test.each(OTHERS)('is not taken for the app beside %s', async (file) => {
    for (const page of ['landing.html', 'public/index.html']) {
      const { project } = await detectProject(folder(page, file))
      expect(project.staticPage).toBeUndefined()
      expect(project.staticSite).toBeUndefined()
    }
  })

  test('is not found further in, nor beside what may be its server', async () => {
    for (const page of ['docs/index.html', 'coverage/index.html', 'emails/welcome.html']) {
      expect(await shows(folder(page))).toBeNull()
    }
    for (const page of ['public/landing.html', '.landing.html', '.well-known/a.html']) {
      expect(await shows(folder(page))).toBeNull()
    }
    expect(await shows(folder('public/index.html', 'app.js'))).toBeNull()
  })

  test('is not looked for in the home folder, on the Desktop or in Downloads', async () => {
    for (const name of ['Desktop', 'Documents', 'Downloads', 'downloads']) {
      for (const page of ['landing.html', 'public/index.html']) {
        const root = folder(`${name}/${page}`)
        expect(await shows(join(root, name))).toBeNull()
      }
    }
    const home = folder('landing.html', 'site/landing.html')
    expect(await otherPage(home, undefined, home)).toBeNull()
    expect(await otherPage(home, undefined, join(home, 'site'))).toBeNull()
    expect(await otherPage(join(home, 'site'), undefined, home)).toBe('landing.html')
  })

  test('is not looked for among very many files', async () => {
    const files = Array.from({ length: 250 }, (_, i) => `${i}.png`)
    expect(await shows(folder('landing.html', ...files))).toBeNull()
  })

  test.skipIf(!CAN_SYMLINK_FILES)('is not a link that leads out, or to a hidden file', async () => {
    const outside = folder('secret.html', 'index.html')
    const link = folder()
    symlinkSync(join(outside, 'secret.html'), join(link, 'landing.html'))
    expect(await shows(link)).toBeNull()
    const hidden = folder('.secret.html')
    symlinkSync(join(hidden, '.secret.html'), join(hidden, 'landing.html'))
    expect(await shows(hidden)).toBeNull()
    const inPublic = folder('public/a.css')
    symlinkSync(join(outside, 'index.html'), join(inPublic, 'public/index.html'))
    expect(await shows(inPublic)).toBeNull()
    const whole = folder()
    symlinkSync(outside, join(whole, 'public'))
    expect(await shows(whole)).toBeNull()
  })
})

test('the server has the page at its address until there is an index.html', async () => {
  const root = folder('my page.html', '.env', 'img/my page.html')
  const server = await StaticServer.start(root, { page: 'my page.html' })
  open.push(server)
  const get = async (path: string) => {
    const answer = await fetch(server.url + path)
    return [answer.status, await answer.text()]
  }
  expect(await get('')).toEqual([200, '<h1>my page.html</h1>'])
  expect((await get('img/'))[0]).toBe(404)
  expect((await get('.env'))[0]).toBe(404)
  add(root, 'index.html')
  expect(await get('')).toEqual([200, '<h1>index.html</h1>'])
})

test('a page or public/index.html that is written is noticed, other files are not', async () => {
  const root = folder()
  const looks: string[] = []
  open.push(new AppWatch(root, (change) => looks.push(change)))
  const heard = async (atLeast: number) => {
    for (let i = 0; i < 400 && looks.length < atLeast; i++) await sleep(20)
    await sleep(1000)
    return looks
  }
  await sleep(1000)
  looks.length = 0
  add(root, 'style.css')
  await sleep(1500)
  expect(looks).toEqual([])
  add(root, 'landing.html')
  expect(await heard(1)).toEqual(['own'])
  mkdirSync(join(root, 'public'))
  await sleep(1500)
  add(root, 'public/index.html')
  expect(await heard(2)).toEqual(['own', 'folder'])
}, 30_000)

/** A trusted project's tab that shows what's in `root`; `look` is the end of a turn. */
async function tabOn(root: string) {
  const did: string[] = []
  const server = { setCwd() {}, clearExit() {}, stopAndWait: async () => void did.push('stopped') }
  const { project } = await detectProject(root)
  const tab = Object.assign(Object.create(ProjectTab.prototype), {
    state: { project, setup: null, preview: {} } as unknown as WindowState,
    apps: [],
    resources: { chat: { turnRunning: false }, devServer: server },
    appWatcher: { close: () => did.push('watched no more'), waitForPackages() {} },
    patch: (patch: object) => Object.assign(tab.state, patch),
    clearPage: () => did.push('cleared'),
    showSavedTarget() {},
    withOffer: async (project: object) => ({ ...project, offer: tab.offer }),
    setUpAndStart: async () => void did.push('started'),
  })
  return {
    tab,
    async restart() {
      did.length = 0
      await tab.restartFromTop()
      return did
    },
    async look(change: string | null = null) {
      did.length = 0
      await tab.checkForApp(change)
      const { staticPage, staticSite, devCommand, appDir, offer } = tab.state.project
      return [staticPage ?? (staticSite ? 'index.html' : devCommand), appDir, offer, ...did]
    },
  }
}

test('a page shows, and Gui goes on watching for the app', async () => {
  const root = folder()
  const { tab, look } = await tabOn(root)
  add(root, 'landing.html')
  expect(await look()).toEqual(['landing.html', null, undefined, 'started'])
  // Saved again, or a second page beside it: it stays, untouched.
  expect(await look('own')).toEqual(['landing.html', null, undefined])
  add(root, 'about.html')
  expect(await look()).toEqual(['landing.html', null, undefined])
  await tab.restartFromTop()
  expect(tab.state.project.staticPage).toBe('landing.html')
  add(root, 'notes.docx')
  expect(await look()).toEqual(['landing.html', null, undefined])
  add(root, 'index.html')
  expect(await look()).toEqual(['index.html', null, undefined, 'watched no more'])
})

// The page stayed over the card that says why nothing starts: a stale one, its server stopped, or
// the server's "Not found".
test('a page that is no longer it leaves the screen to the card that says why', async () => {
  const broken = folder('landing.html')
  const { tab, look } = await tabOn(broken)
  writeFileSync(join(broken, 'package.json'), '{ "scripts": ')
  expect(await look()).toEqual([null, null, undefined, 'stopped', 'cleared'])
  expect(tab.state.project.unreadablePackageJson).toBe(true)

  const gone = folder('landing.html')
  const deleted = await tabOn(gone)
  rmSync(join(gone, 'landing.html'))
  expect(await deleted.look()).toEqual([null, null, undefined, 'stopped', 'cleared'])

  // Restart, by the user or because package.json changed.
  const production = folder('landing.html')
  const restarted = await tabOn(production)
  writeFileSync(join(production, 'package.json'), '{ "scripts": { "start": "next start" } }')
  expect(await restarted.restart()).toEqual(['stopped', 'cleared', 'started'])
  expect(restarted.tab.state.project.productionScript).toBe('start')
  // Nothing is cleared for the page itself, nor for an app: it takes the page's place.
  expect(await (await tabOn(folder('landing.html'))).restart()).toEqual(['stopped', 'started'])
  const app = folder('landing.html')
  const started = await tabOn(app)
  writeFileSync(join(app, 'package.json'), '{ "scripts": { "dev": "vite" } }')
  expect(await started.restart()).toEqual(['stopped', 'watched no more', 'started'])
})

test('public/index.html shows at once from a terminal too: nothing is installed for it', async () => {
  const root = folder()
  const { look } = await tabOn(root)
  add(root, 'public/index.html')
  expect(await look('folder')).toEqual(['public/index.html', 'public', undefined, 'started'])
  add(root, 'index.html')
  const steps = ['stopped', 'cleared', 'watched no more', 'started']
  expect(await look()).toEqual(['index.html', null, undefined, ...steps])
})

test('an app, or one Gui can offer to start, takes the page’s place', async () => {
  const root = folder('landing.html')
  const { look } = await tabOn(root)
  add(root, 'web/index.html')
  writeFileSync(join(root, 'web/package.json'), '{ "scripts": { "dev": "vite" } }')
  const steps = ['stopped', 'cleared', 'watched no more', 'started']
  expect(await look()).toEqual(['npm run dev', 'web', undefined, ...steps])

  const flask = folder('landing.html')
  const other = await tabOn(flask)
  add(flask, 'app.py')
  other.tab.offer = 'python3 app.py'
  expect(await other.look()).toEqual([null, null, 'python3 app.py', 'stopped', 'cleared'])
})
