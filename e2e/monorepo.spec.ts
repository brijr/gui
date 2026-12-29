import { spawn } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { test as base, expect } from '@playwright/test'
import { detectProject, findWorkspaceRoot } from '../src/main/project'
import type { WindowState } from '../src/shared/types'
import { pickIn } from './helpers/ended-page'
import { REPO_ROOT, waitFor } from './helpers/env'
import { FIXTURES, git } from './helpers/fixtures'
import { namedSites, siteArgs } from './helpers/named-site'
import { devServerPids, killAll, pidsInDirectory } from './helpers/processes'
import { type GuiSession, launchGui } from './helpers/session'
import { ask, installToolAgent } from './helpers/tool-agent'

// Monorepos and non-React pages. Opening one app's folder of a monorepo opens the monorepo
// (installs, the agent and checkpoints work from its root) with that app chosen; the
// root's own app is offered next to the workspace apps; and Astro-style source attributes
// map a picked element to its file when there's no React to ask.
//
// The fixtures have no registry dependencies (see setup.spec.ts), so installs run offline.

type Fixture = 'monorepo' | 'astro-like' | 'svelte-like'

interface Copy {
  base: string
  /** Real path of the project (a git work tree) */
  root: string
  userData: string
}

interface OpenOptions {
  /** Changes files before the copy is committed */
  prepare?: (root: string) => void
  /**
   * Starts on an empty window with this folder (relative to the root) in recent projects,
   * for the test to open itself; by default the root opens at launch.
   */
  recent?: string
  /** More command-line switches for the app */
  args?: string[]
}

interface Opened {
  session: GuiSession
  root: string
}

interface Fixtures {
  /** Copies a fixture as a fresh clone, launches Gui on it (root trusted), cleans up. */
  open: (name: Fixture, options?: OpenOptions) => Promise<Opened>
  /** Keep the temp directories after the test (GUI_E2E_KEEP=1) to inspect a failure. */
  keepTemp: boolean
}

function copyFixture(name: Fixture, prepare?: (root: string) => void): Copy {
  // realpath: the app trusts and compares real paths, and macOS tmp is a symlink.
  const base = mkdtempSync(join(realpathSync(tmpdir()), 'gui-e2e-monorepo-'))
  const root = join(base, `fixture-${name}`)
  const userData = join(base, 'user-data')
  mkdirSync(userData)
  cpSync(join(REPO_ROOT, 'e2e', 'fixtures', name), root, {
    recursive: true,
    filter: (path) => !['node_modules', 'bun.lock'].includes(basename(path)),
  })
  prepare?.(root)
  git(root, 'init', '--quiet')
  git(root, 'add', '-A')
  git(root, 'commit', '--quiet', '-m', 'fixture')
  return { base, root, userData }
}

const test = base.extend<Fixtures>({
  keepTemp: [process.env.GUI_E2E_KEEP === '1', { option: true }],

  open: async ({ keepTemp }, use, testInfo) => {
    const copies: Copy[] = []
    const sessions: GuiSession[] = []

    await use(async (name, { prepare, recent, args } = {}) => {
      const copy = copyFixture(name, prepare)
      copies.push(copy)
      // Trust the project root, which is what the app opens even when given an app folder.
      writeFileSync(join(copy.userData, 'trusted-projects.json'), JSON.stringify([copy.root]))
      // launchGui opens `root` at launch, or with open: 'recent' lists it in recent projects.
      const launched = { ...copy, spec: FIXTURES[0] }
      const session = await launchGui(
        recent === undefined ? launched : { ...launched, root: join(copy.root, recent) },
        {
          fixture: 'vite',
          trusted: false,
          open: recent === undefined ? 'project' : 'recent',
          args,
        },
        testInfo,
      )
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

/** Opens a folder the way Finder does (the app's `open-file` event). */
function openFromFinder(session: GuiSession, path: string) {
  return session.app.evaluate(({ app }, folder) => {
    app.emit('open-file', { preventDefault: () => undefined }, folder)
  }, path)
}

/** Waits for prefs.json to remember `dir` as the monorepo's app: it's written a moment after. */
function appSaved(userData: string, root: string, dir: string) {
  return waitFor(
    () => JSON.parse(readFileSync(join(userData, 'prefs.json'), 'utf8')).apps?.[root] === dir,
    `${dir} as the app in prefs.json`,
  )
}

/** Gui itself changed `before` to “Changed” in `file`, nothing else; Undo puts it all back. */
async function writtenThenUndone(session: GuiSession, file: string, was: string, before: string) {
  // A file being written can be read half written: it's what it becomes that counts.
  await expect
    .poll(() => readFileSync(file, 'utf8'), { message: 'the source to be rewritten' })
    .toBe(was.replace(`>${before}<`, '>Changed<'))
  const turn = await waitFor(
    async () => (await session.chatSnapshot()).turns[0] ?? null,
    'the edit to show in the chat',
  )
  expect(turn.editedFile).toBeTruthy()
  await session.expandChat()
  const line = session.chat.locator(`[data-direct-edit="${turn.id}"]`)
  await line.getByRole('button', { name: 'Undo' }).click()
  await waitFor(async () => readFileSync(file, 'utf8') === was, 'the edit to be undone')
}

test('only a workspace app folder leads to its monorepo', async () => {
  const { base: scratch, root } = copyFixture('monorepo')
  try {
    expect(await findWorkspaceRoot(join(root, 'apps', 'web'))).toEqual({ root, appDir: 'apps/web' })
    // A library's watch script isn't an app; nor is the root, a folder of apps, or one inside an app.
    expect(await findWorkspaceRoot(join(root, 'packages', 'ui'))).toBeNull()
    expect(await findWorkspaceRoot(root)).toBeNull()
    expect(await findWorkspaceRoot(join(root, 'apps'))).toBeNull()
    mkdirSync(join(root, 'apps', 'web', 'src'))
    expect(await findWorkspaceRoot(join(root, 'apps', 'web', 'src'))).toBeNull()
    // An app that is a repo of its own stays on its own.
    mkdirSync(join(root, 'apps', 'docs', '.git'))
    expect(await findWorkspaceRoot(join(root, 'apps', 'docs'))).toBeNull()

    // A pnpm workspace whose root is an app too, with the lockfile only at the root.
    const pnpm = join(scratch, 'pnpm')
    mkdirSync(join(pnpm, '.git'), { recursive: true })
    writeFileSync(
      join(pnpm, 'package.json'),
      JSON.stringify({
        name: 'shape',
        packageManager: 'pnpm@10.0.0',
        scripts: { dev: 'tsx dev.ts' },
      }),
    )
    writeFileSync(join(pnpm, 'pnpm-workspace.yaml'), 'packages:\n  - website\n  - cli\n')
    writeFileSync(join(pnpm, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n')
    mkdirSync(join(pnpm, 'website'))
    writeFileSync(
      join(pnpm, 'website', 'package.json'),
      JSON.stringify({ name: 'site', scripts: { dev: 'astro dev' }, dependencies: { astro: '7' } }),
    )
    mkdirSync(join(pnpm, 'cli'))
    writeFileSync(
      join(pnpm, 'cli', 'package.json'),
      JSON.stringify({ name: 'cli', scripts: { build: 'tsc' } }),
    )
    const member = await findWorkspaceRoot(join(pnpm, 'website'))
    expect(member).toEqual({ root: pnpm, appDir: 'website' })
    expect(await findWorkspaceRoot(join(pnpm, 'cli'))).toBeNull()
    const { project } = await detectProject(pnpm, member?.appDir ?? null)
    expect(project).toMatchObject({ packageManager: 'pnpm', appDir: 'website' })
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

test('opening an app folder inside a monorepo opens the monorepo with that app', async ({
  open,
}) => {
  // Opened from recent projects, as an entry saved before Gui redirected app folders would be.
  const { session, root } = await open('monorepo', { recent: 'apps/web' })
  const { userData } = session.fixture
  await session.chrome.evaluate((path) => window.gui.openRecent(path), join(root, 'apps', 'web'))

  const state = await waitForPreview(session)
  expect(state.project?.root).toBe(root)
  expect(state.project?.appDir).toBe('apps/web')
  expect(state.project?.devCommand).toBe('bun run dev')
  expect(state.setup?.apps ?? null).toBeNull()
  // Installed once, at the workspace root.
  expect(existsSync(join(root, 'node_modules'))).toBe(true)
  const preview = await session.previewPage()
  await expect(preview.locator('h1')).toHaveText('Gui monorepo: web')
  expect(devServerPids(join(root, 'apps', 'web')).length).toBeGreaterThan(0)
  await appSaved(userData, root, 'apps/web')
  // Recent projects list the monorepo from now on.
  expect(state.recent?.[0]?.root).toBe(root)
  await session.shot('app-folder-opened')

  // Another app of the same monorepo opens in a second tab, beside the first.
  await openFromFinder(session, join(root, 'apps', 'docs'))
  const opened = await waitFor(async () => {
    const state = await session.state()
    const { project, devServer, tabs } = state
    const running = tabs.length === 2 && devServer.status === 'running'
    return running && project?.appDir === 'apps/docs' ? state : null
  }, 'the docs app in a second tab')
  // Each tab has its own preview page; this one is the docs app's.
  const docs = await waitFor(
    () =>
      session.app
        .context()
        .pages()
        .find((page) => page.url().startsWith(opened.preview.url ?? '-')),
    "the docs app's preview",
  )
  await expect(docs.locator('h1')).toHaveText('Gui monorepo: docs')
  expect(await session.windowCount()).toBe(1)
  await appSaved(userData, root, 'apps/docs')
  // The web app keeps running in the first tab.
  expect(devServerPids(join(root, 'apps', 'web')).length).toBeGreaterThan(0)
  expect(devServerPids(join(root, 'apps', 'docs')).length).toBeGreaterThan(0)
})

test("the root's own app is offered next to the workspace apps", async ({ open }) => {
  const { session, root } = await open('monorepo', {
    prepare: (dir) => {
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
      pkg.scripts.dev = 'bun server.js'
      writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg, null, 2))
      writeFileSync(
        join(dir, 'server.js'),
        [
          'const server = Bun.serve({',
          '  port: 0,',
          "  fetch: () => new Response('<!doctype html><h1>Gui monorepo: root</h1>', {",
          "    headers: { 'content-type': 'text/html' },",
          '  }),',
          '})',
          "console.log('Local: ' + server.url)",
          '',
        ].join('\n'),
      )
    },
  })
  const { userData } = session.fixture

  const asking = await waitFor(async () => {
    const state = await session.state()
    return state.setup?.apps ? state : null
  }, 'the app chooser')
  expect(asking.setup?.apps).toEqual([
    { dir: '.', name: 'gui-e2e-monorepo' },
    { dir: 'apps/docs', name: 'docs' },
    { dir: 'apps/web', name: 'web' },
  ])
  expect(asking.devServer.status).toBe('idle')
  await session.shot('root-app-chooser')

  await session.chrome.getByRole('button', { name: /project root/ }).click()
  const state = await waitForPreview(session)
  expect(state.project?.appDir).toBeNull()
  expect(state.project?.devCommand).toBe('bun run dev')
  const preview = await session.previewPage()
  await expect(preview.locator('h1')).toHaveText('Gui monorepo: root')
  await appSaved(userData, root, '.')
})

test('what Svelte and Preact drew names its file and line, as long as the file has it there', async ({
  open,
}) => {
  const { session, root } = await open('svelte-like')
  await waitForPreview(session)

  const first = await session.pickElement('h1 + p')
  const place = { file: 'src/App.svelte', line: 8, column: 3, approximate: false }
  expect(first.source).toEqual(place)
  expect(first.componentStack).toEqual(['App'])
  const panel = await session.pickElement('#panel')
  expect(panel.source).toEqual({ ...place, file: 'src/Panel.jsx', line: 3, column: 10 })

  // The file moved on and the page didn't: the second one's place now has the first.
  const app = join(root, 'src/App.svelte')
  writeFileSync(app, readFileSync(app, 'utf8').replace('<main>\n', '<main>\n\n'))
  const stale = await session.pickElement('p.twin:last-of-type')
  expect(stale.source).toEqual({
    file: 'src/App.svelte',
    line: 9,
    approximate: true,
  })

  // Text there is written to the element's own source, and put back by Undo.
  const jsx = readFileSync(join(root, 'src/Panel.jsx'), 'utf8')
  await session.editText('#panel')
  const preview = await session.previewPage()
  await preview.keyboard.type('Changed')
  await preview.keyboard.press('Enter')
  await writtenThenUndone(session, join(root, 'src/Panel.jsx'), jsx, 'Drawn by Preact')

  // Of two that say the same, the page names the first one's place for the second now: Gui
  // can't be sure, so it's the agent's.
  const twins = readFileSync(app, 'utf8')
  await session.editText('p.twin:last-of-type')
  await preview.keyboard.type('Changed')
  await preview.keyboard.press('Enter')
  const waiting = async () => (await session.chatSnapshot()).meta.queue[0] ?? null
  const edit = await waitFor(waiting, 'the edit to go to the agent')
  expect(edit.textEdit).toEqual({ before: 'Same words', after: 'Changed' })
  expect(readFileSync(app, 'utf8')).toBe(twins)
})

test('Astro-style source attributes map a picked element to its file', async ({ open }) => {
  // Astro 4's toolbar leaves them on the page.
  const { session, root } = await open('astro-like', {
    prepare: (root) => writeFileSync(join(root, 'astro-4'), ''),
  })
  await waitForPreview(session)

  // The label has no attributes; the button around it is the nearest that has them.
  const selection = await session.pickElement('span.label')
  await session.shot('astro-selected')
  expect(selection.tag).toBe('span')
  expect(selection.source).toEqual({
    file: 'src/components/Hero.astro',
    line: 12,
    column: 5,
    approximate: true,
  })
  expect(selection.componentStack).toEqual(['Hero', 'Layout'])
  // The rest of the context is unaffected.
  expect(selection.text).toBe('Get started')
  expect(Object.keys(selection.styles)).toContain('font-family')
  expect(selection.screenshot).toMatch(/^data:image\/png;base64,/)

  // Text is written to the element's own source.
  const hero = join(root, 'src/components/Hero.astro')
  const source = readFileSync(hero, 'utf8')
  const preview = await session.previewPage()
  await session.editText('h1')
  await preview.keyboard.type('Changed')
  await preview.keyboard.press('Enter')
  await expect
    .poll(() => readFileSync(hero, 'utf8'), { message: 'the source to be rewritten' })
    .toBe(source.replace('Gui Astro-like fixture', 'Changed'))
})

test('a change in a folder with a git repository of its own says that Undo doesn’t cover it', async ({
  open,
}) => {
  const folder = 'src/components'
  const { session, root } = await open('astro-like', {
    prepare: (root) => {
      git(join(root, folder), 'init', '--quiet')
      git(join(root, folder), 'add', '-A')
      git(join(root, folder), 'commit', '--quiet', '-m', 'components')
    },
  })
  await waitForPreview(session)
  await installToolAgent(session)
  const file = `${folder}/Hero.astro`
  const hero = join(root, file)
  const text = readFileSync(hero, 'utf8')
  await ask(session, [{ write: { path: file, text: `${text}\n`, told: true } }])
  await session.expandChat()
  const reason = 'Gui doesn’t record folders with a git repository of their own'
  const uncovered = session.chat.getByText(`Undo doesn’t cover ${folder}. ${reason}.`)
  await expect(uncovered).toBeVisible()
  await expect(session.chat.getByRole('region', { name: 'Result' })).toHaveCount(0)
  await session.shot('undo-not-covered')

  // Text typed over in the page always has Undo, which can't put it back in there.
  const preview = await session.previewPage()
  await preview.reload()
  await session.editText('h1')
  await preview.keyboard.type('Changed')
  await preview.keyboard.press('Enter')
  await waitFor(() => readFileSync(hero, 'utf8').includes('Changed'), 'the source to be rewritten')
  await session.expandChat()
  const line = session.chat.getByRole('region', { name: 'Text edit' })
  await line.getByRole('button', { name: 'Undo' }).click()
  const left = `Undo left ${folder} alone. ${reason}, so it can’t undo changes to them.`
  await expect(line.getByText(left)).toBeVisible()
  expect(readFileSync(hero, 'utf8')).toContain('Changed')
  await session.shot('undo-left-alone')
})

test('an Astro page still says where its elements are written once the toolbar took that away', async ({
  open,
}) => {
  const { session, root } = await open('astro-like')
  await waitForPreview(session)
  const preview = await session.previewPage()
  await expect(preview.locator('[data-astro-source-file]')).toHaveCount(0)

  const hero = join(root, 'src/components/Hero.astro')
  const place = { file: 'src/components/Hero.astro', line: 10, column: 3 }
  const first = await session.pickElement('h1')
  expect(first.source).toEqual({ ...place, approximate: false })
  expect(first.componentStack).toEqual(['Hero', 'Layout'])
  const label = await session.pickElement('span.label')
  expect(label.source).toEqual({ ...place, line: 12, column: 5, approximate: true })

  // The file moved on: until the page does too, its places are only near.
  const source = readFileSync(hero, 'utf8')
  writeFileSync(hero, source.replace('<section', '\n<section'))
  expect((await session.pickElement('div.actions')).source).toMatchObject({ approximate: true })
  await preview.reload()
  await expect(preview.locator('[data-astro-source-file]')).toHaveCount(0)
  const again = await session.pickElement('h1')
  expect(again.source).toEqual({ ...place, line: 11, approximate: false })

  // Text there is written to the element's own source, and put back by Undo.
  const moved = readFileSync(hero, 'utf8')
  await session.editText('h1')
  await preview.keyboard.type('Changed')
  await preview.keyboard.press('Enter')
  await writtenThenUndone(session, hero, moved, 'Gui Astro-like fixture')
})

test('at an address of the app’s own, such as myapp.test, they’re the same', async ({ open }) => {
  const proxy = await namedSites({ 'myapp.test': { html: '' } })
  try {
    for (const [fixture, picks] of [
      ['astro-like', ['h1', 'span.label']],
      ['svelte-like', ['h1 + p', '#panel']],
    ] as const) {
      const { session } = await open(fixture, { args: siteArgs(proxy) })
      const { devServer } = await waitForPreview(session)
      proxy.sites['myapp.test'] = { port: Number(new URL(devServer.url ?? '').port) }
      const picked = async () => {
        const found: unknown[] = []
        for (const selector of picks) {
          const { source, componentStack } = await pickIn(session, selector)
          found.push({ source, componentStack })
        }
        return found
      }
      const usual = await picked()
      expect(usual[0]).toMatchObject({ source: { approximate: false } })

      const url = proxy.url('myapp.test')
      await session.chrome.getByLabel('App address').fill(url)
      await session.chrome.getByLabel('App address').press('Enter')
      const yes = session.chrome.getByRole('main').getByRole('button', { name: 'Yes, it’s mine' })
      await waitFor(async () => {
        const { nameQuestion, preview } = await session.state()
        // A click counts once the question has been there for a moment.
        if (nameQuestion) await yes.click({ timeout: 1_000 })
        return !nameQuestion && preview.visible && preview.url === url && !preview.loading
      }, 'the app at its own address')
      // A click on what's picked already takes it away.
      await session.chat.evaluate(() => window.gui.clearSelection())
      expect(await picked()).toEqual(usual)
    }
  } finally {
    await proxy.close()
  }
})
