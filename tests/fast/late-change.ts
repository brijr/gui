// Isolated process: a tab's own way from Restart to a started app, on real files, with a package
// manager that does to the project what each case says. Counts installs and starts.
import { mock } from 'bun:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { ProjectInfo } from '../../src/shared/types'
import { ELECTRON_EXPORTS } from '../electron-stand-in'
import { projectInfo } from '../project-info'

const folder = await realpath(await mkdtemp(join(tmpdir(), 'gui-late-change-')))
const bin = join(folder, 'bin')
await mkdir(bin)
await writeFile(join(bin, process.platform === 'win32' ? 'bun.exe' : 'bun'), '', { mode: 0o755 })
process.env.GUI_PATH = bin
mock.module('electron', () => ({
  ...ELECTRON_EXPORTS,
  app: Object.assign(new EventEmitter(), {
    isPackaged: false,
    getPath: () => folder,
    getAppPath: () => folder,
    getVersion: () => '0.0.0',
    whenReady: () => new Promise(() => undefined),
  }),
}))

const { ProjectResources } = await import('../../src/main/project-resources')
const { RestartLimit } = await import('../../src/main/start-watch')
const { trust } = await import('../../src/main/trust')
const { ProjectTab } = await import('../../src/main/tab')

type Pkg = Record<string, unknown>
const APP: Pkg = {
  name: 'app',
  scripts: { start: 'node server.js', dev: 'node server.js' },
  devDependencies: {},
  dependencies: { b: '1', a: '1' },
}
const noop = () => undefined

interface Case {
  /** What happens to the project during the `n`th install, by its own scripts or by someone */
  install?: (n: number, edit: Edit) => Promise<void> | void
  /** The same, while a start that installs nothing is on its way */
  asked?: (n: number, edit: Edit) => Promise<void> | void
  files?: Record<string, unknown>
  /** The packages are there already */
  installed?: boolean
  project?: Partial<ProjectInfo>
}
type Edit = (change: (pkg: Pkg) => void, file?: string) => Promise<void>

async function open(name: string, { install, asked, files = {}, installed, project }: Case) {
  const root = join(folder, name)
  const put = async (file: string, contents: unknown) => {
    await mkdir(dirname(join(root, file)), { recursive: true })
    await writeFile(join(root, file), JSON.stringify(contents))
  }
  for (const [file, contents] of Object.entries({ 'package.json': APP, 'bun.lock': {}, ...files }))
    await put(file, contents)
  const packages = async () => {
    for (const dep of ['a', 'b']) await put(`node_modules/${dep}/package.json`, {})
  }
  if (installed) await packages()
  await trust(root)
  const edit: Edit = async (change, file = 'package.json') => {
    const pkg = JSON.parse(await readFile(join(root, file), 'utf8'))
    change(pkg)
    await put(file, pkg)
  }
  const resources = new ProjectResources({ release: noop, retire: noop })
  const chat = { turnRunning: false, dispose: noop }
  const seen = { installs: 0, starts: [] as string[], asks: 0 }
  const devServer = {
    state: { status: 'running', attached: false },
    clearExit: noop,
    setCwd: noop,
    setPathFirst: noop,
    print: noop,
    dispose: noop,
    async stopAndWait() {
      devServer.state = { status: 'idle', attached: false }
    },
    async runTask() {
      await packages()
      await put('bun.lock', { installs: ++seen.installs })
      await install?.(seen.installs, edit)
      return 0
    },
    async start(command: string) {
      seen.starts.push(command)
      devServer.state = tab.state.devServer = { status: 'running', attached: false }
    },
    async startStatic() {
      await devServer.start('static')
    },
  }
  const tab = Object.assign(Object.create(ProjectTab.prototype), {
    disposed: false,
    state: {
      project: projectInfo({ root, packageManager: 'bun', ...project }),
      setup: null,
      devServer: devServer.state,
      preview: { error: null },
    },
    resources,
    restartLimit: new RestartLimit(),
    startedSignature: null,
    startedBroken: false,
    restartAfterTurn: false,
    settingUp: null,
    retrying: null,
    patch: (state: object) => Object.assign(tab.state, state),
    showSavedTarget: noop,
    noteSources: noop,
    lookForRunningApp: noop,
    countStartFailure: noop,
    // The user has agreed to all of it.
    async confirmScripts() {
      await asked?.(++seen.asks, edit)
      return true
    },
    confirmFolder: async () => true,
  })
  resources.devServer = devServer as never
  resources.chat = chat as never
  return {
    seen,
    edit,
    chat,
    tab,
    restart: (): Promise<void> => tab.retryStartup(),
    /** Waits for `starts` of them, then for as long as another one could take to come. */
    async settles(starts: number) {
      for (let i = 0; i < 600 && seen.starts.length < starts; i++) await sleep(25)
      do await sleep(1800)
      while (tab.settingUp || tab.retrying)
      return [seen.installs, seen.starts.length]
    },
    close: () => resources.dispose(),
  }
}

const addC = (pkg: Pkg) => {
  pkg.dependencies = { ...(pkg.dependencies as object), c: '1' }
}

const cases: Record<string, () => Promise<void>> = {
  async 'a package added during an install'() {
    const app = await open('package', { install: (n, edit) => (n === 1 ? edit(addC) : undefined) })
    await app.restart()
    assert.deepEqual(await app.settles(2), [2, 2])
    // It's in there now: Restart has nothing left to install.
    await app.restart()
    assert.deepEqual(await app.settles(3), [2, 3])
    await app.close()
  },
  async 'a dev script renamed during an install'() {
    const app = await open('renamed', {
      install: (_n, edit) =>
        edit((pkg) => {
          pkg.scripts = { start: 'node server.js' }
        }),
    })
    await app.restart()
    assert.deepEqual(await app.settles(2), [1, 2])
    assert.deepEqual(app.seen.starts, ['bun run dev', 'bun run start'])
    await app.close()
  },
  async 'a package added as a start that installs nothing is on its way'() {
    const app = await open('quick', {
      installed: true,
      asked: (n, edit) => (n === 1 ? edit(addC) : undefined),
    })
    // Its files are watched only a while after they were read.
    const { watchStartFiles } = app.tab
    app.tab.watchStartFiles = async (project: ProjectInfo) => {
      await sleep(300)
      await watchStartFiles.call(app.tab, project)
    }
    await app.restart()
    assert.deepEqual(await app.settles(2), [1, 2])
    await app.close()
  },
  async 'a package added to another workspace during an install'() {
    const app = await open('workspace', {
      files: {
        'package.json': { ...APP, workspaces: ['packages/*'] },
        'packages/ui/package.json': { name: 'ui' },
      },
      install: (n, edit) => (n === 1 ? edit(addC, 'packages/ui/package.json') : undefined),
    })
    await app.restart()
    // The app doesn't start from it, so it isn't restarted for it. The next start installs it.
    assert.deepEqual(await app.settles(1), [1, 1])
    await app.restart()
    assert.deepEqual(await app.settles(2), [2, 2])
    await app.close()
  },
  async 'what an install tidies'() {
    const app = await open('tidy', {
      // As Yarn does, and Corepack.
      install: (_n, edit) =>
        edit((pkg) => {
          delete pkg.devDependencies
          pkg.dependencies = { a: '1', b: '1' }
          pkg.scripts = { dev: 'node server.js', start: 'node server.js' }
          pkg.packageManager = 'bun@1.4.5'
          pkg.description = 'tidied'
        }),
    })
    await app.restart()
    assert.deepEqual(await app.settles(1), [1, 1])
    await app.restart()
    assert.deepEqual(await app.settles(2), [1, 2])
    await app.close()
  },
  async 'an install that adds a package itself, once'() {
    const app = await open('once', { install: (_n, edit) => edit(addC) })
    await app.restart()
    assert.deepEqual(await app.settles(2), [2, 2])
    await app.close()
  },
  async 'an install that adds another package every time'() {
    const app = await open('ever', {
      install: (n, edit) =>
        edit((pkg) => {
          pkg.dependencies = { ...(pkg.dependencies as object), [`c${n}`]: '1' }
        }),
    })
    await app.restart()
    // The first start and the three restarts Gui does by itself; the next would be in a minute.
    assert.deepEqual(await app.settles(4), [4, 4])
    await app.close()
  },
  async 'a change in the middle of the agent’s turn'() {
    const app = await open('turn', { install: (n, edit) => (n === 1 ? edit(addC) : undefined) })
    app.chat.turnRunning = true
    await app.restart()
    assert.deepEqual(await app.settles(1), [1, 1])
    assert.equal(app.tab.restartAfterTurn, true)
    app.chat.turnRunning = false
    await app.tab.restartForChanges()
    assert.deepEqual(await app.settles(2), [2, 2])
    await app.close()
  },
  async 'a plain HTML folder that gets an app as it starts'() {
    const root = 'html'
    const app = await open(root, { installed: true })
    await rm(join(folder, root, 'package.json'))
    await writeFile(join(folder, root, 'index.html'), '<h1>Hi</h1>')
    let looks = 0
    app.tab.confirmFolder = async () => {
      if (++looks === 1) await writeFile(join(folder, root, 'package.json'), JSON.stringify(APP))
      return true
    }
    await app.restart()
    await app.settles(2)
    assert.deepEqual(app.seen.starts, ['static', 'bun run dev'])
    await app.close()
  },
  async 'a project closed during its install'() {
    let closing: Promise<unknown> | undefined
    const app = await open('closed', {
      install: async (_n, edit) => {
        await edit(addC)
        app.tab.resources = new ProjectResources({ release: noop, retire: noop })
        closing = app.close()
      },
    })
    await app.restart()
    await closing
    await sleep(1800)
    assert.deepEqual(app.seen.starts, [])
    assert.equal(app.tab.startedSignature, null)
  },
  async 'a project closed as its app is about to start'() {
    const app = await open('closing', { installed: true })
    let closing: Promise<unknown> | undefined
    app.tab.watchStartFiles = async () => {
      app.tab.resources = new ProjectResources({ release: noop, retire: noop })
      closing = app.close()
    }
    await app.restart()
    await closing
    assert.deepEqual(app.seen.starts, [])
    assert.equal(app.tab.startedSignature, null)
  },
}

let failed = 0
try {
  await Promise.all(
    Object.entries(cases).map(([name, run]) =>
      run().catch((error: unknown) => {
        failed++
        console.error(`${name}:`, error)
      }),
    ),
  )
  if (!failed) console.log('late change: ok')
} finally {
  await rm(folder, { recursive: true, force: true })
}
// Importing the tab starts timers and listeners of the app's own.
process.exit(failed ? 1 : 0)
