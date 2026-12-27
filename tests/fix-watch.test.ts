import { afterEach, beforeEach, describe, expect, jest, mock, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FixWatch } from '../src/main/fix-watch'
import { ProjectResources } from '../src/main/project-resources'
import { RestartLimit, startSignature } from '../src/main/start-watch'
import type { DevServerState, ProjectInfo } from '../src/shared/types'
import { ELECTRON_EXPORTS } from './electron-stand-in'

// The whole of it: another file's own stand-in may leave out what the tab's modules use.
mock.module('electron', () => ELECTRON_EXPORTS)
const { ProjectTab } = await import('../src/main/tab')

const TEN_MINUTES = 600_000
/** Time passes only as `pass` has it, but the disk takes its own. */
const disk = setImmediate
let root = ''
let watching: { mockRestore(): void } | null = null

beforeEach(() => {
  root = mkdtempSync(join(realpathSync(tmpdir()), 'gui-fix-'))
  writeFileSync(join(root, 'package.json'), '{"scripts":{"dev":"node server.js"}}')
})
afterEach(() => {
  jest.useRealTimers()
  watching?.mockRestore()
  watching = null
  rmSync(root, { recursive: true, force: true })
})

const IDLE: DevServerState = {
  status: 'idle',
  command: null,
  url: null,
  exitCode: null,
  lastLine: '',
  errorLine: '',
  slow: false,
  cameUp: false,
  attached: false,
  alreadyRunning: null,
}

interface Run {
  /** How long the app takes to stop, or to come up */
  ms?: number
  ends?: Partial<DevServerState>
  /** What it writes itself, `at` ms into its start (past `ms`: as it ends) */
  writes?: { at: number; path: string }[]
}

/**
 * A tab whose app has just stopped with an error, on a clock the test moves. What Gui does about
 * it is the real thing; the app is a stand-in that does what `run` says at each start.
 */
async function stoppedApp({
  run = () => ({}),
  project: more = {},
  cause = 'other',
  first = { status: 'exited', exitCode: 1, errorLine: 'first' },
}: {
  run?: (n: number) => Run
  project?: Partial<ProjectInfo>
  cause?: string
  first?: Partial<DevServerState>
} = {}) {
  const project = { root, name: 'app', devCommand: 'npm run dev', appDir: null, ...more }
  const signature = await startSignature(project as ProjectInfo)
  jest.useFakeTimers()
  // The test tells of changes itself: the system would, late, of the files it wrote before.
  watching ??= spyOn(FixWatch.prototype, 'watch' as never).mockImplementation((() => {}) as never)
  const from = Date.now()
  const starts: number[] = []
  const shown: string[] = []
  const said: string[] = []
  const chat = { turnRunning: false, dispose: () => undefined }
  const resources = new ProjectResources({ release() {}, retire() {} })
  /** How many saves came to `startForFix` */
  let asked = 0
  /** Who is still reading the disk: each is out once it's done, or has begun a restart */
  const reading = new Map<object, 'fix' | 'restart' | 'start'>()
  const read = <T>(who: 'fix' | 'restart' | 'start', work: () => Promise<T>) => {
    const key = {}
    reading.set(key, who)
    return work().finally(() => reading.delete(key))
  }
  const timers = new Set<NodeJS.Timeout>()
  const later = (ms: number, act: () => void) => timers.add(setTimeout(act, ms))
  const devServer = {
    state: { ...IDLE },
    failureCause: () => cause,
    update(patch: Partial<DevServerState>) {
      devServer.state = { ...devServer.state, ...patch }
      tab.onDevServer(devServer.state)
    },
    print(line: string) {
      const teller = line.startsWith('You saved') ? 'fix' : 'restart'
      for (const [key, who] of reading) if (who === teller) reading.delete(key)
      said.push(line)
      devServer.update({ lastLine: line, errorLine: '' })
    },
    start() {
      const { ms = 500, ends = {}, writes = [] } = run(starts.push(Date.now() - from))
      devServer.update({ ...IDLE, status: 'starting' })
      for (const { at, path } of writes)
        later(at, () => (path === '.env' ? writeEnv() : save(path)))
      const end = { status: 'exited', exitCode: 1, errorLine: `failed ${starts.length}` } as const
      later(ms, () => devServer.update({ ...end, ...ends }))
    },
    async stopAndWait() {
      for (const timer of timers) clearTimeout(timer)
      if (devServer.state.status !== 'exited') devServer.update({ ...IDLE })
    },
    dispose: () => undefined,
  }
  const tab = Object.assign(Object.create(ProjectTab.prototype), {
    state: {
      project,
      devServer: devServer.state,
      setup: null,
      preview: { visible: false, url: null },
    },
    resources,
    mending: null,
    retrying: null,
    settingUp: null,
    heldExit: null,
    startedSignature: signature,
    restartLimit: new RestartLimit(),
    sendPhoneUrl() {},
    dropAppLoad() {},
    early: { drop() {} },
    endLostSelecting() {},
    countStartFailure() {},
    patchPreview() {},
    patchSetup() {},
    appPageShown: () => false,
    async loadPreview() {},
    standIn: { opened: () => {} },
    presence: { outsideActive: false },
    problems: { clearServer() {} },
    patch(patch: { devServer?: DevServerState }) {
      Object.assign(this.state, patch)
      const { status, errorLine } = this.state.devServer
      const now = `${status} ${errorLine}`.trim()
      if (now !== shown.at(-1)) shown.push(now)
    },
    // Reading the project and getting it going again (`setUpAndStart`), which takes a moment.
    async restartFromTop() {
      if (devServer.state.status === 'exited') devServer.update({ ...IDLE })
      await devServer.stopAndWait()
      await new Promise<void>((resolve) => later(50, resolve))
      await tab.setUp()
    },
    async setUp() {
      tab.startedSignature = await read('start', () => startSignature(tab.state.project))
      devServer.start()
    },
    startForFix(startFile: boolean) {
      const start = Reflect.get(ProjectTab.prototype, 'startForFix')
      asked++
      return read('fix', () => start.call(tab, startFile))
    },
  })
  resources.devServer = devServer as never
  resources.chat = chat as never
  const save = (path: string) => resources.fixWatch?.changed(path)
  /** Writes the project's .env, which StartWatch and FixWatch both hear of. */
  let due: NodeJS.Timeout | undefined
  const look = (ms = 1000) => {
    clearTimeout(due)
    due = setTimeout(() => void read('restart', () => tab.restartForChanges()), ms)
  }
  let written = ''
  const writeEnv = () => {
    written += 'A=1\n'
    writeFileSync(join(root, '.env'), written)
    save('.env')
    look()
  }
  resources.startWatch = { close: () => clearTimeout(due), schedule: look } as never
  /** Moves the clock, and lets what waits on it run. */
  const pass = async (ms: number, step = 50) => {
    for (let left = ms; left > 0; left -= step) {
      jest.advanceTimersByTime(Math.min(step, left))
      // One more after the last has read: it goes on from there first.
      do await new Promise((resolve) => disk(resolve))
      while (reading.size > 0)
      await new Promise((resolve) => disk(resolve))
    }
  }
  devServer.update(first)
  return {
    tab,
    devServer,
    resources,
    chat,
    starts,
    shown,
    said,
    save,
    writeEnv,
    pass,
    asked: () => asked,
  }
}

/** Past the moment in which a change may be the app's own. */
const QUIET = 1100

describe('what starts a stopped app again', () => {
  test('a save does, once, within a moment, and its failure stays shown until it runs', async () => {
    const app = await stoppedApp({
      run: (n) =>
        n < 3 ? { ms: 500 } : { ends: { status: 'running', url: 'http://localhost:1/' } },
    })
    await app.pass(QUIET)
    for (const path of ['server.js', 'server.js', 'src/db/words.ts']) app.save(path)
    await app.pass(400)
    expect(app.starts).toHaveLength(1)
    await app.pass(QUIET)
    app.save('src/app.vue')
    await app.pass(QUIET * 2)
    expect(app.starts).toHaveLength(2)
    expect(app.shown).toEqual(['exited first', 'exited failed 1', 'exited failed 2'])
    app.save('server.js')
    await app.pass(QUIET * 2)
    expect(app.shown.at(-1)).toStartWith('running')
    expect(app.shown).toHaveLength(4)
    // It runs: what's saved now is its own dev server's to notice.
    app.save('server.js')
    await app.pass(5000)
    expect(app.starts).toHaveLength(3)
  })

  test('only files someone edits do', async () => {
    const app = await stoppedApp()
    await app.pass(QUIET)
    for (const path of [
      'node_modules/vite/index.js',
      'apps/web/node_modules/vite/package.json',
      '.next/server/app.js',
      '.git/config.yml',
      'src/.cache/x.ts',
      '.eslintrc.json',
      '.env.example',
      'npm-debug.log',
      'dev.sqlite',
      'shot.png',
      'vite.config.js.timestamp-1766770000000-a1b2c3.mjs',
      'Makefile',
    ])
      app.save(path)
    await app.pass(5000)
    expect(app.starts).toEqual([])
    for (const path of ['.env', '.env.local', 'vite.config.ts', 'apps/web/.env', 'src\\a.py']) {
      const before = app.starts.length
      app.save(path)
      await app.pass(12_000)
      expect(app.starts).toHaveLength(before + 1)
    }
  })

  test('a save while it starts and fails is not lost', async () => {
    const app = await stoppedApp({ run: () => ({ ms: 2000 }) })
    await app.pass(QUIET)
    app.save('server.js')
    await app.pass(1000)
    expect(app.starts).toHaveLength(1)
    app.save('server.js')
    await app.pass(3000)
    expect(app.starts).toHaveLength(2)
    await app.pass(TEN_MINUTES)
    expect(app.starts).toHaveLength(2)
  })
})

describe('what never does', () => {
  const never = async (options: Parameters<typeof stoppedApp>[0]) => {
    const app = await stoppedApp(options)
    await app.pass(QUIET)
    app.save('server.js')
    app.save('.env')
    await app.pass(5000)
    expect(app.starts).toEqual([])
    expect(app.resources.fixWatch).toBeNull()
  }
  const failed = { status: 'exited', exitCode: 1 } as const

  test('an app that ended without an error', () => never({ first: { ...failed, exitCode: 0 } }))
  test('one ended from outside, by a signal', async () => {
    for (const exitCode of [130, 137, 143]) await never({ first: { ...failed, exitCode } })
  })
  test('one that could not be run at all', () => never({ first: { ...failed, exitCode: null } }))
  test('one whose program is not there', () => never({ cause: 'tool_missing' }))
  test('one that runs outside Gui', async () => {
    await never({ first: { ...failed, attached: true } })
    await never({ first: { ...failed, alreadyRunning: { url: 'http://x', canStop: true } } })
  })
  test('an Expo app', () => never({ project: { expo: {} } as Partial<ProjectInfo> }))

  test('one the user stopped, also while it starts for a save', async () => {
    const app = await stoppedApp({ run: () => ({ ms: 5000 }) })
    await app.pass(QUIET)
    app.save('server.js')
    await app.pass(1000)
    app.save('server.js')
    await app.devServer.stopAndWait()
    expect(Reflect.get(app.resources.fixWatch ?? {}, 'watching')).toBeNull()
    app.save('server.js')
    await app.pass(20_000)
    app.save('server.js')
    await app.pass(20_000)
    expect(app.starts).toHaveLength(1)
    expect(app.shown.at(-1)).toBe('idle')
  })

  test('a closed project', async () => {
    const app = await stoppedApp()
    await app.pass(QUIET)
    app.save('server.js')
    const { fixWatch } = app.resources
    void app.resources.dispose()
    expect(jest.getTimerCount()).toBe(0)
    fixWatch?.changed('server.js')
    await app.pass(5000)
    expect(app.starts).toEqual([])
  })

  test('a project closed while Gui reads what the app starts from', async () => {
    const app = await stoppedApp()
    await app.pass(QUIET)
    app.save('.env')
    jest.advanceTimersByTime(300)
    expect(app.asked()).toBe(1)
    void app.resources.dispose()
    // The tab has another project by now, whose app stopped too.
    app.tab.resources = new ProjectResources({ release() {}, retire() {} })
    app.tab.resources.devServer = app.devServer
    await app.pass(5000)
    expect(app.starts).toEqual([])
  })

  test('an app that something else started meanwhile, or a monorepo asking which one', async () => {
    const app = await stoppedApp({ run: () => ({ ms: 5000 }) })
    await app.pass(QUIET)
    app.save('.env')
    jest.advanceTimersByTime(300)
    app.devServer.start()
    await app.pass(4000)
    expect(app.starts).toHaveLength(1)
    jest.useRealTimers()

    const asking = await stoppedApp()
    await asking.pass(QUIET)
    asking.tab.state.setup = { apps: [] }
    asking.save('server.js')
    await asking.pass(5000)
    expect(asking.starts).toEqual([])
  })
})

describe('how often', () => {
  test('an app that writes files of its own at every start is left alone after a few', async () => {
    const own = ['state.json', 'src/routes.gen.ts', 'package-lock.json', 'vite.config.js']
    // Its .env too, which StartWatch restarts it for: four times at most (RestartLimit).
    for (const [files, most] of [
      [own, 3],
      [[...own, '.env'], 5],
    ] as const) {
      // As it starts, as it ends, and a moment after.
      for (const at of [100, 500, 1300]) {
        const app = await stoppedApp({
          run: () => ({ ms: 500, writes: files.map((path) => ({ at, path })) }),
        })
        await app.pass(QUIET)
        app.save('server.js')
        await app.pass(TEN_MINUTES)
        expect(app.starts).toHaveLength(most)
        // The user's own next save starts it all the same.
        app.save('server.js')
        await app.pass(500)
        expect(app.starts).toHaveLength(most + 1)
        jest.useRealTimers()
      }
    }
  })

  test('one that comes up, writes, and stops is not started for ever either', async () => {
    const app = await stoppedApp({ run: () => ({ ms: 300, ends: { status: 'running' } }) })
    await app.pass(QUIET)
    app.save('server.js')
    for (let i = 0; i < 100; i++) {
      await app.pass(2000)
      if (app.devServer.state.status !== 'running') continue
      app.save('state.json')
      app.devServer.update({ status: 'exited', exitCode: 1 })
      app.save('state.json')
    }
    expect(app.starts).toHaveLength(3)
  })

  test('a save every 2 s for ten minutes: at once at first, then every 10 s, and the last counts', async () => {
    const app = await stoppedApp({ run: () => ({ ms: 700 }) })
    await app.pass(QUIET)
    for (let i = 0; i < TEN_MINUTES / 2000; i++) {
      app.save('server.js')
      await app.pass(2000)
    }
    expect(app.starts.filter((at) => at < 10_000).length).toBeGreaterThanOrEqual(4)
    expect(app.starts.length).toBeGreaterThan(40)
    expect(app.starts.length).toBeLessThan(65)
    const before = app.starts.length
    app.save('server.js')
    await app.pass(11_000)
    expect(app.starts).toHaveLength(before + 1)
    // After a calm minute it's all as at the start.
    await app.pass(60_000)
    for (let i = 2; i < 5; i++) {
      app.save('server.js')
      await app.pass(400)
      expect(app.starts).toHaveLength(before + i)
      await app.pass(2000)
    }
  })
})

describe('with everything else that starts the app', () => {
  test('what restarts it already is left to that; what does not, isn’t', async () => {
    const app = await stoppedApp()
    await app.pass(QUIET)
    // Express and the like: StartWatch restarts them for this one.
    writeFileSync(join(root, '.env'), 'A=1')
    app.save('.env')
    await app.pass(5000)
    expect(app.starts).toEqual([])
    // A save of its own afterwards still counts.
    app.save('server.js')
    await app.pass(QUIET * 2)
    expect(app.starts).toHaveLength(1)
    // "type" isn't among what StartWatch looks at.
    app.tab.startedSignature = await startSignature(app.tab.state.project)
    writeFileSync(
      join(root, 'package.json'),
      '{"type":"module","scripts":{"dev":"node server.js"}}',
    )
    app.save('package.json')
    await app.pass(QUIET)
    expect(app.starts).toHaveLength(2)
  })

  test('one save starts it once, whoever sees it', async () => {
    const app = await stoppedApp()
    await app.pass(QUIET)
    app.writeEnv()
    await app.pass(10_000)
    expect(app.starts).toHaveLength(1)
    // Two files at once, one for each of them.
    app.writeEnv()
    app.save('server.js')
    await app.pass(10_000)
    expect(app.starts).toHaveLength(2)
    expect(app.said.filter((line) => line.includes('setup changed'))).toHaveLength(2)
    expect(app.said).toHaveLength(2)
    app.save('server.js')
    await app.pass(800)
    app.writeEnv()
    app.save('server.js')
    await app.pass(10_000)
    expect(app.starts).toHaveLength(4)
  })

  test('a package.json further down is a file like any other', async () => {
    const app = await stoppedApp()
    await app.pass(QUIET)
    app.tab.startedSignature = 'other'
    app.save('packages/ui/package.json')
    await app.pass(400)
    expect(app.starts).toHaveLength(1)
  })

  test('a start by anyone else sees what was saved: no second one for it', async () => {
    const app = await stoppedApp({ run: () => ({ ms: 2000 }) })
    await app.pass(QUIET)
    app.save('server.js')
    await app.pass(200)
    void app.tab.retryStartup()
    await app.pass(10_000)
    expect(app.starts).toHaveLength(1)
    expect(app.shown).toEqual(['exited first', 'idle', 'starting', 'exited failed 1'])
    // One while that start goes on does get its own.
    app.save('server.js')
    await app.pass(200)
    void app.tab.retryStartup()
    await app.pass(1000)
    app.save('server.js')
    await app.pass(10_000)
    expect(app.starts).toHaveLength(3)
  })

  test('Restart while it starts for a save shows that it does', async () => {
    const app = await stoppedApp({ run: () => ({ ms: 5000 }) })
    await app.pass(QUIET)
    app.save('server.js')
    await app.pass(1000)
    expect(app.shown).toEqual(['exited first'])
    void app.tab.retryStartup()
    await app.pass(200)
    expect(app.shown).toContain('starting')
    jest.useRealTimers()

    // Also before its command runs.
    const early = await stoppedApp()
    await early.pass(QUIET)
    early.save('server.js')
    await early.pass(300)
    expect(early.shown).toEqual(['exited first'])
    void early.tab.retryStartup()
    expect(early.shown).toEqual(['exited first', 'idle'])
    await early.pass(2000)
    expect(early.starts).toHaveLength(1)
  })

  test('a package.json half written while it starts holds back the restart for it', async () => {
    const app = await stoppedApp({ run: () => ({ ms: 5000 }) })
    app.tab.startedBroken = false
    await app.pass(QUIET)
    app.save('server.js')
    await app.pass(1000)
    writeFileSync(join(root, 'package.json'), '{"scripts":')
    app.writeEnv()
    await app.pass(3000)
    expect(app.starts).toHaveLength(1)
  })

  test('an install it needs shows as one, not as the failure before', async () => {
    const app = await stoppedApp()
    const install = Reflect.get(ProjectTab.prototype, 'install')
    app.tab.setUp = async () => {
      void install.call(app.tab, app.devServer, app.tab.state.project, [])
      await new Promise(() => undefined)
    }
    await app.pass(QUIET)
    app.save('server.js')
    await app.pass(400)
    expect(app.shown).toEqual(['exited first', 'idle'])
    // Nor are its files heard of, one by one.
    expect(Reflect.get(app.resources.fixWatch ?? {}, 'watching')).toBeNull()
  })

  test('a slow start is shown as one', async () => {
    const app = await stoppedApp({ run: () => ({ ms: 60_000 }) })
    await app.pass(QUIET)
    app.save('server.js')
    await app.pass(1000)
    app.devServer.update({ slow: true })
    expect(app.shown).toEqual(['exited first', 'starting'])
  })

  test('an agent’s turn is waited for', async () => {
    const app = await stoppedApp()
    await app.pass(QUIET)
    app.chat.turnRunning = true
    app.save('server.js')
    await app.pass(60_000)
    expect(app.starts).toEqual([])
    app.chat.turnRunning = false
    app.resources.fixWatch?.look()
    await app.pass(400)
    expect(app.starts).toHaveLength(1)
  })

  test('a start that waits for the user’s yes shows that, and nothing goes on watching', async () => {
    const app = await stoppedApp()
    app.tab.setUp = async () => undefined
    await app.pass(QUIET)
    app.save('server.js')
    await app.pass(1000)
    expect(app.shown).toEqual(['exited first', 'idle'])
    app.save('server.js')
    await app.pass(60_000)
    expect(app.asked()).toBe(1)
  })
})

test('the project’s files are watched, also the hidden ones the app starts from', async () => {
  const app = join(root, 'apps', 'web')
  mkdirSync(join(app, 'src'), { recursive: true })
  let told: ((startFile: boolean) => void) | null = null
  const fix = new FixWatch((startFile) => told?.(startFile))
  fix.stopped(root, [root, app])
  const files: [string, boolean][] = [
    [join(root, '.env'), true],
    [join(app, 'vite.config.ts'), true],
  ]
  if (process.platform !== 'linux') files.push([join(app, 'src', 'words.ts'), false])
  // The system takes a moment to begin watching.
  await new Promise((resolve) => setTimeout(resolve, 1200))
  for (const [path, startFile] of files) {
    const saved = new Promise<boolean>((resolve) => {
      told = resolve
    })
    writeFileSync(path, `${Date.now()}`)
    expect(await saved).toBe(startFile)
    fix.forget()
  }
  fix.close()
})
