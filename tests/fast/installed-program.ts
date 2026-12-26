// Isolated process: tabs stopped for a program that's then installed, with the real lookups and,
// but on Windows, a real login shell. Counts what a return to Gui reads and starts.
import { mock } from 'bun:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import * as promises from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, delimiter, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { ELECTRON_EXPORTS } from '../electron-stand-in'
import { projectInfo } from '../project-info'

const native = { ...promises }
const { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } = native
const windows = process.platform === 'win32'
const root = await realpath(await mkdtemp(join(tmpdir(), 'gui-installed-program-')))
const folders = { there: join(root, 'there'), added: join(root, 'added') }
await mkdir(folders.there)
await mkdir(folders.added)
const reads = join(root, 'reads')
const path = join(root, 'path')
const slow = join(root, 'slow')
await writeFile(reads, '')
await writeFile(path, folders.there)
await writeFile(slow, '0')

// The computer it runs on may have these programs in the folders Gui always looks in.
const TOOLS = /^(?:node|npm|pnpm|yarn|bun)(?:\.\w+)?$/
mock.module('node:fs/promises', () => ({
  ...native,
  stat: (async (file, options) => {
    if (TOOLS.test(basename(String(file))) && !String(file).startsWith(root)) {
      throw new Error('not here')
    }
    return native.stat(file, options)
  }) as typeof native.stat,
}))
mock.module('electron', () => ({
  ...ELECTRON_EXPORTS,
  app: Object.assign(new EventEmitter(), {
    isPackaged: false,
    getPath: () => root,
    getAppPath: () => root,
    getVersion: () => '0.0.0',
    whenReady: () => new Promise(() => {}),
  }),
}))
for (const key of Object.keys(process.env)) {
  if (key.toUpperCase() === 'PATH' || key === 'GUI_PATH') delete process.env[key]
}
process.env.PATH = folders.there
if (windows) {
  const real = { ...(await import('../../src/main/windows-processes')) }
  mock.module('../../src/main/windows-processes', () => ({
    ...real,
    readRegistryPath: async () => {
      await appendFile(reads, 'x')
      await sleep(Number(await readFile(slow, 'utf8')) * 1000)
      return readFile(path, 'utf8')
    },
  }))
} else {
  process.env.SHELL = join(root, 'shell')
  await writeFile(
    process.env.SHELL,
    `#!/bin/sh
printf x >> '${reads}'
/bin/sleep "$(/bin/cat '${slow}')"
echo 'Update now? [Y/n]'
PATH="$(/bin/cat '${path}')"; export PATH
eval "$2"
`,
    { mode: 0o755 },
  )
}

const { ProjectTab } = await import('../../src/main/tab')
const { getShellEnv, onShellEnvArrived } = await import('../../src/main/shell-env')
const readsDone = async () => (await readFile(reads, 'utf8')).length
const install = (dir: string, tool: string) =>
  writeFile(join(dir, windows ? `${tool}.exe` : tool), '#!/bin/sh\n', { mode: 0o755 })

type Stop = { tool?: string; node?: 'missing' | 'installing' | 'failed'; newer?: object }
/** A tab whose project is stopped as `stop` says, and how often it was started. */
function tabWith(stop: Stop, status = 'exited') {
  const node = stop.node && { status: stop.node, progress: null, error: null, newer: stop.newer }
  const tab = Object.assign(Object.create(ProjectTab.prototype), {
    disposed: false,
    missingTool: stop.tool ?? null,
    starts: 0,
    resources: { generation: 1, stillCurrent: (asked: number) => asked === 1 },
    state: {
      project: projectInfo({ root, devCommand: 'npm run dev' }),
      setup: node ? { apps: null, dependencies: 'ok', env: null, node } : null,
      devServer: { status },
    },
    retryStartup: async () => {
      tab.starts++
      // As a start does: it knows at once, and shows it a moment later.
      tab.missingTool = null
      tab.state.setup = null
      tab.state.devServer = { status: 'starting' }
    },
  })
  return tab
}
let tabs: ReturnType<typeof tabWith>[] = []
// As index.ts: at each return to Gui, and once another environment has come.
const comeBack = () => Promise.all(tabs.map((tab) => tab.lookForPrograms('soon')))
onShellEnvArrived(() => {
  for (const tab of tabs) void tab.lookForPrograms()
})
/** The time a return has to be from the last read for another one. */
const now = performance.now.bind(performance)
let ahead = 0
performance.now = () => now() + ahead
const later = () => {
  ahead += 3100
}

try {
  const env = await getShellEnv()
  const first = await readsDone()
  assert.equal(first, windows ? 0 : 1)
  later()

  // Nothing is missing, or something else is up: a return reads nothing and starts nothing.
  const fine = [
    tabWith({}, 'running'),
    tabWith({}, 'idle'),
    tabWith({}, 'exited'),
    tabWith({ tool: 'pnpm' }, 'starting'),
    tabWith({ node: 'installing' }),
    tabWith({ node: 'failed', newer: { needs: '24', has: '18' } }),
  ]
  const closed = tabWith({ tool: 'pnpm' })
  closed.disposed = true
  const choosing = tabWith({ tool: 'pnpm' })
  choosing.state.setup = { apps: [], dependencies: 'ok', env: null }
  const empty = tabWith({ tool: 'pnpm' })
  empty.state.project = null
  const stopped = tabWith({ tool: 'pnpm' })
  stopped.resources.devServer = { stopAndWait: async () => {} }
  stopped.stillPreview = async () => {}
  stopped.stopDevServer()
  tabs = [...fine, closed, choosing, empty, stopped]
  for (let i = 0; i < 10; i++) await comeBack()
  assert.equal(await readsDone(), first)
  assert.deepEqual(new Set(tabs.map((tab) => tab.starts)), new Set([0]))

  // Installed where Gui looks already: found without a read, and each started once.
  tabs = [tabWith({ tool: 'yarn' }), tabWith({ tool: 'yarn' })]
  await install(folders.there, 'yarn')
  await Promise.all([comeBack(), comeBack()])
  assert.deepEqual(
    tabs.map((tab) => tab.starts),
    [1, 1],
  )
  assert.equal(await readsDone(), first)

  // Still missing: one read, nothing started, and the environment is what it was.
  const before = { ...env }
  tabs = Array.from({ length: 6 }, (_, i) =>
    tabWith(i % 2 ? { tool: 'pnpm' } : { node: 'missing' }),
  )
  tabs.push(tabWith({ node: 'failed' }), tabWith({ tool: 'bun' }))
  for (let i = 0; i < 10; i++) await comeBack()
  assert.equal(await readsDone(), first + 1)
  assert.deepEqual(env, before)
  assert.deepEqual(new Set(tabs.map((tab) => tab.starts)), new Set([0]))

  // Node.js, into a folder of its own, while the shell takes its time; ten returns at once. What
  // still lacks its package manager stays as it is.
  later()
  await install(folders.added, 'node')
  await writeFile(path, [folders.added, folders.there].join(delimiter))
  await writeFile(slow, '1')
  const taken = tabWith({ node: 'missing' })
  tabs.push(taken)
  const returns = Array.from({ length: 10 }, comeBack)
  // Its button is pressed meanwhile: Gui's own is on its way.
  taken.state.setup.node = { status: 'installing', progress: null, error: null }
  await Promise.all(returns)
  await sleep(100)
  assert.equal(await readsDone(), first + 2)
  assert.deepEqual(
    tabs.map((tab) => tab.starts),
    [1, 0, 1, 0, 1, 0, 1, 0, 0],
  )
  assert.equal((await getShellEnv()).PATH?.split(delimiter)[0], folders.added)

  // Try again reads at once, however soon after the last read.
  await writeFile(slow, '0')
  const again = tabWith({ tool: 'bun' })
  tabs = [again]
  const own = join(root, 'own')
  await mkdir(own)
  await install(own, 'bun')
  await writeFile(path, [own, folders.there].join(delimiter))
  await comeBack()
  assert.equal(await readsDone(), first + 2)
  const retry = again.retryStartup
  for (const press of ['restartDevServer', 'installDependencies', 'startDevServer'] as const) {
    let failed = 0
    again.state.devServer = { status: 'exited' }
    again.missingTool = 'bun'
    if (press !== 'restartDevServer')
      await rm(join(own, `bun${windows ? '.exe' : ''}`), { force: true })
    const fails = async () => {
      failed++
      again.retryStartup = retry
    }
    again.retryStartup = fails
    again.setUpAndStart = fails
    const were = await readsDone()
    again.starts = 0
    again[press]()
    for (let i = 0; i < 200 && (await readsDone()) === were; i++) await sleep(20)
    assert.equal(await readsDone(), were + 1, press)
    if (press === 'restartDevServer') {
      for (let i = 0; i < 200 && again.starts === 0; i++) await sleep(20)
      assert.equal(again.starts, 1)
    }
    assert.equal(failed, 1)
    await sleep(300)
  }

  // Closed while its shell was read: another project is in the tab by then.
  await writeFile(slow, '1')
  await install(folders.added, 'npm')
  await rm(join(folders.there, `npm${windows ? '.exe' : ''}`), { force: true })
  const left = tabWith({ tool: 'npm' })
  delete left.state.setup
  later()
  tabs = [left]
  let current = true
  left.resources.stillCurrent = () => current
  // The folder it's in has been on the PATH since: look somewhere new.
  await rm(join(folders.added, `npm${windows ? '.exe' : ''}`))
  const last = join(root, 'last')
  await mkdir(last)
  await install(last, 'npm')
  await writeFile(path, last)
  const returning = comeBack()
  await sleep(300)
  current = false
  await returning
  await sleep(100)
  assert.equal(left.starts, 0)
  assert.ok(!env.PATH?.includes(last))
  console.log('installed program: ok')
} finally {
  await rm(root, { recursive: true, force: true })
}
// Importing the tab starts timers and listeners of the app's own.
process.exit(process.exitCode ?? 0)
