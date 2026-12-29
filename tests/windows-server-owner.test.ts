import { afterAll, afterEach, beforeEach, expect, jest, mock, setSystemTime, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import * as appAddress from '../src/main/app-address'
import * as containers from '../src/main/containers'
import * as ports from '../src/main/ports'
import * as processes from '../src/main/process'
import * as windows from '../src/main/windows-processes'

/*
 * Whose dev server is it, on Windows, on any computer: netstat and PowerShell are stand-ins
 * that tell what `parents` and `listening` hold at the moment they look. Every address answers
 * with a web page, so only knowing its owner keeps another project's from being shown.
 */
const real = {
  address: { ...appAddress },
  containers: { ...containers },
  ports: { ...ports },
  processes: { ...processes },
}
let driven = false
/** pid → parent */
let parents = new Map<number, number>()
let listening: ports.PortListener[] = []
/** PowerShells started: once for one answer, or kept to be asked again */
let started = { once: 0, kept: 0 }
let reads = 0
/** The PATHs what was started looks for its commands on */
let paths = new Set<string | undefined>()
/** What becomes of the PowerShell that's kept */
let kept: 'answers' | 'silent' | 'empty' | 'blocked' = 'answers'
let readers: FakeReader[] = []
/** What becomes of a new one, started for one answer */
let once: 'answers' | 'silent' | 'empty' | 'blocked' = 'answers'
/** How often a shell's console was asked who is in it, and who is its shell's but not in there */
let consoles = 0
let elsewhere = new Set<number>()
/** Whether the console can be asked */
let consoleSays = true

const notePath = ({ env = process.env }: { env?: NodeJS.ProcessEnv } = {}) => {
  for (const [name, value] of Object.entries(env)) {
    if (name.toUpperCase() === 'PATH') paths.add(value)
  }
}
const rows = () => {
  reads++
  return [...parents].map(([pid, parent]) => `${pid} ${parent}\r\n`).join('')
}
const netstat = (six: boolean) =>
  listening
    .filter((l) => l.host.startsWith('[') === six)
    .map(
      (l) => `  TCP  ${l.host}:${l.port}  ${six ? '[::]' : '0.0.0.0'}:0  LISTENING  ${l.pid}\r\n`,
    )
    .join('')

class FakeReader extends EventEmitter {
  stdout = new EventEmitter()
  killed = false
  say(text: string) {
    // Pipes cut anywhere.
    for (let i = 0; i < text.length; i += 7)
      this.stdout.emit('data', Buffer.from(text.slice(i, i + 7)))
  }
  line() {
    if (kept === 'silent') return
    queueMicrotask(() => !this.killed && this.say(`${kept === 'empty' ? '' : rows()}end\r\n`))
  }
  unref() {}
  kill() {
    this.killed = true
  }
}

/** Gui's own Electron, saying who is in the console of `shell`. */
function fakeConsole(shell: number) {
  consoles++
  const child = Object.assign(new EventEmitter(), { kill: () => child.emit('exit', 1) })
  const members = windows.descendantsIn(parents, shell)
  for (const pid of elsewhere) members.delete(pid)
  queueMicrotask(() => {
    if (consoleSays) child.emit('message', { consoleProcessList: [...members] })
    child.emit('exit', consoleSays ? 0 : 1)
  })
  return child
}

mock.module('../src/main/process', () => ({
  ...real.processes,
  execFile: (...args: unknown[]) => {
    if (!driven) return (real.processes.execFile as (...a: unknown[]) => unknown)(...args)
    const [file, flags, options, done] = args as [
      string,
      string[],
      { env?: NodeJS.ProcessEnv },
      (e: Error | null, o: string) => void,
    ]
    notePath(options)
    if (file.endsWith('netstat.exe')) return done(null, netstat(flags.includes('TCPv6')))
    if (!file.endsWith('powershell.exe')) throw new Error(`unexpected ${file}`)
    started.once++
    if (once === 'blocked') done(new Error('spawn UNKNOWN'), '')
    else if (once !== 'silent') done(null, once === 'empty' ? '' : rows())
  },
  spawnProcess: (...args: Parameters<typeof processes.spawnProcess>) => {
    if (!driven) return real.processes.spawnProcess(...args)
    if (args[0] === process.execPath) return fakeConsole(Number(args[1][1]))
    if (kept === 'blocked') throw new Error('spawn UNKNOWN')
    notePath(args[2])
    started.kept++
    const child = new FakeReader()
    readers.push(child)
    return child
  },
  writeInput: (...args: Parameters<typeof processes.writeInput>) => {
    if (!driven) return real.processes.writeInput(...args)
    ;(args[0] as unknown as FakeReader).line()
    return true
  },
}))
mock.module('../src/main/app-address', () => ({
  ...real.address,
  probePage: async (url: string, host: string) =>
    driven ? 'page' : real.address.probePage(url, host),
}))
mock.module('../src/main/ports', () => ({
  ...real.ports,
  listenersOf: (pid: number) =>
    driven ? windows.windowsListenersOf(pid) : real.ports.listenersOf(pid),
  listenersOn: async (port: number) =>
    driven
      ? ((await windows.windowsListeners())?.filter((l) => l.port === port) ?? null)
      : real.ports.listenersOn(port),
  processGroups: (pids: number[]) =>
    driven ? windows.windowsGroups(pids) : real.ports.processGroups(pids),
}))
// As on Windows, where Docker isn't asked.
mock.module('../src/main/containers', () => ({
  ...real.containers,
  isOwnContainer: (...args: Parameters<typeof containers.isOwnContainer>) =>
    driven ? Promise.resolve(false) : real.containers.isOwnContainer(...args),
}))
const { DevServer } = await import('../src/main/dev-server')

const settled = async () => {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setImmediate(resolve))
}
/** The same while the timers are fake. */
const settledUnder = async () => {
  for (let i = 0; i < 30; i++) await Promise.resolve()
}
const listen = (pid: number, port: number, host = '127.0.0.1') =>
  listening.push({ pid, host, port })

let stops: (() => void)[] = []
/** A dev server whose shell is `shell`, looking for its app; `look` looks again now. */
async function starting(shell: number) {
  parents.set(shell, process.pid)
  const server = new DevServer('/project')
  const inner = server as unknown as {
    proc: { pid: number } | null
    run: number
    wakeFind(): void
    onData(chunk: string): void
    findApp(run: number): Promise<void>
  }
  inner.proc = { pid: shell }
  server.state = { ...server.state, status: 'starting' }
  windows.keepReader()
  void inner.findApp(inner.run)
  stops.push(() => {
    inner.proc = null
    inner.run++
    inner.wakeFind()
    void server.dispose()
  })
  await settled()
  const look = async () => {
    // Once to look, once more for what the address answered.
    for (let i = 0; i < 2; i++) {
      inner.wakeFind()
      await settled()
    }
    return server.state.status === 'running' ? server.state.url : null
  }
  return {
    look,
    print: async (line: string) => {
      inner.onData(`${line}\r\n`)
      return look()
    },
  }
}

let clock = Date.now()
beforeEach(async () => {
  driven = true
  kept = 'answers'
  once = 'answers'
  // Long enough for PowerShell to be asked again after a test in which it couldn't say.
  clock += 100_000
  setSystemTime(clock)
  parents = new Map([[4, 0]])
  listening = [{ pid: 4, host: '*', port: 445 }]
  // The last look by whichever test came before is over: every listener now is known.
  await windows.windowsListenersOf(4)
  started = { once: 0, kept: 0 }
  reads = 0
  consoles = 0
  elsewhere = new Set()
  consoleSays = true
  paths = new Set()
  readers = []
})
afterEach(async () => {
  for (const stop of stops) stop()
  stops = []
  await settled()
  for (const child of readers) child.emit('exit', 0)
  driven = false
})
afterAll(() => {
  setSystemTime()
  mock.module('../src/main/process', () => real.processes)
  mock.module('../src/main/app-address', () => real.address)
  mock.module('../src/main/ports', () => real.ports)
  mock.module('../src/main/containers', () => real.containers)
})

test('a server is found without starting PowerShell once its port is open', async () => {
  const server = await starting(100)
  parents.set(101, 100)
  await server.look()
  expect(started).toEqual({ once: 0, kept: 1 })
  listen(101, 5173)
  expect(await server.print('  Local: http://localhost:5173/')).toBe('http://localhost:5173/')
  expect(started).toEqual({ once: 0, kept: 1 })
  expect(reads).toBe(1)
})

test('every answer is read after it was asked for, also when two are asked at once', async () => {
  windows.keepReader()
  await settled()
  parents.set(200, 1)
  const first = windows.readParents()
  const second = windows.readParents()
  expect((await first)?.get(200)).toBe(1)
  expect((await second)?.get(200)).toBe(1)
  parents.delete(200)
  expect((await windows.readParents())?.has(200)).toBe(false)
  expect(reads).toBe(3)
  expect(started).toEqual({ once: 0, kept: 1 })
})

test('PowerShell doesn’t look on the PATH, where a folder’s disk may not answer', async () => {
  windows.keepReader()
  await windows.readParents()
  kept = 'empty'
  await windows.readParents()
  await windows.windowsListeners()
  expect(started).toEqual({ once: 1, kept: 1 })
  expect([...paths]).toEqual([`${process.env.SystemRoot ?? 'C:\\Windows'}\\System32`])
})

test('two servers starting share one PowerShell', async () => {
  await starting(100)
  await starting(300)
  expect(started.kept).toBe(1)
})

for (const state of ['empty', 'blocked'] as const) {
  test(`a new PowerShell answers when the one kept is ${state}`, async () => {
    kept = state
    const server = await starting(100)
    parents.set(101, 100)
    listen(101, 5173)
    expect(await server.look()).toBe('http://localhost:5173/')
    expect(started.once).toBe(1)
  })
}

test('and when it ends before it answered', async () => {
  kept = 'silent'
  for (const end of [
    () => readers.at(-1)?.emit('exit', 1),
    () => readers.at(-1)?.emit('error', new Error('gone')),
  ]) {
    windows.keepReader()
    const before = started.once
    const answer = windows.readParents()
    await settled()
    expect(started.once).toBe(before)
    end()
    expect((await answer)?.get(4)).toBe(0)
    expect(started.once).toBe(before + 1)
    expect(readers.at(-1)?.killed).toBe(true)
  }
})

test("the PowerShell ends when it hasn't been asked for a while", async () => {
  jest.useFakeTimers()
  try {
    windows.keepReader()
    await Promise.resolve()
    jest.advanceTimersByTime(29_000)
    await windows.readParents()
    jest.advanceTimersByTime(29_000)
    // Another server starts.
    windows.keepReader()
    jest.advanceTimersByTime(29_000)
    expect(readers[0]?.killed).toBe(false)
    jest.advanceTimersByTime(1000)
    expect(readers[0]?.killed).toBe(true)
    expect(started.kept).toBe(1)
  } finally {
    jest.useRealTimers()
  }
})

// Another project's server is never shown, whatever this one's output says. Nor when PowerShell
// can't say whose it is: then the server's console does.

function owned(name: string, run: () => Promise<void>) {
  test(name, run)
  test(`${name}, with PowerShell blocked`, async () => {
    kept = 'blocked'
    once = 'blocked'
    await run()
    expect(reads).toBe(0)
  })
}

owned("not a port that another project's server had before, which this one printed", async () => {
  parents.set(900, 1)
  listen(900, 3000)
  const server = await starting(100)
  expect(await server.print('Error: port in use: http://localhost:3000/')).toBeNull()
})

owned("not one that another tab's server took after this one printed it", async () => {
  const server = await starting(100)
  const other = await starting(300)
  parents.set(101, 100)
  expect(await server.print('Starting on http://localhost:3000/')).toBeNull()
  parents.set(301, 300)
  listen(301, 3000)
  expect(await server.look()).toBeNull()
  expect(await other.look()).toBe('http://localhost:3000/')
  expect(await server.look()).toBeNull()
  // Its own then opens elsewhere.
  listen(101, 3001)
  expect(await server.print('  Local: http://localhost:3001/')).toBe('http://localhost:3001/')
})

owned(
  'not a proxy, database or API that started meanwhile, though it printed their address',
  async () => {
    const server = await starting(100)
    parents.set(950, 1)
    listen(950, 5432)
    expect(await server.print('API at http://localhost:5432/')).toBeNull()
    parents.set(101, 100)
    listen(101, 5173)
    expect(await server.print('  Local: http://localhost:5173/')).toBe('http://localhost:5173/')
  },
)

owned("another project's on the other address family: its own is named", async () => {
  const server = await starting(100)
  parents.set(101, 100)
  parents.set(900, 1)
  listen(900, 3000)
  listen(101, 3000, '[::1]')
  expect(await server.print('  Local: http://localhost:3000/')).toBe('http://[::1]:3000/')
})

owned("not a process that was given the number of one of this server's", async () => {
  const server = await starting(100)
  parents.set(101, 100)
  await server.look()
  // 101 ended before it opened a port, and Windows gave its number out again.
  parents.set(101, 1)
  listen(101, 3000)
  expect(await server.print('Starting on http://localhost:3000/')).toBeNull()
})

owned(
  "not another tab's, when both look at once and Windows gave old numbers out again",
  async () => {
    // The last table read: 301 was a server of the shell 300.
    parents = new Map([
      [4, 0],
      [300, process.pid],
      [301, 300],
    ])
    listen(301, 3000)
    await windows.windowsListenersOf(300)
    listening = listening.filter((l) => l.pid !== 301)
    await windows.windowsListenersOf(4)
    // Both ended. 300 is another tab's shell now, and 301 the server of the shell 100.
    parents = new Map([
      [4, 0],
      [100, process.pid],
      [300, process.pid],
      [301, 100],
    ])
    listen(301, 3000)
    const [own, other] = await Promise.all([
      windows.windowsListenersOf(100),
      windows.windowsListenersOf(300),
    ])
    expect(own?.map((l) => l.pid)).toEqual([301])
    expect(other).toEqual([])
  },
)

owned("not the run before's, still going away", async () => {
  parents.set(90, process.pid)
  parents.set(91, 90)
  listen(91, 3000)
  const server = await starting(100)
  expect(await server.print('Starting on http://localhost:3000/')).toBeNull()
  listening = listening.filter((l) => l.pid !== 91)
  parents.set(101, 100)
  listen(101, 3000)
  expect(await server.look()).toBe('http://localhost:3000/')
})

for (const state of ['blocked', 'empty'] as const) {
  test(`a server is found at once when PowerShell is ${state}, which is asked once a minute`, async () => {
    kept = 'blocked'
    once = state
    const server = await starting(100)
    parents.set(101, 100)
    listen(101, 5173)
    expect(await server.print('  Local: http://localhost:5173/')).toBe('http://localhost:5173/')
    parents.set(950, 1)
    listen(950, 5432)
    for (let i = 0; i < 3; i++) await windows.windowsListenersOf(100)
    // Each new listener is asked about, and none twice.
    expect({ once: started.once, consoles }).toEqual({ once: 1, consoles: 2 })
    once = 'answers'
    setSystemTime(clock + 61_000)
    expect((await windows.windowsListenersOf(100))?.map((l) => l.pid)).toEqual([101])
    expect({ once: started.once, consoles }).toEqual({ once: 2, consoles: 2 })
  })
}

test('nor one of its own that isn’t in its console, for as long as nobody can say so', async () => {
  kept = 'blocked'
  once = 'blocked'
  const server = await starting(100)
  parents.set(101, 100)
  elsewhere.add(101)
  listen(101, 5173)
  expect(await server.print('  Local: http://localhost:5173/')).toBeNull()
})

test("nor another project's when its console can't say either", async () => {
  kept = 'blocked'
  once = 'blocked'
  consoleSays = false
  parents.set(900, 1)
  listen(900, 3000)
  const server = await starting(100)
  expect(await server.print('Error: port in use: http://localhost:3000/')).toBeNull()
})

test('a new shell with an ended one’s number has a console of its own', async () => {
  kept = 'blocked'
  once = 'blocked'
  parents.set(101, 100)
  listen(101, 3000)
  expect((await windows.windowsListenersOf(100))?.map((l) => l.pid)).toEqual([101])
  parents.set(101, 1)
  await starting(100)
  expect(await windows.windowsListenersOf(100)).toEqual([])
})

test('a slow PowerShell is waited for a few seconds, not for as long as it takes', async () => {
  jest.useFakeTimers()
  jest.setSystemTime(clock)
  try {
    kept = 'blocked'
    once = 'silent'
    parents.set(100, process.pid)
    parents.set(101, 100)
    listen(101, 5173)
    let own = 'waits'
    const look = () =>
      windows.windowsListenersOf(100).then((listeners) => {
        own = `${listeners?.map((l) => l.pid)}`
      })
    void look()
    await settledUnder()
    jest.advanceTimersByTime(3999)
    await settledUnder()
    expect(own).toBe('waits')
    jest.advanceTimersByTime(1)
    await settledUnder()
    expect(own).toBe('101')
    // The next look doesn't wait again.
    own = 'waits'
    void look()
    await settledUnder()
    expect(own).toBe('101')
    expect(started.once).toBe(1)
  } finally {
    jest.useRealTimers()
  }
})

// Last: none is kept from here on.
test('one that takes too long is waited for as long as a new one, once', async () => {
  jest.useFakeTimers()
  try {
    kept = 'silent'
    windows.keepReader()
    let answer: unknown = 'none yet'
    const asked = windows.readParents().then((parents) => {
      answer = parents
    })
    jest.advanceTimersByTime(14_999)
    await Promise.resolve()
    expect(answer).toBe('none yet')
    jest.advanceTimersByTime(1)
    await asked
    expect(answer).toBeNull()
    expect(readers[0]?.killed).toBe(true)
    windows.keepReader()
    expect((await windows.readParents())?.get(4)).toBe(0)
    expect(started).toEqual({ once: 1, kept: 1 })
  } finally {
    jest.useRealTimers()
  }
})
