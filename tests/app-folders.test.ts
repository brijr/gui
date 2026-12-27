import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { appFolders, detectProject, findWorkspaceRoot } from '../src/main/project'
import { detectSetup, installTargets } from '../src/main/setup'
import { scriptsOf } from '../src/main/start-scripts'
import { linkDirSync } from './symlinks'

// A project with nothing to start at its root, and a web app in a folder right inside it.

const made: string[] = []

/** A throwaway project from `files` (path → contents; objects are written as JSON), in `name`. */
function project(files: Record<string, unknown>, name = 'app') {
  const base = mkdtempSync(join(realpathSync(tmpdir()), 'gui-folders-'))
  made.push(base)
  const root = join(base, name)
  mkdirSync(root)
  add(root, files)
  return root
}

function add(root: string, files: Record<string, unknown>) {
  for (const [path, contents] of Object.entries(files)) {
    const file = join(root, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, typeof contents === 'string' ? contents : JSON.stringify(contents))
  }
}

const VITE = { scripts: { dev: 'vite' }, devDependencies: { vite: '7' } }
const PYTHON = { 'backend/requirements.txt': 'fastapi', 'backend/main.py': '' }

/** What Gui does with a project: the folder it runs, or those it offers, or nothing. */
async function found(root: string, preferred: string | null = null) {
  const { project: info, apps, choosing } = await detectProject(root, preferred)
  if (choosing) return { offers: apps.map((app) => app.dir) }
  return info.devCommand ? { runs: info.appDir ?? '.' } : 'nothing'
}

afterEach(() => {
  for (const base of made.splice(0)) rmSync(base, { recursive: true, force: true })
})

describe('a web app in a folder of a project with nothing to start itself', () => {
  test('the only one runs, in its folder, with the package manager of its lockfile', async () => {
    const root = project({
      ...PYTHON,
      'pnpm-lock.yaml': '',
      'frontend/package.json': { name: 'web', scripts: { predev: 'x', dev: 'vite' } },
      'frontend/yarn.lock': '',
      'frontend/.env.example': 'A=1',
    })
    const { project: info, apps, choosing } = await detectProject(root)
    expect(choosing).toBe(false)
    expect(info).toMatchObject({
      root,
      name: 'app',
      appDir: 'frontend',
      devCommand: 'yarn run dev',
      devScript: 'vite',
      packageManager: 'yarn',
    })
    expect(apps).toEqual([{ dir: 'frontend', name: 'web' }])
    expect((await detectSetup(info, null))?.env?.example).toBe('frontend/.env.example')
    // The card shows what runs around it, and which app the user's yes is for.
    expect(await scriptsOf(info, false)).toMatchObject({ app: 'frontend', hooks: { predev: 'x' } })
  })

  test('its packages are installed in its folder', async () => {
    const root = project({ ...PYTHON, 'frontend/package.json': VITE, 'frontend/bun.lock': '' })
    const { project: info } = await detectProject(root)
    expect(await installTargets(info)).toMatchObject([{ dir: 'frontend', packageManager: 'bun' }])
  })

  test('beside a root package.json that starts nothing, and a server that is no web app', async () => {
    const root = project({
      'package.json': {
        scripts: { test: 'jest', lint: 'eslint .' },
        devDependencies: { husky: '9' },
      },
      'client/package.json': { scripts: { start: 'react-scripts start' } },
      'server/package.json': {
        scripts: { dev: 'nodemon index.js' },
        dependencies: { express: '5' },
      },
      'shared/package.json': { scripts: { dev: 'tsc --watch' }, devDependencies: { vite: '7' } },
    })
    expect(await found(root)).toEqual({ runs: 'client' })
  })

  test('several are offered, and the pick is kept', async () => {
    const root = project({
      ...PYTHON,
      'frontend/package.json': VITE,
      'admin/package.json': { ...VITE, name: 'back-office' },
    })
    expect(await found(root)).toEqual({ offers: ['admin', 'frontend'] })
    expect((await detectProject(root)).project.devCommand).toBeNull()
    expect(await found(root, 'admin')).toEqual({ runs: 'admin' })
    expect(await found(root, 'gone')).toEqual({ offers: ['admin', 'frontend'] })
  })

  test('docs, examples and the like are offered, and no reason to ask beside the app', async () => {
    for (const folder of ['docs', 'Examples', 'templates', 'e2e', 'demo', 'playground', 'vendor']) {
      const root = project({ 'setup.py': '', [`${folder}/package.json`]: VITE })
      expect(await found(root)).toEqual({ offers: [folder] })
      expect(await found(root, folder)).toEqual({ runs: folder })
      add(root, { 'web/package.json': VITE })
      expect(await found(root)).toEqual({ runs: 'web' })
      expect((await detectProject(root)).apps.length).toBe(2)
    }
    expect(await found(project({ 'docs-site/package.json': VITE }))).toEqual({ runs: 'docs-site' })
  })

  test('one with a repository of its own is offered: a submodule, or a clone', async () => {
    const submodule = project({
      '.git/HEAD': '',
      'frontend/package.json': VITE,
      'frontend/.git': 'gitdir: ../.git/modules/frontend',
      'theme/.git': 'gitdir: ../.git/modules/theme',
    })
    expect(await found(submodule)).toEqual({ offers: ['frontend'] })
    const config = '[core]\n\tbare = false\n[remote "origin"]\n\turl = https://example.com/x.git\n'
    const cloned = project({ 'my-app/package.json': VITE, 'my-app/.git/config': config })
    expect(await found(cloned)).toEqual({ offers: ['my-app'] })
  })

  test('one whose repository only began here runs, as create-next-app makes it', async () => {
    const made = { 'my-app/package.json': VITE, 'my-app/.git/config': '[core]\n\tbare = false\n' }
    expect(await found(project(made))).toEqual({ runs: 'my-app' })
  })

  test('nothing in a folder of projects', async () => {
    const repos = { 'one/package.json': VITE, 'one/.git/HEAD': '', 'two/.git/HEAD': '' }
    expect(await found(project(repos))).toBe('nothing')
    // Also for an app that has none, beside two that do.
    expect(await found(project({ ...repos, 'three/package.json': VITE }))).toBe('nothing')

    const many = (count: number, file: (i: number) => [string, unknown]) =>
      Object.fromEntries(Array.from({ length: count }, (_, i) => file(i)))
    const apps = (count: number) => project(many(count, (i) => [`app${i}/package.json`, VITE]))
    expect(await found(apps(5))).toEqual({ offers: ['app0', 'app1', 'app2', 'app3', 'app4'] })
    expect(await found(apps(6))).toBe('nothing')
    const folders = (count: number) =>
      project({ 'web/package.json': VITE, ...many(count, (i) => [`d${i}/a.txt`, '']) })
    expect(await found(folders(99))).toEqual({ runs: 'web' })
    expect(await found(folders(100))).toBe('nothing')
  })

  test('nor in the home folder, one above it, or Desktop, Documents and Downloads', async () => {
    const root = project({ 'site/package.json': VITE })
    expect(await found(root)).toEqual({ runs: 'site' })
    expect(await appFolders(root, dirname(root))).toHaveLength(1)
    expect(await appFolders(root, root)).toEqual([])
    expect(await appFolders(root, join(root, 'site'))).toEqual([])
    for (const name of ['Desktop', 'Documents', 'Downloads'])
      expect(await found(project({ 'site/package.json': VITE }, name))).toBe('nothing')
  })

  test('what the root has comes first: its script, its page, its build, its broken file', async () => {
    const frontend = { 'frontend/package.json': VITE }
    const root = (files: Record<string, unknown>) => project({ ...frontend, ...files })
    expect(await found(root({ 'package.json': { scripts: { dev: 'node .' } } }))).toEqual({
      runs: '.',
    })
    const runner = { scripts: { dev: 'concurrently "a" "b"' } }
    expect(await found(root({ 'package.json': runner }))).toEqual({ runs: '.' })
    const page = await detectProject(root({ 'index.html': '<h1>Hi</h1>' }))
    expect(page.project.staticSite).toBe(true)
    expect(page.project.appDir).toBeNull()
    expect(page.apps).toEqual([])
    const production = { scripts: { start: 'next start' }, dependencies: { next: '16' } }
    expect(await found(root({ 'package.json': production }))).toBe('nothing')
    expect(await found(root({ 'package.json': '{ "scripts": ' }))).toBe('nothing')
    const workspaces = root({
      'package.json': { workspaces: ['apps/*'] },
      'apps/site/package.json': VITE,
    })
    expect(await found(workspaces)).toEqual({ runs: 'apps/site' })
  })

  test('only right inside the project, and never through a link, a hidden folder or packages', async () => {
    const outside = project({ 'package.json': VITE })
    const root = project({
      'a/b/package.json': VITE,
      '.cache/package.json': VITE,
      'node_modules/package.json': VITE,
    })
    linkDirSync(outside, join(root, 'linked'))
    expect(await found(root)).toBe('nothing')
  })

  test('no app without a framework, a start script, or one that starts a dev server', async () => {
    const root = project({
      'api/package.json': { scripts: { dev: 'nodemon index.js' }, dependencies: { express: '5' } },
      'site/index.html': '<h1>Hi</h1>',
      'built/package.json': { scripts: { start: 'next start' }, dependencies: { next: '16' } },
      'broken/package.json': '{',
      'idle/package.json': { dependencies: { vite: '7' } },
    })
    expect(await found(root)).toBe('nothing')
  })

  test('the app’s folder, opened itself, stays the project', async () => {
    const root = project({ ...PYTHON, 'frontend/package.json': VITE })
    expect(await findWorkspaceRoot(join(root, 'frontend'))).toBeNull()
  })

  test('an app that appears is found, and gives way to one at the root', async () => {
    const root = project({ 'README.md': '' })
    expect(await found(root)).toBe('nothing')
    add(root, { 'my-app/package.json': VITE })
    expect(await found(root)).toEqual({ runs: 'my-app' })
    add(root, { 'package.json': { scripts: { dev: 'npm --prefix my-app run dev' } } })
    expect(await found(root)).toEqual({ runs: '.' })
  })
})
