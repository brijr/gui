import { afterAll, afterEach, beforeEach, expect, jest, mock, spyOn, test } from 'bun:test'
import * as expo from '../src/main/expo-server'
import * as ports from '../src/main/ports'
import * as processes from '../src/main/process'
import * as shellEnv from '../src/main/shell-env'
import * as platform from '../src/shared/platform'

/*
 * The end of a dev server or an install on Windows, on any computer: node-pty and taskkill are
 * stand-ins. As on Windows, a PTY's exit is told (`tell`) long after its processes are gone
 * (`alive`), and the clock stands still, so nothing here is over because time went by.
 */
const real = {
  expo: { ...expo },
  ports: { ...ports },
  processes: { ...processes },
  shellEnv: { ...shellEnv },
  platform: { ...platform },
}
let driven = false

class FakePty {
  private exits: ((exit: { exitCode: number }) => void)[] = []
  private data: ((chunk: string) => void)[] = []
  readonly _agent: { _exitCode?: number } = {}
  constructor(readonly pid: number) {}
  onExit(handler: (exit: { exitCode: number }) => void) {
    this.exits.push(handler)
  }
  onData(handler: (chunk: string) => void) {
    this.data.push(handler)
  }
  print(chunk: string) {
    for (const handler of this.data) handler(chunk)
  }
  /** Its program ended, which node-pty knows and doesn't say yet. */
  leave(exitCode: number) {
    this._agent._exitCode = exitCode
    alive.delete(this.pid)
  }
  /** node-pty's own word that it ended. */
  tell(exitCode: number) {
    for (const handler of this.exits) handler({ exitCode })
  }
}

let ptys: FakePty[] = []
/** Processes still there: each PTY's shell, and the server it runs (pid + 1). */
let alive = new Set<number>()
/** What a taskkill does: says which processes it ended, or null when it failed. */
let taskkill: (pid: number) => number[] | null
let killed: number[] = []
let released = 0

const setWindows = (IS_WINDOWS: boolean) =>
  mock.module('../src/shared/platform', () => ({ ...real.platform, IS_WINDOWS }))

mock.module('../src/main/process', () => ({
  ...real.processes,
  spawnPty: (...args: Parameters<typeof processes.spawnPty>) => {
    if (!driven) return real.processes.spawnPty(...args)
    const pty = new FakePty(1_000_000 + ptys.length * 10)
    ptys.push(pty)
    alive.add(pty.pid).add(pty.pid + 1)
    return pty
  },
  killProcessTree: async (pid: number) => {
    if (!driven) return real.processes.killProcessTree(pid)
    killed.push(pid)
    return taskkill(pid)
  },
  execFile: (...args: unknown[]) => {
    if (!driven) return (real.processes.execFile as (...a: unknown[]) => unknown)(...args)
    ;(args.at(-1) as (error: null, out: string) => void)(null, '')
  },
}))
mock.module('../src/main/shell-env', () => ({
  ...real.shellEnv,
  getShellEnv: async () => (driven ? { PATH: '' } : real.shellEnv.getShellEnv()),
}))
mock.module('../src/main/ports', () => ({
  ...real.ports,
  listenersOf: async (pid: number) => (driven ? [] : real.ports.listenersOf(pid)),
}))
mock.module('../src/main/expo-server', () => ({
  ...real.expo,
  takeExpoPort: async () =>
    driven ? { port: 8081, release: () => released++ } : real.expo.takeExpoPort(),
  expoServerAt: async (...args: Parameters<typeof expo.expoServerAt>) =>
    driven ? false : real.expo.expoServerAt(...args),
}))
const { DevServer } = await import('../src/main/dev-server')

const kill = process.kill.bind(process)
const processKill = spyOn(process, 'kill')
const settled = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve()
}
/** Lets the 20 ms looks at what's still there go by. */
const wait = async (ms: number) => {
  for (let gone = 0; gone < ms; gone += 20) {
    jest.advanceTimersByTime(20)
    await settled()
  }
}
const pty = (index: number) => {
  const found = ptys[index]
  if (!found) throw new Error(`no PTY ${index}`)
  return found
}
const count = (text: string, part: string) => text.split(part).length - 1

let servers: InstanceType<typeof DevServer>[] = []
function devServer() {
  const server = new DevServer('/project')
  servers.push(server)
  const changes: string[] = []
  server.on('change', (state) => changes.push(state.status))
  return { server, changes }
}
async function running() {
  const made = devServer()
  await made.server.start('npm run dev')
  made.changes.length = 0
  return made
}

beforeEach(() => {
  setWindows(true)
  driven = true
  ptys = []
  alive = new Set()
  killed = []
  released = 0
  servers = []
  taskkill = (pid) => {
    alive.delete(pid)
    alive.delete(pid + 1)
    return [pid, pid + 1]
  }
  processKill.mockImplementation((pid, signal) => {
    if (Math.abs(pid) < 1_000_000) return kill(pid, signal)
    if (!alive.has(Math.abs(pid))) throw new Error('ESRCH')
    return true
  })
  jest.useFakeTimers()
})
afterEach(async () => {
  for (const server of servers) void server.dispose()
  await settled()
  jest.useRealTimers()
  driven = false
  processKill.mockImplementation(kill)
  setWindows(real.platform.IS_WINDOWS)
})
afterAll(() => {
  processKill.mockRestore()
  mock.module('../src/main/process', () => real.processes)
  mock.module('../src/main/shell-env', () => real.shellEnv)
  mock.module('../src/main/ports', () => real.ports)
  mock.module('../src/main/expo-server', () => real.expo)
  mock.module('../src/shared/platform', () => real.platform)
})

test('a stopped server is over once its processes are gone, and what node-pty says later changes nothing', async () => {
  const { server, changes } = await running()
  let over = false
  void server.stopAndWait().then(() => {
    over = true
    // Whoever waits for the end finds it handled.
    expect(server.state.status).toBe('idle')
    expect(server.logs()).toContain('Stopped')
  })
  await settled()
  expect(over).toBe(true)
  expect(changes).toEqual(['idle'])

  const log = server.logs()
  pty(0).print('script "dev" exited with code 1\r\n')
  pty(0).tell(1)
  await settled()
  expect(server.logs()).toBe(log)
  expect(changes).toEqual(['idle'])
})

test('a new run is not touched by the exit of the one before', async () => {
  const { server } = await running()
  await server.stopAndWait()
  await server.start('npm run dev')
  const log = server.logs()
  pty(0).print('late\r\n')
  pty(0).tell(1)
  await settled()
  expect(server.state.status).toBe('starting')
  expect(server.logs()).toBe(log)

  // It still has its own end.
  pty(1).tell(3)
  expect(server.state).toMatchObject({ status: 'exited', exitCode: 3 })
  expect(count(server.logs(), 'exited with code')).toBe(1)
})

test('a server still closing holds its port, so the stop waits for it too', async () => {
  const { server } = await running()
  taskkill = (pid) => {
    alive.delete(pid)
    return [pid, pid + 1]
  }
  let over = false
  void server.stopAndWait().then(() => {
    over = true
  })
  await wait(100)
  expect(over).toBe(false)
  expect(server.state.status).not.toBe('idle')

  alive.delete(pty(0).pid + 1)
  await wait(20)
  expect(over).toBe(true)
  expect(server.state.status).toBe('idle')
})

for (const [what, broken] of [
  ['taskkill fails', () => null],
  ['the process stays', (pid: number) => [pid]],
] as const) {
  test(`when ${what}, the stop waits for node-pty as before`, async () => {
    const { server, changes } = await running()
    taskkill = broken
    if (what === 'taskkill fails') alive.clear()
    let over = false
    void server.stopAndWait().then(() => {
      over = true
    })
    await wait(3000)
    expect(over).toBe(false)
    expect(changes).toEqual([])
    pty(0).tell(1)
    await settled()
    expect(over).toBe(true)
    expect(changes).toEqual(['idle'])
  })
}

test('stopped twice, it ends once', async () => {
  const { server, changes } = await running()
  await Promise.all([server.stopAndWait(), server.stopAndWait()])
  await server.stopAndWait()
  pty(0).tell(1)
  expect(changes).toEqual(['idle'])
  expect(count(server.logs(), 'Stopped')).toBe(1)
})

test('node-pty may still say so first', async () => {
  const { server, changes } = await running()
  taskkill = (pid) => {
    pty(0).tell(1)
    alive.clear()
    return [pid]
  }
  await server.stopAndWait()
  expect(changes).toEqual(['idle'])
  expect(count(server.logs(), 'Stopped')).toBe(1)
})

test('a stopped install resolves at once, and the server can start', async () => {
  const { server } = devServer()
  const install = server.runTask('npm install', '/project')
  await settled()
  await server.stopAndWait()
  expect(await install).toBeNull()
  await server.start('npm run dev')
  pty(0).tell(1)
  expect(server.state.status).toBe('starting')
  expect(count(server.logs(), 'Stopped')).toBe(1)
})

test('an install that ran too long is stopped and says so', async () => {
  const { server } = devServer()
  const install = server.runTask('npm install', '/project', 1000)
  await settled()
  await wait(1000)
  expect(await install).toBe('timeout')
  expect(server.logs()).not.toContain('Stopped')
})

test("an Expo app's port is given back once", async () => {
  const { server } = devServer()
  await server.start('expo start', null, { portArg: ' --port', port: null } as never)
  expect(ptys).toHaveLength(1)
  await server.stopAndWait()
  expect(released).toBe(1)
  pty(0).tell(1)
  expect(released).toBe(1)
})

test('closing the project while its server stops ends both', async () => {
  const { server, changes } = await running()
  const stop = server.stopAndWait()
  await server.dispose()
  await stop
  pty(0).tell(1)
  expect(changes).toEqual([])
  expect(alive.size).toBe(0)
})

/** An install under way, and what it came to once it's over. */
async function installing() {
  const { server } = devServer()
  let result: number | string | null | undefined
  void server.runTask('npm install', '/project').then((value) => {
    result = value
  })
  await settled()
  return { server, result: () => result }
}

test('an install that worked is over once its output is quiet', async () => {
  const { server, result } = await installing()
  await wait(5000)
  expect(result()).toBeUndefined()

  pty(0).leave(0)
  pty(0).print('added 1 package\r\n')
  await wait(1000)
  expect(result()).toBe(0)
  const log = server.logs()
  expect(log.indexOf('exited with code 0')).toBeGreaterThan(log.indexOf('added 1 package'))

  pty(0).tell(0)
  await settled()
  expect(server.logs()).toBe(log)
})

test('output that keeps coming after an install ended is waited for', async () => {
  const { result } = await installing()
  pty(0).leave(0)
  for (let i = 0; i < 20; i++) {
    pty(0).print(`line ${i}\r\n`)
    await wait(160)
    expect(result()).toBeUndefined()
  }
  await wait(1000)
  expect(result()).toBe(0)
})

test('Gui being held up does not count as quiet', async () => {
  const { result } = await installing()
  pty(0).leave(0)
  // Ten seconds pass, but only one look comes of it, and then what was waiting is read.
  await wait(20)
  jest.setSystemTime(Date.now() + 10_000)
  await wait(40)
  expect(result()).toBeUndefined()
  pty(0).print('added 1 package\r\n')
  await wait(160)
  expect(result()).toBeUndefined()
})

test('output later still is kept in the log, and is not the new server’s', async () => {
  const { server, result } = await installing()
  pty(0).leave(0)
  await wait(1000)
  expect(result()).toBe(0)
  await server.start('npm run dev')
  const { lastLine } = server.state
  pty(0).print('found 0 vulnerabilities\r\n')
  await wait(200)
  expect(count(server.logs(), 'found 0 vulnerabilities')).toBe(1)
  expect(server.state).toMatchObject({ status: 'starting', lastLine })
})

test('a failed install waits for node-pty, so its error is never cut off', async () => {
  const { server, result } = await installing()
  pty(0).leave(1)
  await wait(900)
  expect(result()).toBeUndefined()
  pty(0).print('npm error 404 Not Found\r\n')
  await wait(900)
  expect(result()).toBeUndefined()
  pty(0).tell(1)
  await settled()
  expect(result()).toBe(1)
  expect(server.state.errorLine).toContain('404 Not Found')
})

test('a crash is still told with its code, by node-pty', async () => {
  const { server } = await running()
  alive.clear()
  pty(0).leave(7)
  await wait(900)
  expect(server.state.status).toBe('starting')
  pty(0).tell(7)
  expect(server.state).toMatchObject({ status: 'exited', exitCode: 7 })
  expect(killed).toEqual([])
})

test('on a Mac and Linux the exit is what ends a stop', async () => {
  setWindows(false)
  const { server, changes } = await running()
  alive.clear()
  let over = false
  void server.stopAndWait().then(() => {
    over = true
  })
  await wait(200)
  expect(over).toBe(false)
  expect(changes).toEqual([])
  pty(0).tell(0)
  await settled()
  expect(over).toBe(true)
  expect(changes).toEqual(['idle'])
  expect(killed).toEqual([])
})

test('what taskkill ended, in any language', () => {
  const { endedPids } = processes
  const english =
    'SUCCESS: The process with PID 5120 (child process of PID 912) has been terminated.\r\n' +
    'SUCCESS: The process with PID 912 (child process of PID 44) has been terminated.\r\n'
  expect(endedPids(english, 44)).toEqual([5120, 912])
  const german =
    'ERFOLGREICH: Der Prozess mit PID 5120 (untergeordneter Prozess von PID 912) wurde beendet.\r\n'
  expect(endedPids(german, 44)).toEqual([5120, 912])
  expect(endedPids('', 44)).toEqual([])
})
