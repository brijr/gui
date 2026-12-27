import { execFileSync, spawn } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, delimiter, dirname, join } from 'node:path'
import { test as base, expect } from '@playwright/test'
import type { WindowState } from '../src/shared/types'
import { REPO_ROOT, sleep, waitFor } from './helpers/env'
import { FIXTURES, type FixtureCopy, git } from './helpers/fixtures'
import { devServerPids, killAll, pidsInDirectory } from './helpers/processes'
import { type GuiSession, launchGui } from './helpers/session'
import { ask, installToolAgent } from './helpers/tool-agent'

// Opening a project someone just cloned: no node_modules, no env file, and in a monorepo a
// root dev script that would start every package. Gui sets it up and previews one app.
//
// The fixtures (e2e/fixtures/fresh, e2e/fixtures/monorepo) have no registry dependencies:
// `bun install` only links a local `file:` package or the monorepo's own workspaces, so it
// runs offline in milliseconds, and each dev server imports what the install linked, so it
// can't start unless the install really ran.

type SetupFixture = 'fresh' | 'monorepo'

interface Fixtures {
  /**
   * Copies a setup fixture as a fresh clone (own git repo, no node_modules), lets `prepare`
   * add files to it, launches Gui on it (trusted), and cleans up after the test.
   */
  open: (
    name: SetupFixture,
    prepare?: (root: string) => void,
    env?: Record<string, string>,
  ) => Promise<GuiSession>
  /** Keep the temp directories after the test (GUI_E2E_KEEP=1) to inspect a failure. */
  keepTemp: boolean
}

function copyFixture(name: SetupFixture, prepare?: (root: string) => void): FixtureCopy {
  // realpath: the app trusts and compares real paths, and macOS tmp is a symlink.
  const base = mkdtempSync(join(realpathSync(tmpdir()), 'gui-e2e-setup-'))
  const root = join(base, `fixture-${name}`)
  const userData = join(base, 'user-data')
  mkdirSync(userData)
  cpSync(join(REPO_ROOT, 'e2e', 'fixtures', name), root, {
    recursive: true,
    // Left behind if someone ran the fixture by hand; a clone wouldn't have them.
    filter: (path) => !['node_modules', 'bun.lock'].includes(basename(path)),
  })
  prepare?.(root)
  git(root, 'init', '--quiet')
  git(root, 'add', '-A')
  git(root, 'commit', '--quiet', '-m', 'fixture')
  // launchGui takes a page fixture's copy, but only reads `spec` to seed recent projects,
  // which these tests don't do.
  return { spec: FIXTURES[0], base, root, userData }
}

const test = base.extend<Fixtures>({
  keepTemp: [process.env.GUI_E2E_KEEP === '1', { option: true }],

  open: async ({ keepTemp }, use, testInfo) => {
    const copies: FixtureCopy[] = []
    const sessions: GuiSession[] = []

    await use(async (name, prepare, env) => {
      const copy = copyFixture(name, prepare)
      copies.push(copy)
      const session = await launchGui(copy, { fixture: copy.spec.name, env }, testInfo)
      sessions.push(session)
      return session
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

/** Waits through install, dev server start and preview load; fails fast if a step fails. */
async function waitForPreview(session: GuiSession): Promise<WindowState> {
  const settled = async () => {
    const state = await session.state()
    const { status } = state.devServer
    const failed = state.setup?.dependencies === 'failed' || status === 'exited'
    return failed || (status === 'running' && state.preview.visible) ? state : null
  }
  const state = await waitFor(settled, 'install, dev server and preview', { timeout: 120_000 })
  if (state.setup?.dependencies === 'failed') {
    throw new Error(`Installing dependencies failed: ${state.devServer.lastLine}`)
  }
  if (state.devServer.status === 'exited') {
    const { exitCode, lastLine } = state.devServer
    throw new Error(`Dev server exited (code ${exitCode}): ${lastLine}`)
  }
  return state
}

/** Waits for an app that had stopped to show in the preview. */
async function waitForUp(session: GuiSession) {
  await waitFor(async () => {
    const { devServer, preview } = await session.state()
    return devServer.status === 'running' && preview.visible
  }, 'the app to start again')
}

/**
 * Intercepts `open -t` (how the app opens the env file) so creating it doesn't launch an
 * editor; returns what it opened. Patches child_process and syncs it into the app's ESM
 * imports; every other command still runs. An error box Gui would show instead is returned
 * as text too: a native one would stop the app on screen until the test times out.
 */
async function recordOpenedFiles(session: GuiSession) {
  await session.app.evaluate(({ dialog }) => {
    const opened: string[] = []
    Object.assign(globalThis, { guiOpenedFiles: opened })
    dialog.showErrorBox = (title, content) => {
      opened.push(`${title}: ${content}`)
    }
    const childProcess = process.getBuiltinModule('node:child_process')
    const execFile = childProcess.execFile
    const record = (file: string, ...rest: unknown[]) => {
      if (file !== '/usr/bin/open') return Reflect.apply(execFile, childProcess, [file, ...rest])
      // execFile(file, args, options?, callback): the callback comes last.
      const [args] = rest
      const callback = rest.at(-1)
      opened.push(Array.isArray(args) ? String(args.at(-1)) : '')
      if (typeof callback === 'function') callback(null, '', '')
      // No process started: Gui only keeps track of one with a pid.
      return {}
    }
    Object.assign(childProcess, { execFile: record })
    process.getBuiltinModule('node:module').syncBuiltinESMExports()
  })
  return () =>
    session.app.evaluate(() => {
      const store = globalThis as unknown as { guiOpenedFiles?: string[] }
      return store.guiOpenedFiles ?? []
    })
}

test('a fresh clone installs its dependencies, then starts and shows the app', async ({ open }) => {
  const session = await open('fresh')
  const { root } = session.fixture

  const state = await waitForPreview(session)
  expect(state.project?.devCommand).toBe('bun run dev')
  expect(state.project?.appDir).toBeNull()
  // Nothing left to set up once it's running.
  expect(state.setup).toBeNull()
  expect(existsSync(join(root, 'node_modules', 'greeting'))).toBe(true)

  // One terminal: the install's output, then the dev server's.
  const { data: logs } = await session.chrome.evaluate(() => window.gui.getLogs())
  const install = logs.indexOf('$ bun install')
  expect(install).toBeGreaterThanOrEqual(0)
  expect(install).toBeLessThan(logs.indexOf('$ bun run dev'))

  const preview = await session.previewPage()
  await expect(preview.locator('h1')).toHaveText('Gui fresh fixture')
  await session.shot('fresh-preview')
})

test('a package manager installed while Gui is open is found on coming back to Gui', async ({
  open,
}) => {
  const bin = realpathSync(mkdtempSync(join(tmpdir(), 'gui-e2e-bin-')))
  try {
    const session = await open('fresh', undefined, {
      GUI_PATH: [bin, '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(delimiter),
    })
    const comeBack = () =>
      session.app.evaluate(({ app, BrowserWindow }) => {
        app.emit('browser-window-focus', {}, BrowserWindow.getAllWindows()[0])
      })
    const failed = async () => (await session.state()).setup?.dependencies === 'failed'
    await waitFor(failed, 'the install to stop without bun')
    const logs = async () => (await session.chrome.evaluate(() => window.gui.getLogs())).data
    expect(await logs()).toContain('bun isn’t installed')
    // Still not there: nothing is tried, or said again.
    const before = await logs()
    await comeBack()
    await sleep(1000)
    expect(await failed()).toBe(true)
    expect(await logs()).toBe(before)

    const bun = execFileSync('/usr/bin/which', ['bun'], { encoding: 'utf8' }).trim()
    symlinkSync(realpathSync(bun), join(bin, 'bun'))
    await comeBack()
    await waitFor(async () => !(await failed()), 'the install to start by itself')
    await waitForPreview(session)
  } finally {
    rmSync(bin, { recursive: true, force: true })
  }
})

test('a project with nothing to start yet starts once its package.json appears', async ({
  open,
}) => {
  // Like a new project the agent is about to set up: nothing tells Gui how to start it.
  const session = await open('fresh', (root) =>
    renameSync(join(root, 'package.json'), join(root, 'package.later.json')),
  )
  const { root } = session.fixture
  await waitFor(async () => {
    const state = await session.state()
    return state.project && !state.project.devCommand ? state : null
  }, 'the project open with no dev script')

  await session.chrome.getByRole('button', { name: 'Hide chat', exact: true }).click()
  await waitFor(async () => !(await session.state()).chatVisible, 'chat hidden')
  await session.chrome.getByRole('button', { name: 'Open chat', exact: true }).click()
  await waitFor(async () => (await session.state()).chatVisible, 'chat opened from the setup card')

  renameSync(join(root, 'package.later.json'), join(root, 'package.json'))
  const state = await waitForPreview(session)
  expect(state.project?.devCommand).toBe('bun run dev')
  const preview = await session.previewPage()
  await expect(preview.locator('h1')).toHaveText('Gui fresh fixture')
})

/** Moves the fixture's app into `folder`, so its root has nothing to start. */
function moveInto(root: string, folder: string) {
  mkdirSync(join(root, folder))
  for (const name of ['package.json', 'server.js', 'vendor'])
    renameSync(join(root, name), join(root, folder, name))
}

test('a web app in a folder of a project with nothing else to start is installed and shown', async ({
  open,
}) => {
  const session = await open('fresh', (root) => {
    moveInto(root, 'frontend')
    mkdirSync(join(root, 'backend'))
    writeFileSync(join(root, 'backend', 'main.py'), '')
    // A web framework, installed offline like the fixture's other package.
    mkdirSync(join(root, 'frontend', 'vendor', 'vite'))
    writeFileSync(
      join(root, 'frontend', 'vendor', 'vite', 'package.json'),
      '{ "name": "vite", "version": "7.0.0" }',
    )
    const file = join(root, 'frontend', 'package.json')
    const pkg = JSON.parse(readFileSync(file, 'utf8'))
    pkg.devDependencies = { vite: 'file:./vendor/vite' }
    writeFileSync(file, JSON.stringify(pkg))
  })
  const { root } = session.fixture
  const state = await waitForPreview(session)
  expect(state.project).toMatchObject({ root, appDir: 'frontend', devCommand: 'bun run dev' })
  expect(existsSync(join(root, 'frontend', 'node_modules', 'greeting'))).toBe(true)
  expect(existsSync(join(root, 'node_modules'))).toBe(false)
  expect(devServerPids(join(root, 'frontend')).length).toBeGreaterThan(0)
  await expect((await session.previewPage()).locator('h1')).toHaveText('Gui fresh fixture')

  // Restart runs the same one; an app of the root's own takes over.
  const before = devServerPids(join(root, 'frontend'))
  await session.chrome.evaluate(() => window.gui.restartDevServer())
  // The one before runs on for a moment.
  await waitFor(() => {
    const now = devServerPids(join(root, 'frontend'))
    return now.length > 0 && !now.some((pid) => before.includes(pid))
  }, 'another one to run')
  await waitForUp(session)
  expect((await session.state()).project?.appDir).toBe('frontend')
  writeFileSync(
    join(root, 'package.json'),
    '{ "scripts": { "dev": "cd frontend && bun run dev" } }',
  )
  await waitFor(async () => {
    const { project, devServer } = await session.state()
    return project?.appDir === null && devServer.status !== 'exited'
  }, 'the root’s own script to be read')
})

test('an app in docs is offered, and one that then appears at the root starts by itself', async ({
  open,
}) => {
  const session = await open('fresh', (root) => {
    mkdirSync(join(root, 'docs'))
    writeFileSync(
      join(root, 'docs', 'package.json'),
      '{ "name": "manual", "scripts": { "dev": "vite" }, "devDependencies": { "vite": "7" } }',
    )
    renameSync(join(root, 'package.json'), join(root, 'package.later.json'))
  })
  const { root } = session.fixture
  const asking = await waitFor(async () => {
    const state = await session.state()
    return state.setup?.apps ? state : null
  }, 'the app chooser')
  expect(asking.setup?.apps).toEqual([{ dir: 'docs', name: 'manual' }])
  expect(asking.devServer.status).toBe('idle')
  await expect(session.chrome.getByRole('button', { name: /manual/ })).toBeVisible()
  await session.shot('docs-offered')

  renameSync(join(root, 'package.later.json'), join(root, 'package.json'))
  const state = await waitForPreview(session)
  expect(state.project?.appDir).toBeNull()
  expect(state.setup).toBeNull()
  await expect((await session.previewPage()).locator('h1')).toHaveText('Gui fresh fixture')
})

test('an app made in a new folder from a terminal is offered, and starts once it is installed', async ({
  open,
}) => {
  const session = await open('fresh', (root) => {
    mkdirSync(join(root, 'vendor', 'vite'))
    const vite = '{ "name": "vite", "version": "7.0.0" }'
    writeFileSync(join(root, 'vendor', 'vite', 'package.json'), vite)
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
    pkg.devDependencies = { vite: 'file:./vendor/vite' }
    writeFileSync(join(root, 'package.json'), JSON.stringify(pkg))
    // Hidden, as if it weren't here yet.
    mkdirSync(join(root, '.later'))
    moveInto(root, '.later/my-app')
  })
  const { root } = session.fixture
  await waitFor(async () => (await session.state()).project, 'the project to open')
  expect((await session.state()).setup?.apps ?? null).toBeNull()

  cpSync(join(root, '.later', 'my-app'), join(root, 'my-app'), { recursive: true })
  await expect(session.chrome.getByRole('button', { name: /my-app/ })).toBeVisible()
  expect(existsSync(join(root, 'my-app', 'node_modules'))).toBe(false)

  // The terminal installs it.
  const packages = join(root, 'my-app', 'node_modules')
  cpSync(join(root, 'my-app', 'vendor'), packages, { recursive: true })
  const state = await waitForPreview(session)
  expect(state.project?.appDir).toBe('my-app')
  expect(state.setup).toBeNull()
  await expect((await session.previewPage()).locator('h1')).toHaveText('Gui fresh fixture')
})

test('a failed install says so in the address bar and offers its output', async ({ open }) => {
  const session = await open('fresh', (root) => {
    const pkg = join(root, 'package.json')
    writeFileSync(pkg, readFileSync(pkg, 'utf8').replace('./vendor/greeting', './vendor/missing'))
  })
  const failed = await waitFor(
    async () => {
      const state = await session.state()
      return state.setup?.dependencies === 'failed' ? state : null
    },
    'the install to fail',
    { timeout: 60_000 },
  )
  // Not "Stopped": the address bar's status is the install's, and red.
  const toolbar = session.chrome.getByRole('banner')
  await expect(toolbar.getByRole('button', { name: /^Dev server: / })).toHaveAccessibleName(
    'Dev server: Couldn’t install dependencies',
  )
  await expect(toolbar.getByLabel('App address')).toHaveAttribute(
    'placeholder',
    'Couldn’t install dependencies',
  )
  // The output waits behind the card's button rather than opening on its own.
  expect(failed.drawer.open).toBe(false)
  await expect(session.chrome.getByText('Couldn’t install dependencies')).toHaveCount(1)
  await session.shot('install-failed')
  await session.chrome.getByRole('button', { name: 'Show logs' }).click()
  await waitFor(async () => (await session.state()).drawer.open, 'the output to open')
  await expect(
    session.chrome.getByRole('tab', { name: 'Dev server', selected: true }),
  ).toBeVisible()
})

test('a monorepo asks which app to preview, then runs the one picked', async ({ open }) => {
  const session = await open('monorepo', (root) => {
    // Committed fixtures can't hold .env files (the repo ignores .env*).
    writeFileSync(join(root, 'apps', 'web', '.env.example'), 'API_URL=\n')
  })
  const { root, userData } = session.fixture

  const asking = await waitFor(async () => {
    const state = await session.state()
    return state.setup?.apps ? state : null
  }, 'the app chooser')
  // The root's `bun run --filter '*' dev` would start everything; the shared library's
  // watch script isn't an app.
  expect(asking.setup?.apps).toEqual([
    { dir: 'apps/docs', name: 'docs' },
    { dir: 'apps/web', name: 'web' },
  ])
  expect(asking.project?.appDir).toBeNull()
  expect(asking.project?.devCommand).toBeNull()
  // Nothing runs before the choice, not even the install.
  expect(asking.devServer.status).toBe('idle')
  expect(existsSync(join(root, 'node_modules'))).toBe(false)
  await session.shot('monorepo-chooser')

  await session.chrome.getByRole('button', { name: /apps\/web/ }).click()
  const state = await waitForPreview(session)
  expect(state.project?.appDir).toBe('apps/web')
  expect(state.project?.devCommand).toBe('bun run dev')
  expect(state.setup?.apps ?? null).toBeNull()
  // Installed once, at the workspace root.
  expect(existsSync(join(root, 'node_modules'))).toBe(true)
  // The env example is looked up in the app's folder first.
  expect(state.setup?.env).toEqual({
    example: 'apps/web/.env.example',
    target: 'apps/web/.env.local',
    created: false,
  })

  const preview = await session.previewPage()
  await expect(preview.locator('h1')).toHaveText('Gui monorepo: web')
  // The dev server runs inside the app's folder, and the pick is remembered.
  expect(devServerPids(join(root, 'apps', 'web')).length).toBeGreaterThan(0)
  // The file is written a moment after the pick.
  await waitFor(
    () =>
      JSON.parse(readFileSync(join(userData, 'prefs.json'), 'utf8')).apps?.[root] === 'apps/web',
    'the pick in prefs.json',
  )
})

test('an env example is offered and copied to .env.local without blocking the preview', async ({
  open,
}) => {
  const example = 'API_URL=https://example.com\nAPI_KEY=\n'
  const session = await open('fresh', (root) => writeFileSync(join(root, '.env.example'), example))
  const { root } = session.fixture
  const opened = await recordOpenedFiles(session)

  // The dev server starts anyway: many apps run without their env.
  const state = await waitForPreview(session)
  expect(state.setup?.env).toEqual({
    example: '.env.example',
    target: '.env.local',
    created: false,
  })
  const target = join(root, '.env.local')
  expect(existsSync(target)).toBe(false)

  await session.chrome.getByRole('button', { name: 'Create', exact: true }).click()
  await waitFor(async () => (await session.state()).setup?.env?.created, 'the env file')
  expect(readFileSync(target, 'utf8')).toBe(example)
  // It will hold secrets: readable by the user only.
  expect(statSync(target).mode & 0o777).toBe(0o600)
  expect(await opened()).toEqual([target])
  await expect(session.chrome.getByRole('button', { name: 'Open', exact: true })).toBeVisible()
  await session.shot('env-created')
})

/** The fixture's server.js replaced: `body` runs after `heading` is imported from the install. */
function serverScript(root: string, body: string[]) {
  const page =
    "const page = () => new Response('<!doctype html><h1>' + heading + '</h1>', { headers: { 'content-type': 'text/html' } })"
  writeFileSync(
    join(root, 'server.js'),
    ["import heading from 'greeting'", page, ...body, ''].join('\n'),
  )
}

test('a server that only says which port it listens on is found and shown', async ({ open }) => {
  // Express, Go and Python servers print "listening on port 3000", not an address.
  const session = await open('fresh', (root) =>
    serverScript(root, [
      'const server = Bun.serve({ port: 0, fetch: page })',
      "console.log('listening on port ' + server.port)",
    ]),
  )
  const state = await waitForPreview(session)
  expect(state.devServer.url).toMatch(/^http:\/\/localhost:\d+\/$/)
  const preview = await session.previewPage()
  await expect(preview.locator('h1')).toHaveText('Gui fresh fixture')
})

test('a server that asks whether to take another port is told yes', async ({ open }) => {
  // Create React App's words. It waits for a key, and nobody can press one in Gui's log.
  const session = await open('fresh', (root) =>
    serverScript(root, [
      "console.log('Something is already running on port 3000. Probably:\\n  node other.js (pid 1)\\n')",
      "process.stdout.write('? Would you like to run the app on another port instead? › (Y/n)')",
      'process.stdin.setRawMode(true)',
      "const key = await new Promise((resolve) => process.stdin.once('data', resolve))",
      "if (String(key) !== '\\r') process.exit(1)",
      'const server = Bun.serve({ port: 0, fetch: page })',
      "console.log('\\nLocal: http://localhost:' + server.port)",
    ]),
  )
  await waitForPreview(session)
  const preview = await session.previewPage()
  await expect(preview.locator('h1')).toHaveText('Gui fresh fixture')
})

test("an API's address printed first doesn't win over the web page", async ({ open }) => {
  const session = await open('fresh', (root) =>
    serverScript(root, [
      'const api = Bun.serve({ port: 0, fetch: () => Response.json({ ok: true }) })',
      "console.log('API ready at http://localhost:' + api.port + '/')",
      // The web server comes up a moment later, and never prints its address.
      'await Bun.sleep(1000)',
      'const web = Bun.serve({ port: 0, fetch: page })',
      "console.log('web listening on ' + web.port)",
      "await Bun.write(new URL('./ports.json', import.meta.url), JSON.stringify({ api: api.port, web: web.port }))",
    ]),
  )
  const state = await waitForPreview(session)
  const ports = JSON.parse(readFileSync(join(session.fixture.root, 'ports.json'), 'utf8'))
  expect(state.devServer.url).toBe(`http://localhost:${ports.web}/`)
  const preview = await session.previewPage()
  await expect(preview.locator('h1')).toHaveText('Gui fresh fixture')
})

for (const [name, ms] of [
  ['', 0],
  [', though it is slow to say that it has none at `/`', 4000],
] as const) {
  test(`a Next.js app that lives at a path of its own is shown there${name}`, async ({ open }) => {
    const session = await open('fresh', (root) => {
      writeFileSync(join(root, 'next.config.js'), "module.exports = { basePath: '/shop' }\n")
      serverScript(root, [
        "const lost = () => new Response('<h1>404</h1>', { status: 404, headers: { 'content-type': 'text/html' } })",
        `const at = async (request) => new URL(request.url).pathname === '/shop' ? page() : (await Bun.sleep(${ms}), lost())`,
        'const server = Bun.serve({ port: 0, fetch: at })',
        "console.log('- Local:        http://localhost:' + server.port)",
      ])
    })
    const state = await waitForPreview(session)
    expect(state.devServer.url).toMatch(/^http:\/\/localhost:\d+\/shop$/)
    const preview = await session.previewPage()
    await expect(preview.locator('h1')).toHaveText('Gui fresh fixture')
  })
}

test('a dev script changed outside Gui asks again before it runs', async ({ open }) => {
  const session = await open('fresh')
  const { root, userData } = session.fixture
  await waitForPreview(session)
  await session.declineConsentDialogs()

  // As a `git pull` would: Gui restarts the app for the change, but its card asks first.
  const file = join(root, 'package.json')
  const pkg = JSON.parse(readFileSync(file, 'utf8'))
  writeFileSync(file, JSON.stringify({ ...pkg, scripts: { dev: 'bun server.js --changed' } }))
  const consent = await session.consentCard()
  expect(consent.changed).toBe(true)
  expect(consent.details).toContainEqual({ text: 'bun server.js --changed', script: true })
  await expect(session.chrome.getByText('gui-e2e-fresh’s scripts changed')).toBeVisible()
  // Not agreed yet: nothing runs, whatever starts it.
  await waitFor(async () => (await session.state()).devServer.status === 'idle', 'the stop')
  await session.chrome.evaluate(() => window.gui.startDevServer())
  await sleep(1_000)
  expect(devServerPids(root)).toEqual([])
  expect(await session.consentPrompts()).toEqual([])

  // Agreed on the card: it runs, and what was agreed to is kept, so it doesn't ask again.
  await session.agreeOnCard()
  await waitForPreview(session)
  const saved = JSON.parse(readFileSync(join(userData, 'trusted-scripts.json'), 'utf8'))
  expect(saved[root].starts['.']).toContain('bun server.js --changed')
  await session.chrome.evaluate(() => window.gui.restartDevServer())
  await waitFor(
    async () => (await session.state()).devServer.status !== 'running',
    'the restart to begin',
  ).catch(() => undefined)
  await waitForPreview(session)
  expect((await session.state()).setup?.consent ?? null).toBeNull()
})

test('a package.json broken while the app runs leaves it running, and counts again once mended', async ({
  open,
}) => {
  const session = await open('fresh')
  const { root } = session.fixture
  const { url } = (await waitForPreview(session)).devServer
  const file = join(root, 'package.json')
  const good = readFileSync(file, 'utf8')
  const pids = devServerPids(root)
  expect(pids.length).toBeGreaterThan(0)

  // As a merge conflict, or an edit saved halfway, would leave it for a while; then as it was.
  for (const text of [`<<<<<<< HEAD\n${good}=======\n${good}>>>>>>> main\n`, good]) {
    writeFileSync(file, text)
    // Past the second Gui waits for changes to settle.
    await sleep(2_500)
    const { project, devServer, preview } = await session.state()
    expect(devServer).toMatchObject({ status: 'running', url })
    expect(project?.devCommand).toBe('bun run dev')
    expect(preview.visible).toBe(true)
    expect(devServerPids(root)).toEqual(pids)
  }

  // Broken, then mended into something else: Gui restarts the app for it, asking first.
  writeFileSync(file, good.slice(0, -5))
  await sleep(1_500)
  const pkg = JSON.parse(good)
  writeFileSync(file, JSON.stringify({ ...pkg, scripts: { dev: 'bun server.js --changed' } }))
  expect((await session.consentCard()).changed).toBe(true)
})

test('an app that quits while its package.json is broken starts again once the file is mended', async ({
  open,
}) => {
  const session = await open('fresh')
  const { root } = session.fixture
  await waitForPreview(session)
  const file = join(root, 'package.json')
  const good = readFileSync(file, 'utf8')

  writeFileSync(file, good.slice(0, -5))
  await sleep(2_500)
  expect((await session.state()).devServer.status).toBe('running')
  killAll(devServerPids(root))
  await waitFor(async () => (await session.state()).devServer.status !== 'running', 'the exit')
  // Down for the file's sake: the card says what to mend.
  await expect(
    session.chrome.getByText('Gui couldn’t read package.json', { exact: true }),
  ).toBeVisible()
  await session.shot('unreadable-after-running')

  writeFileSync(file, good)
  await waitForUp(session)
})

test('an app stopped by a mistake starts again once the mistake is saved away, by the user or the agent', async ({
  open,
}) => {
  const session = await open('fresh', (root) => {
    const file = join(root, 'server.js')
    writeFileSync(file, `import './words.js'\n${readFileSync(file, 'utf8')}`)
    writeFileSync(join(root, 'words.js'), 'export const word = \n')
  })
  const { root } = session.fixture
  const card = session.chrome.getByText('Your app stopped', { exact: true })
  const stopped = () => expect(card).toBeVisible({ timeout: 30_000 })
  await stopped()
  // What the card says from here on: a try that fails too doesn't take it away.
  await session.chrome.evaluate(() => {
    const seen: string[] = []
    Object.assign(window, { guiSeen: seen })
    new MutationObserver(() => {
      const now = document.querySelector('main')?.innerText.split('\n')[0] ?? ''
      if (now !== seen.at(-1)) seen.push(now)
    }).observe(document.body, { subtree: true, childList: true, characterData: true })
  })
  const seen = () =>
    session.chrome.evaluate(() => (window as unknown as { guiSeen: string[] }).guiSeen)
  const logs = () => session.chrome.evaluate(async () => (await window.gui.getLogs()).data)
  const tries = async () => (await logs()).split('You saved a change').length - 1

  await sleep(1_200)
  writeFileSync(join(root, 'words.js'), 'export const word = ;\n')
  await waitFor(async () => (await tries()) === 1, 'the first try')
  await sleep(2_500)
  expect(await tries()).toBe(1)
  expect((await seen()).filter((text) => text !== 'Your app stopped')).toEqual([])

  writeFileSync(join(root, 'words.js'), 'export const word = 1\n')
  await waitForUp(session)

  // The agent mends it in the middle of its turn: the app starts once the turn is over.
  await installToolAgent(session)
  writeFileSync(join(root, 'words.js'), 'export const word = \n')
  await session.chrome.evaluate(() => window.gui.restartDevServer())
  await stopped()
  const before = await tries()
  const mend = { path: 'words.js', text: 'export const word = 2\n' }
  await ask(session, [{ wait: 1_500 }, { write: mend }, { wait: 1_500 }], async () => {
    await sleep(3_000)
    expect(await tries()).toBe(before)
  })
  await waitForUp(session)
  expect(await tries()).toBe(before + 1)
})

test('a start command of your own restarts for a changed .env though Gui can’t read package.json', async ({
  open,
}) => {
  const session = await open('fresh', (root) => {
    // Bun runs a package.json with a comment in it; Gui doesn't read one.
    const file = join(root, 'package.json')
    writeFileSync(file, `// ours\n${readFileSync(file, 'utf8')}`)
    writeFileSync(
      join(root, 'server.js'),
      [
        "const headers = { 'content-type': 'text/html' }",
        "const fetch = () => new Response('<!doctype html><h1>ours</h1>', { headers })",
        "console.log('Local: ' + Bun.serve({ port: 0, fetch }).url)",
        '',
      ].join('\n'),
    )
  })
  const { root } = session.fixture
  await expect(
    session.chrome.getByText('Gui couldn’t read package.json', { exact: true }),
  ).toBeVisible({ timeout: 30_000 })
  await session.chrome.evaluate(() =>
    window.gui.setStartCommand({ command: 'bun server.js', dir: null, url: null }),
  )
  await waitForPreview(session)
  const pids = devServerPids(root)
  expect(pids.length).toBeGreaterThan(0)

  writeFileSync(join(root, '.env'), 'GREETING=hello\n')
  const restarted = await waitFor(async () => {
    const now = devServerPids(root)
    return now.length > 0 && !now.some((pid) => pids.includes(pid)) ? now : null
  }, 'the app to restart')
  // Once, not again and again while the file stays as it is.
  await sleep(3_500)
  expect(devServerPids(root)).toEqual(restarted)
})

test('scripts around the dev script and in other packages ask too, but not on updating Gui', async ({
  open,
}) => {
  const ran = (name: string) => `node -e "require('fs').writeFileSync('${name}', '')"`
  const change = (file: string, patch: Record<string, unknown>) => {
    const pkg = JSON.parse(readFileSync(file, 'utf8'))
    const scripts = { ...pkg.scripts, ...(patch.scripts as object) }
    writeFileSync(file, JSON.stringify({ ...pkg, ...patch, scripts }))
  }
  const session = await open('monorepo', (root) => {
    rmSync(join(root, 'apps', 'docs'), { recursive: true })
    change(join(root, 'apps', 'web', 'package.json'), { scripts: { predev: ran('before-1') } })
    // What alpha.55 kept: it ran the script before the app's own, and didn't say so.
    const starts = { 'apps/web': 'bun run dev\napps/web\nbun server.js' }
    writeFileSync(
      join(root, '..', 'user-data', 'trusted-scripts.json'),
      JSON.stringify({ [root]: { starts, installs: {} } }),
    )
  })
  const { root } = session.fixture
  const web = join(root, 'apps', 'web')
  await session.declineConsentDialogs()
  await waitForPreview(session)
  expect((await session.state()).setup?.consent ?? null).toBeNull()
  expect(existsSync(join(web, 'before-1'))).toBe(true)

  change(join(web, 'package.json'), { scripts: { predev: ran('before-2') } })
  const start = await session.consentCard()
  expect(start.changed).toBe(true)
  expect(start.details).toContainEqual({ text: `predev: ${ran('before-2')}`, script: true })
  expect(start.details).toContainEqual({ text: 'dev: bun server.js', script: true })
  expect(existsSync(join(web, 'before-2'))).toBe(false)
  await session.agreeOnCard()
  await waitForPreview(session)
  expect(existsSync(join(web, 'before-2'))).toBe(true)

  // An install runs the scripts of a package that's no app: it's asked about before it does.
  const ui = join(root, 'packages', 'ui')
  change(join(ui, 'package.json'), { scripts: { postinstall: ran('installed') } })
  mkdirSync(join(root, 'vendor', 'farewell'), { recursive: true })
  writeFileSync(join(root, 'vendor', 'farewell', 'package.json'), '{"name":"farewell"}')
  change(join(root, 'package.json'), { dependencies: { farewell: 'file:./vendor/farewell' } })
  const install = await session.consentCard()
  expect(install.action).toBe('install')
  expect(install.details).toContainEqual({
    text: `packages/ui: postinstall: ${ran('installed')}`,
    script: true,
  })
  await sleep(1_000)
  expect(existsSync(join(ui, 'installed'))).toBe(false)
  await session.agreeOnCard()
  await waitForPreview(session)
  expect(existsSync(join(ui, 'installed'))).toBe(true)
  expect(await session.consentPrompts()).toEqual([])
})

test('a new dependency in package.json installs before the app restarts', async ({ open }) => {
  const session = await open('fresh', (root) => {
    mkdirSync(join(root, 'vendor', 'farewell'))
    writeFileSync(join(root, 'vendor', 'farewell', 'index.js'), "module.exports = 'bye'\n")
    writeFileSync(
      join(root, 'vendor', 'farewell', 'package.json'),
      JSON.stringify({ name: 'farewell', version: '1.0.0', main: 'index.js' }),
    )
  })
  const { root } = session.fixture
  await waitForPreview(session)
  expect(existsSync(join(root, 'node_modules', 'farewell'))).toBe(false)

  // As the agent adding a package would, without installing it.
  const file = join(root, 'package.json')
  const pkg = JSON.parse(readFileSync(file, 'utf8'))
  pkg.dependencies.farewell = 'file:./vendor/farewell'
  writeFileSync(file, JSON.stringify(pkg, null, 2))

  await waitFor(
    () => existsSync(join(root, 'node_modules', 'farewell')),
    'the new dependency to install',
    { timeout: 60_000 },
  )
  const state = await waitForPreview(session)
  expect(state.setup).toBeNull()
  const { data: logs } = await session.chrome.evaluate(() => window.gui.getLogs())
  expect(logs.split('$ bun install').length - 1).toBe(2)
})

test('packages that aren’t in node_modules are installed, also after a start that failed', async ({
  open,
}) => {
  const session = await open('fresh', (root) => {
    // What a build tool leaves behind is not an install.
    mkdirSync(join(root, 'node_modules', '.cache'), { recursive: true })
  })
  const { root } = session.fixture
  const greeting = join(root, 'node_modules', 'greeting')
  await waitForPreview(session)
  expect(existsSync(greeting)).toBe(true)

  const statuses = await session.chrome.evaluateHandle(() => {
    const seen: string[] = []
    window.gui.onState((state) => seen.push(state.devServer.status))
    return seen
  })
  rmSync(greeting, { recursive: true })
  await session.chrome.evaluate(() => window.gui.restartDevServer())
  await waitFor(() => existsSync(greeting), 'the missing package to install', { timeout: 60_000 })
  await waitForPreview(session)
  // It was put right without a word about a failed start.
  expect(await statuses.jsonValue()).not.toContain('exited')
  const { data: logs } = await session.chrome.evaluate(() => window.gui.getLogs())
  expect(logs).toContain('Gui installs them again')
  expect(logs.split('$ bun install').length - 1).toBe(2)
})

test('a failed install record stops setup before dependencies run', async ({ open }) => {
  const session = await open('fresh', (root) => {
    mkdirSync(join(dirname(root), 'user-data', 'installed-dependencies.json'))
  })
  await waitFor(
    async () => (await session.state()).setup?.dependencies === 'failed',
    'the install record to fail',
  )
  expect(existsSync(join(session.fixture.root, 'node_modules'))).toBe(false)
  expect((await session.state()).devServer.status).not.toBe('running')
  rmSync(join(session.fixture.userData, 'installed-dependencies.json'), { recursive: true })
  await session.chrome.evaluate(() => window.gui.restartDevServer())
  await waitFor(
    async () => (await session.state()).setup?.dependencies !== 'failed',
    'setup to retry',
  )
  await waitForPreview(session)
})
