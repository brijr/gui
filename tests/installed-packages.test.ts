import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { ELECTRON_EXPORTS } from './electron-stand-in'
import { projectInfo } from './project-info'

let userData = ''
mock.module('electron', () => ({
  ...ELECTRON_EXPORTS,
  app: { ...ELECTRON_EXPORTS.app, getPath: () => userData },
}))
const { installsNeeded, installsToRepair, installTargets, recordInstalled } = await import(
  '../src/main/setup'
)
const { recordInstall } = await import('../src/main/install-state')
const { scriptsOf } = await import('../src/main/start-scripts')
const { isForOtherSystem } = await import('../src/main/installed-packages')

const dirs: string[] = []
const scratch = () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'gui-installed-'))
  dirs.push(dir)
  return dir
}
/** A project folder; a path that ends in / is an empty folder, and `.bin/x` a program. */
function folder(files: Record<string, unknown>) {
  const root = scratch()
  add(root, files)
  return root
}
function add(root: string, files: Record<string, unknown>) {
  for (const [path, contents] of Object.entries(files)) {
    const program = path.includes('.bin/') && process.platform === 'win32' ? '.cmd' : ''
    const file = join(root, path + program)
    mkdirSync(path.endsWith('/') ? file : dirname(file), { recursive: true })
    if (path.endsWith('/')) continue
    writeFileSync(file, typeof contents === 'string' ? contents : JSON.stringify(contents))
  }
}

beforeEach(() => {
  userData = scratch()
})
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const VITE_APP = {
  scripts: { dev: 'vite' },
  dependencies: { react: '^19.0.0' },
  devDependencies: { vite: '^8.0.0' },
}
const INSTALLED = {
  'node_modules/react/package.json': {},
  'node_modules/vite/package.json': {},
  'node_modules/.bin/vite': '',
}
const app = (root: string, devScript = 'vite', appDir: string | null = null) =>
  projectInfo({ root, devScript, appDir })
const folders = async (targets: Promise<{ dir: string }[]>) => (await targets).map((t) => t.dir)

describe('whether the packages are really there', () => {
  test('a node_modules with only a cache in it is not an install', async () => {
    const root = folder({ 'package.json': VITE_APP, 'node_modules/.vite/': '' })
    expect(await folders(installsNeeded(app(root)))).toEqual([''])
    add(root, INSTALLED)
    expect(await folders(installsNeeded(app(root)))).toEqual([])
    // Emptied again later, with its stamp kept: the program says it.
    rmSync(join(root, 'node_modules'), { recursive: true })
    add(root, { 'node_modules/.vite/': '' })
    expect(await folders(installsNeeded(app(root)))).toEqual([''])
  })

  test('the first time Gui sees a project, one a git pull left without a package', async () => {
    const root = folder({ 'package.json': VITE_APP, ...INSTALLED })
    add(root, { 'package.json': { ...VITE_APP, dependencies: { react: '19', zod: '4' } } })
    expect(await folders(installsNeeded(app(root)))).toEqual([''])
    // What may be left out isn't missed.
    const optional = { ...VITE_APP, optionalDependencies: { fsevents: '2' } }
    add(root, { 'package.json': { ...optional, devDependencies: { vite: '8', fsevents: '2' } } })
    expect(await folders(installsNeeded(app(root)))).toEqual([])
  })

  test('packages further up count, as they do for npm', async () => {
    const root = folder({
      'package.json': { workspaces: ['apps/*'], devDependencies: { turbo: '2' } },
      'apps/web/package.json': VITE_APP,
      'node_modules/turbo/package.json': {},
      'node_modules/.bin/turbo': '',
      ...INSTALLED,
    })
    expect(await folders(installsNeeded(app(root, 'vite', 'apps/web')))).toEqual([])
    // The workspace app's own program gone: its root installs.
    rmSync(join(root, 'node_modules', '.bin'), { recursive: true })
    expect(await folders(installsNeeded(app(root, 'vite', 'apps/web')))).toEqual([''])
  })

  test('an install that doesn’t bring the program is done once, not at every start', async () => {
    const root = folder({ 'package.json': VITE_APP, 'node_modules/react/package.json': {} })
    const project = app(root)
    const [target] = await installsNeeded(project)
    expect(target.dir).toBe('')
    // It ran with NODE_ENV=production, say: no vite.
    await recordInstall(root, '', '')
    await recordInstalled(project, target)
    expect(await folders(installsNeeded(project))).toEqual([])
    expect(await folders(installsNeeded(project))).toEqual([])
    // Other dependencies are another matter.
    add(root, { 'package.json': { ...VITE_APP, dependencies: { react: '^19.1.0' } } })
    expect(await folders(installsNeeded(project))).toEqual([''])
  })

  test('Yarn without a node_modules, and programs that aren’t a package’s', async () => {
    const pnp = folder({ 'package.json': VITE_APP, '.pnp.cjs': '' })
    expect(await folders(installsNeeded(app(pnp)))).toEqual([])
    expect(await folders(installsToRepair(app(pnp), true))).toEqual([])
    const own = folder({
      'package.json': { scripts: { dev: 'node server.js' }, dependencies: { react: '19' } },
      'node_modules/react/package.json': {},
    })
    expect(await folders(installsNeeded(app(own, 'node server.js')))).toEqual([])
    expect(await folders(installsNeeded(app(own, 'docker compose up')))).toEqual([])
  })
})

describe('a folder of its own that the start command goes into', () => {
  const files = {
    'package.json': {
      scripts: {
        dev: 'concurrently "npm run server" "npm run dev --prefix client"',
        server: 'node .',
      },
      devDependencies: { concurrently: '9' },
    },
    'node_modules/concurrently/package.json': {},
    'node_modules/.bin/concurrently': '',
    'client/package.json': { ...VITE_APP, scripts: { dev: 'vite', postinstall: 'node setup.js' } },
    'client/yarn.lock': '',
  }

  test('installs there, with its own package manager', async () => {
    const root = folder(files)
    const project = app(root, files['package.json'].scripts.dev)
    const needed = await installsNeeded(project)
    expect(needed.map(({ dir, packageManager }) => [dir, packageManager])).toEqual([
      ['client', 'yarn'],
    ])
    add(join(root, 'client'), INSTALLED)
    expect(await folders(installsNeeded(project))).toEqual([])
  })

  test('its install scripts are on the card that asks first', async () => {
    const root = folder(files)
    expect((await scriptsOf(app(root, files['package.json'].scripts.dev), true)).installs).toEqual({
      'client: postinstall': 'node setup.js',
    })
  })

  test('never one outside the project', async () => {
    const root = folder({ 'package.json': { scripts: { dev: 'cd ../other && npm run dev' } } })
    expect(await installTargets(app(root, 'cd ../other && npm run dev'))).toEqual([])
  })
})

describe('after a start that failed', () => {
  test('installs again what isn’t there, and nothing when all of it is', async () => {
    const root = folder({ 'package.json': VITE_APP, ...INSTALLED })
    expect(await folders(installsToRepair(app(root), false))).toEqual([])
    rmSync(join(root, 'node_modules', 'react'), { recursive: true })
    expect(await folders(installsToRepair(app(root), false))).toEqual([''])
  })

  test('installs again when a package is there for another system', async () => {
    const root = folder({ 'package.json': VITE_APP, ...INSTALLED })
    expect(await folders(installsToRepair(app(root), true))).toEqual([''])
  })

  test('the messages that say so, as printed', () => {
    for (const line of [
      // Vite 8, Vite 7, Tailwind 4
      'Error: Cannot find native binding. npm has a bug related to optional dependencies (https://github.com/npm/cli/issues/4828). Please try `npm i` again after removing both package-lock.json and node_modules directory.',
      'Error: Cannot find module @rollup/rollup-darwin-arm64. npm has a bug related to optional dependencies (https://github.com/npm/cli/issues/4828). Please try `npm i` again after removing both package-lock.json and node_modules directory.',
      "You installed esbuild for another platform than the one you're currently using.",
      'Error: The package "@esbuild/darwin-arm64" could not be found, and is needed by esbuild.',
      "Error: Cannot find module '../lightningcss.darwin-arm64.node'",
    ]) {
      expect(isForOtherSystem(line)).toBe(true)
    }
    for (const line of [
      "Error: Cannot find module './config'",
      "[UNRESOLVED_IMPORT] Could not resolve '@vitejs/plugin-react' in vite.config.ts",
      'Building for linux-x64',
    ]) {
      expect(isForOtherSystem(line)).toBe(false)
    }
  })
})
