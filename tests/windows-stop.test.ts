import { afterAll, afterEach, beforeEach, expect, jest, mock, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
  private exits: ((exit: { exitCode: number; signal?: number }) => void)[] = []
  private data: ((chunk: string) => void)[] = []
  constructor(
    readonly pid: number,
    readonly commandLine: string,
  ) {}
  onExit(handler: (exit: { exitCode: number; signal?: number }) => void) {
    this.exits.push(handler)
  }
  onData(handler: (chunk: string) => void) {
    this.data.push(handler)
    return { dispose: () => void this.data.splice(this.data.indexOf(handler), 1) }
  }
  print(chunk: string) {
    for (const handler of [...this.data]) handler(chunk)
  }
  /** node-pty's own word that it ended. */
  tell(exitCode: number, signal?: number) {
    for (const handler of this.exits) handler({ exitCode, signal })
  }
}

let ptys: FakePty[] = []
/** Processes still there: each PTY's shell, and the server it runs (pid + 1). */
let alive = new Set<number>()
/** What a taskkill does: says which processes it ended, or null when it failed. */
let taskkill: (pid: number) => number[] | null
let killed: number[] = []
let released = 0
/** Times what finds a server's address was told to get ready. */
let expected = 0

const setWindows = (IS_WINDOWS: boolean) =>
  mock.module('../src/shared/platform', () => ({ ...real.platform, IS_WINDOWS }))

mock.module('../src/main/process', () => ({
  ...real.processes,
  spawnPty: (...args: Parameters<typeof processes.spawnPty>) => {
    if (!driven) return real.processes.spawnPty(...args)
    const pty = new FakePty(1_000_000 + ptys.length * 10, String(args[1]))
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
  expectListeners: () => (driven ? expected++ : real.ports.expectListeners()),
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
  expected = 0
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

test("what finds the app's address gets ready during the install, not after it", async () => {
  const { server, result } = await installing()
  expect(result()).toBeUndefined()
  expect(expected).toBe(1)
  await server.stopAndWait()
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
async function installing(command = 'npm install') {
  const { server } = devServer()
  let result: number | string | null | undefined
  void server.runTask(command, '/project').then((value) => {
    result = value
  })
  await settled()
  return { server, result: () => result }
}

/** What the end of the command line sets, as Windows sends it. */
const WORKED = '\u001b]0;gui-command-worked\u0007'

test('an install that worked is over as soon as it says so', async () => {
  const { server, result } = await installing()
  expect(pty(0).commandLine).toBe('/d /s /c "call npm install && title gui-command-worked"')
  expect(server.logs()).toContain('$ npm install\u001b')
  pty(0).print('added 1 package\r\n')
  await wait(5000)
  expect(result()).toBeUndefined()

  pty(0).print(`found 0 vulnerabilities\r\n${WORKED}`)
  await settled()
  expect(result()).toBe(0)
  const log = server.logs()
  expect(log.indexOf('exited with code 0')).toBeGreaterThan(log.indexOf('found 0 vuln'))

  await server.start('npm run dev')
  const { state } = server
  pty(0).tell(0)
  await settled()
  expect(server.state).toEqual(state)
  expect(count(server.logs(), 'exited with code')).toBe(1)
})

for (const [how, chunks] of [
  ['in pieces', ['\u001b]0;gui-comm', 'and-wor', 'ked', '\u0007']],
  ['ended the other way', ['\u001b]0;gui-command-worked\u001b', '\\']],
  ['from Gui run as administrator', ['\u001b]0;Administrator: gui-command-worked\u0007']],
] as const) {
  test(`an install says so ${how}`, async () => {
    const { result } = await installing()
    for (const chunk of chunks) {
      expect(result()).toBeUndefined()
      pty(0).print(chunk)
      await settled()
    }
    expect(result()).toBe(0)
  })
}

test('the command line itself, printed or as a title, does not end an install', async () => {
  const { result } = await installing()
  pty(0).print(`${pty(0).commandLine}\r\n\u001b]0;cmd ${pty(0).commandLine}\u0007`)
  await settled()
  expect(result()).toBeUndefined()
})

test('an install that never says so ends with node-pty', async () => {
  const { result } = await installing()
  pty(0).print('added 1 package\r\n')
  pty(0).tell(0)
  await settled()
  expect(result()).toBe(0)
})

for (const command of [
  '"C:\\my tools\\npm" install',
  'npm install %WHAT%',
  'npm install a^b',
  'npm install & npm test',
  'npm install || npm ci',
  '(npm install)',
  'if exist package.json npm install',
  'npm install\necho',
]) {
  test(`${command} runs as it is, since \`call\` could read it differently`, async () => {
    const { result } = await installing(command)
    expect(pty(0).commandLine).toBe(`/d /s /c "${command}"`)
    pty(0).tell(3)
    await settled()
    expect(result()).toBe(3)
  })
}

// The real cmd.exe, with the command line Gui gives it. (`echo` for `title`, which only a
// terminal shows.)
test.skipIf(process.platform !== 'win32')(
  'no launcher that failed says it worked, however it ends',
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gui-launchers-'))
    const { execFileSync } = real.processes
    const run = async (name: string, text: string) => {
      writeFileSync(join(dir, `${name}.cmd`), text.replaceAll('\n', '\r\n'))
      await installing(`${name} install`)
      const line = pty(ptys.length - 1).commandLine.replace('&& title ', '&& echo ')
      const env = { ...process.env, PATH: `${dir};${process.env.PATH}` }
      const options = { cwd: dir, env, encoding: 'utf8', windowsVerbatimArguments: true } as const
      try {
        const out = execFileSync(process.env.ComSpec ?? 'cmd.exe', [line], options)
        return { code: 0, worked: String(out).includes('gui-command-worked') }
      } catch (error) {
        const { status, stdout } = error as { status: number; stdout: string }
        return { code: status, worked: String(stdout).includes('gui-command-worked') }
      }
    }
    try {
      for (const code of [0, 3]) {
        const said = { code, worked: code === 0 }
        const program = `@echo off\ncmd /d /c exit ${code}\n`
        expect(await run('literal', `@exit /b ${code}\n`)).toEqual(said)
        expect(await run('errorlevel', `${program}exit /b %errorlevel%\n`)).toEqual(said)
        expect(await run('block', `@if 1==1 (\n@exit /b ${code}\n)\n`)).toEqual(said)
        // It closes the cmd.exe before the title: node-pty tells it, a second later.
        expect(await run('leaves', `@exit ${code}\n`)).toEqual({ code, worked: false })
        expect(await run('eof', `${program}goto :eof\n`)).toEqual(said)
        // As corepack and pnpm write yarn.cmd and pnpm.cmd.
        const branch = `@if exist nothing (\n  echo no\n) else (\n  @setlocal\n  cmd /d /c exit ${code}\n)\n`
        expect(await run('branch', branch)).toEqual(said)
        // A line after the program: without `call`, these fail with a 0.
        expect(await run('endlocal', `@setlocal\n@cmd /d /c exit ${code}\n@endlocal\n`)).toEqual(
          said,
        )
        expect(await run('echo-last', `${program}echo done\n`)).toEqual(said)
        // As npm 6.14 did.
        const npm6 = `@echo off\nsetlocal\ncall :find_dp0\ncmd /d /c exit ${code}\nendlocal\nexit /b %errorlevel%\n:find_dp0\nset dp0=%~dp0\nexit /b\n`
        expect(await run('npm6', npm6)).toEqual(said)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  },
)

test('a failed install waits for node-pty, so its error is never cut off', async () => {
  const { server, result } = await installing()
  alive.clear()
  await wait(900)
  pty(0).print('npm error 404 Not Found\r\n')
  await wait(900)
  expect(result()).toBeUndefined()
  pty(0).tell(1)
  await settled()
  expect(result()).toBe(1)
  expect(server.state.errorLine).toContain('404 Not Found')
})

test('an install that worked while it was being stopped was stopped', async () => {
  const { server, result } = await installing()
  taskkill = () => null
  void server.stop()
  pty(0).print(WORKED)
  await settled()
  expect(result()).toBeUndefined()
  pty(0).tell(0)
  await settled()
  expect(result()).toBeNull()
})

test('a server gets its command as it is, and no title ends it', async () => {
  const { server } = await running()
  expect(pty(0).commandLine).toBe('/d /s /c "npm run dev"')
  pty(0).print(WORKED)
  await wait(200)
  expect(server.state.status).toBe('starting')
})

test('a crash is still told with its code, by node-pty', async () => {
  const { server } = await running()
  alive.clear()
  await wait(500)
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

test('on a Mac and Linux an install runs as it is, and its exit ends it', async () => {
  setWindows(false)
  const { result } = await installing()
  expect(pty(0).commandLine).not.toContain('title')
  pty(0).print(WORKED)
  await settled()
  expect(result()).toBeUndefined()
  pty(0).tell(0)
  await settled()
  expect(result()).toBe(0)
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

// node-pty gives exit code 0 for one ended by a signal: a crash, or too little memory.
test('a server killed by a signal has crashed, and says so', async () => {
  setWindows(false)
  const { server } = await running()
  alive.clear()
  pty(0).tell(0, 9)
  await wait(40)
  expect(server.state).toMatchObject({ status: 'exited', exitCode: 137 })
})
