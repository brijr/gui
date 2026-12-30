// Isolated process: the Electron stub must not replace modules used by other fast tests.
import { mock } from 'bun:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PackageManager, ProjectInfo, ProjectSetup } from '../../src/shared/types'
import { deferred } from '../deferred'
import { ELECTRON_EXPORTS } from '../electron-stand-in'

const folder = await realpath(await mkdtemp(join(tmpdir(), 'gui-project-open-')))
const noop = () => undefined
mock.module('electron', () => ({
  ...ELECTRON_EXPORTS,
  app: Object.assign(new EventEmitter(), {
    isPackaged: false,
    getPath: () => folder,
    getAppPath: () => folder,
    getVersion: () => '0.0.0',
    whenReady: () => new Promise(noop),
    addRecentDocument: noop,
  }),
}))

const { flushLastUsedSync } = await import('../../src/main/last-used')
const { nodeRuntime } = await import('../../src/main/node-runtime')
const { flushPrefsSync } = await import('../../src/main/prefs')
const { ProjectTab } = await import('../../src/main/tab')

/** The login shell, which is what says the default package manager: it answers when told to. */
let shell = deferred<PackageManager>()
let asked = deferred<void>()
let asks = 0
nodeRuntime.defaultPackageManager = () => {
  asks++
  asked.resolve()
  return shell.promise
}

interface Shown {
  project: ProjectInfo
  setup: ProjectSetup | null
}

/** A tab without its views, chat or app: `openProject` up to the project being shown. */
function openTab() {
  const shown: Shown[] = []
  let chats = 0
  const tab = Object.assign(Object.create(ProjectTab.prototype), {
    disposed: false,
    host: { shareRecent: noop },
    declineOpenRequest: noop,
    closeProject: async () => tab.resources?.dispose(),
    ensurePreviewPartition: noop,
    attachChat: async () => {
      chats++
      return true
    },
    patch: (state: Shown) => shown.push(state),
    showSavedTarget: noop,
    layout: noop,
    watchForApp: noop,
    setUpAndStart: noop,
  })
  return {
    open: (root: string): Promise<void> => tab.openProject(root),
    close: (): Promise<void> => tab.closeProject(),
    shown,
    chats: () => chats,
  }
}

const app = { name: 'app', scripts: { dev: 'vite' }, devDependencies: { vite: '^8.0.0' } }

async function project(name: string, files: Record<string, unknown>) {
  const root = join(folder, name)
  await mkdir(root)
  for (const [file, contents] of Object.entries(files))
    await writeFile(join(root, file), JSON.stringify(contents))
  return root
}

try {
  {
    // The shell never answers here.
    const locked = await project('locked', { 'package.json': app, 'bun.lock': {} })
    const declared = await project('declared', {
      'package.json': { ...app, packageManager: 'pnpm@10.0.0' },
    })
    for (const [root, command] of [
      [locked, 'bun run dev'],
      [declared, 'pnpm run dev'],
    ] as const) {
      const tab = openTab()
      await Promise.race([
        tab.open(root),
        asked.promise.then(() => assert.fail(`${root} waited for the login shell`)),
      ])
      assert.deepEqual(
        tab.shown.map(({ project, setup }) => [project.devCommand, setup?.dependencies]),
        [[command, 'missing']],
      )
      await tab.close()
    }
    assert.equal(asks, 0)
    console.log('Opening without the login shell passed.')
  }

  {
    const root = await project('undeclared', { 'package.json': app })
    const tab = openTab()
    const opening = tab.open(root)
    await asked.promise
    assert.equal(tab.shown.length, 0)
    shell.resolve('bun')
    await opening
    assert.deepEqual(
      tab.shown.map(({ project }) => project.devCommand),
      ['bun run dev'],
    )
    await tab.close()

    // Closed while it waits: nothing of it shows once the shell answers.
    shell = deferred()
    asked = deferred()
    const closed = openTab()
    const late = closed.open(root)
    await asked.promise
    const before = asks
    await closed.close()
    shell.resolve('bun')
    await late
    assert.equal(closed.chats(), 0)
    assert.equal(closed.shown.length, 0)
    assert.equal(asks, before)
    console.log('Opening with the default package manager passed.')
  }

  {
    // A folder in the list's place is a file nobody can read, on every system.
    const list = join(folder, 'recent-projects.json')
    await rm(list, { force: true })
    await mkdir(list)
    const root = await project('unlisted', { 'package.json': app, 'bun.lock': {} })
    const tab = openTab()
    const said: unknown[] = []
    const error = console.error
    console.error = (what: unknown) => said.push(what)
    try {
      await tab.open(root)
    } finally {
      console.error = error
    }
    assert.equal(tab.shown.length, 1)
    assert.deepEqual(said, ['[gui] couldn’t add to the recent projects'])
    await tab.close()
    console.log('Opening while the recent projects can’t be read passed.')
  }
  // As quitting does: nothing is still being written as the folder goes.
  flushPrefsSync()
  flushLastUsedSync()
} finally {
  await rm(folder, { recursive: true, force: true })
}
// Importing the tab starts timers and listeners of the app's own.
process.exit(process.exitCode ?? 0)
