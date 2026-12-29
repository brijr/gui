import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { type ChildProcess, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import * as address from '../src/main/app-address'
import * as ports from '../src/main/ports'
import * as processes from '../src/main/process'
import {
  appRunningIn,
  isOwnApp,
  namesFolder,
  RefusalReader,
  stopAppAt,
} from '../src/main/running-app'
import * as shellEnv from '../src/main/shell-env'
import { describeServer, startupFailure } from '../src/main/startup'
import { parseCharacters } from '../src/main/windows-processes'
import type { DevServerState, ProjectInfo } from '../src/shared/types'
import { LSOF_WAIT_MS, lsofAnswers } from './lsof-answers'

// What starts here runs in a plain shell, not the login shell, and in pipes: Bun has no terminals.
const realShellEnv = { ...shellEnv }
const realProcess = { ...processes }
const realPorts = { ...ports }
const realAddress = { ...address }
let started = false
/** What the system says of who listens where, and works in which folder; its own answer if null. */
let known: {
  listeners: () => Promise<ports.PortListener[] | null>
  folders: Map<number, string>
  /** Every port has a page, without one being there; only for those who ask this way, if named. */
  pages?: boolean | 'http:' | 'https:'
} | null = null
mock.module('../src/main/shell-env', () => ({
  ...realShellEnv,
  getShellEnv: () =>
    started ? Promise.resolve({ ...process.env, SHELL: '/bin/sh' }) : realShellEnv.getShellEnv(),
}))
mock.module('../src/main/process', () => ({
  ...realProcess,
  spawnPty: (...args: Parameters<typeof processes.spawnPty>) => {
    if (!started) return realProcess.spawnPty(...args)
    const [file, flags, { cwd }] = args
    // Windows' command line comes as one text, quoted already.
    const child = spawn(file, [flags].flat(), {
      cwd,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsVerbatimArguments: true,
    })
    return {
      pid: child.pid,
      onData: (on: (data: string) => void) => child.stdout.on('data', (chunk) => on(String(chunk))),
      onExit: (on: (exit: { exitCode: number }) => void) =>
        child.on('close', (code) => on({ exitCode: code ?? 1 })),
    }
  },
}))
// The PowerShell this keeps on Windows would still be there for the tests that count them.
mock.module('../src/main/ports', () => ({
  ...realPorts,
  expectListeners: () => started || realPorts.expectListeners(),
  allListeners: () => (known ? known.listeners() : realPorts.allListeners()),
  processFolders: (pids: number[]) =>
    known ? Promise.resolve(known.folders) : realPorts.processFolders(pids),
}))
mock.module('../src/main/app-address', () => ({
  ...realAddress,
  probePage: (...args: Parameters<typeof address.probePage>) =>
    known?.pages
      ? Promise.resolve([true, new URL(args[0]).protocol].includes(known.pages) ? 'page' : 'other')
      : realAddress.probePage(...args),
}))
afterAll(() => {
  mock.module('../src/main/app-address', () => realAddress)
  mock.module('../src/main/ports', () => realPorts)
  mock.module('../src/main/shell-env', () => realShellEnv)
  mock.module('../src/main/process', () => realProcess)
})
const { DevServer } = await import('../src/main/dev-server')

/** The port a run's output says is taken: 0 when it doesn't say which, null when none is. */
function takenIn(output: string) {
  const reader = new RefusalReader()
  for (const line of output.split('\n')) if (line.trim()) reader.read(line.trim())
  return reader.taken
}

/** What the reader makes of a run's output, as printed (each version was run, or its source read). */
function read(output: string) {
  const reader = new RefusalReader()
  for (const line of output.split('\n')) if (line.trim()) reader.read(line.trim())
  return reader.url
}

const NEXT = `▲ Next.js 16.5.3 (Turbopack)
- Local:         http://localhost:3001
- Network:       http://192.168.1.20:3001
✓ Ready in 126ms
⨯ Another next dev server is already running.

- Local:        http://localhost:3000
- PID:          75931
- Dir:          /Users/someone/shop
- Log:          .next/dev/logs/next-development.log

You can access the existing server at http://localhost:3000,
or run kill 75931 to stop it and start a new one.`

const ASTRO = `Another astro dev server is already running.

  URL:  http://localhost:4321
  PID:  77319

Run \`astro dev stop\` to stop it, or use \`astro dev --force\` to replace it.`

const VITE = `error when starting dev server:
Error: Found another Vite dev process for this project at http://localhost:5173/ (PID 79518).
Pass --bypass-lock to bypass this check.
    at scanCommandLocks (file:///Users/someone/shop/node_modules/vite/dist/node/cli.js:751:9)`

describe('a dev server that won’t start twice says where the first one is', () => {
  test('Next.js 16.2 to 16.5: the other one’s address, not the one it tried itself', () => {
    expect(read(NEXT)).toBe('http://localhost:3000/')
  })

  test('Astro 7', () => {
    expect(read(ASTRO)).toBe('http://localhost:4321/')
    expect(read(ASTRO.replace('astro dev server', 'astro preview server'))).not.toBeNull()
  })

  test('Vite 8.4', () => {
    expect(read(VITE)).toBe('http://localhost:5173/')
    expect(read(VITE.replace('Vite dev', 'Vite preview'))).toBe('http://localhost:5173/')
  })

  test('Astro 7 in the background, started just now or before, in words or as JSON', () => {
    const says = 'at http://localhost:4321 (pid 15613)\n  Stop:   astro dev stop'
    expect(read(`Dev server running ${says}`)).toBe('http://localhost:4321/')
    expect(read(`Dev server already running ${says}`)).toBe('http://localhost:4321/')
    const json = JSON.stringify({ message: `Dev server running ${says}`, label: 'SKIP_FORMAT' })
    expect(read(json)).toBe('http://localhost:4321/')
  })

  test('behind the name a monorepo’s runner puts before each line', () => {
    expect(read(NEXT.replaceAll(/^/gm, 'web:dev: '))).toBe('http://localhost:3000/')
    expect(read(ASTRO.replaceAll(/^/gm, '[0] '))).toBe('http://localhost:4321/')
  })

  test('nothing to show: no address yet, one on another computer, or another kind of failure', () => {
    // Vite, when the other one is still starting
    expect(
      read('Error: Found another Vite dev process for this project (PID 79518).\nPass --bypass'),
    ).toBeNull()
    expect(read(ASTRO.replace('localhost', '192.168.1.20'))).toBeNull()
    expect(read(ASTRO.replace('localhost:4321', 'localhost:4321@evil.test'))).toBeNull()
    // Next.js 16.0 and 16.1 don't say where it is, nor does a build in progress
    expect(
      read(
        '⨯ Unable to acquire lock at /shop/.next/dev/lock, is another instance of next dev running?\nSuggestion: If you intended to restart next dev, terminate the other process, and then try again.',
      ),
    ).toBeNull()
    expect(
      read('⨯ Another next build process is already running.\n- Local: http://localhost:3000'),
    ).toBeNull()
    expect(read('Error: listen EADDRINUSE: address already in use 127.0.0.1:3000')).toBeNull()
    // An address far below isn't part of the message.
    expect(read(`${ASTRO.split('\n')[0]}\n${'x\n'.repeat(20)}URL: http://localhost:9/`)).toBeNull()
  })
})

describe('whose process it is on Windows, from what it was started with', () => {
  const folder = 'C:\\Users\\Zoë\\My Shop'
  const node = '"C:\\Program Files\\nodejs\\node.exe"'

  test('the project’s own dev server, however the path is written', () => {
    for (const line of [
      `${node} "C:\\Users\\Zoë\\My Shop\\node_modules\\next\\dist\\server\\lib\\start-server.js"`,
      `${node} "c:/users/zoë/my shop/node_modules/vite/bin/vite.js"`,
      `${node} --require="C:\\Users\\Zoë\\My Shop\\setup.js" server.js`,
    ]) {
      expect(namesFolder(line, folder), line).toBe(true)
      expect(namesFolder(line, `${folder}\\`), line).toBe(true)
    }
  })

  test('not another project’s, one with a longer name, or one that can’t be told', () => {
    for (const line of [
      `${node} "C:\\Users\\Zoë\\My Shop 2\\node_modules\\vite\\bin\\vite.js"`,
      `${node} "C:\\Users\\Zoë\\Other\\node_modules\\vite\\bin\\vite.js"`,
      `${node} "D:\\backup\\C:\\Users\\Zoë\\My Shop\\vite.js"`,
      `${node} server.js`,
      '',
      null,
    ]) {
      expect(namesFolder(line, folder), String(line)).toBe(false)
    }
    expect(namesFolder(`${node} "C:\\anything\\vite.js"`, 'C:\\')).toBe(false)
  })

  test('letters of any alphabet arrive as they are, whatever the console can write', () => {
    // As PowerShell prints `[int[]][char[]]'é ş 東 🛍' -join ' '`
    expect(parseCharacters('233 32 351 32 26481 32 55357 57037\r\n')).toBe('é ş 東 🛍')
    expect(parseCharacters('\r\n')).toBe('')
  })
})

// Last things first: Windows keeps a folder for as long as a process works in it.
const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function scratch(name: string) {
  const dir = join(mkdtempSync(join(realpathSync(tmpdir()), 'gui-running-')), name)
  mkdirSync(dir)
  cleanups.push(() => rmSync(join(dir, '..'), { recursive: true, force: true }))
  return dir
}

/** A server like one started in a terminal, in `folder`; `stubborn` won't stop when asked. */
async function outsideApp(folder: string, stubborn = false) {
  writeFileSync(
    join(folder, 'server.mjs'),
    `import { createServer } from 'node:http'
${stubborn ? "process.on('SIGTERM', () => {})" : ''}
const server = createServer((_, res) => res.setHeader('content-type', 'text/html').end('hi'))
server.listen(0, '127.0.0.1', () => console.log(server.address().port))`,
  )
  const child = spawn(process.execPath, [join(folder, 'server.mjs')], {
    cwd: folder,
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  const over = new Promise((resolve) => child.once('exit', resolve))
  cleanups.push(() => {
    child.kill('SIGKILL')
    return over
  })
  const port = await new Promise<number>((resolve) =>
    child.stdout?.once('data', (chunk: Buffer) => resolve(Number(String(chunk)))),
  )
  return { child, url: `http://localhost:${port}/` }
}

const ended = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null

describe('stopping an app Gui didn’t start', () => {
  beforeEach(lsofAnswers, LSOF_WAIT_MS)

  test('only the one at that address, and only when it works in the project’s folder', async () => {
    // é is in most of Windows' code pages, 東京 in few.
    const shop = scratch('café 東京 shop')
    const other = scratch('other')
    const [mine, theirs] = await Promise.all([outsideApp(shop), outsideApp(other)])
    expect(await isOwnApp(mine.url, shop)).toBe(true)
    expect(await isOwnApp(mine.url, join(shop, '..'))).toBe(true)
    expect(await isOwnApp(mine.url, other)).toBe(false)
    // The start of its name isn't the folder.
    expect(await isOwnApp(mine.url, shop.slice(0, -1))).toBe(false)

    expect(await stopAppAt(mine.url, other)).toBe(false)
    expect(ended(mine.child)).toBe(false)
    expect(await stopAppAt(mine.url, shop)).toBe(true)
    expect(await fetch(mine.url).catch(() => null)).toBeNull()
    expect(await (await fetch(theirs.url)).text()).toBe('hi')
    // Gone already is as good as stopped.
    expect(await stopAppAt(mine.url, shop)).toBe(true)
  })

  test('one that doesn’t stop when asked is ended after a while', async () => {
    const shop = scratch('shop')
    const { child, url } = await outsideApp(shop, true)
    expect(await stopAppAt(url, shop)).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(child.signalCode).toBe(process.platform === 'win32' ? null : 'SIGKILL')
  }, 15_000)

  test('never for a project that is the home folder, or holds it: everything would be its own', async () => {
    const { url } = await outsideApp(scratch('shop'))
    expect(await isOwnApp(url, homedir())).toBe(false)
    expect(await isOwnApp(url, '/')).toBe(false)
    expect(await stopAppAt(url, '/')).toBe(false)
  })
})

describe('an app that runs already, in a project with nothing to start', () => {
  // Windows doesn't say where a program works.
  const here = test.skipIf(process.platform === 'win32')
  afterEach(() => {
    known = null
  })

  /** The system knows of nothing yet; `serve` adds a program in `folder`, and its address. */
  function computer() {
    const listeners: ports.PortListener[] = []
    const folders = new Map<number, string>()
    known = { listeners: () => Promise.resolve(listeners), folders }
    let next = 900_000
    return async function serve(
      folder: string,
      { answer = page, host = '127.0.0.1', port = 0, pid = next++ } = {},
    ) {
      const server = createServer(answer)
      await new Promise<void>((resolve) => server.listen(port, host, resolve))
      cleanups.push(() => {
        server.closeAllConnections()
        server.close()
      })
      const at = (server.address() as AddressInfo).port
      const named = { '0.0.0.0': '*', '::1': '[::1]' }[host] ?? host
      listeners.push({ pid, port: at, host: named })
      folders.set(pid, folder)
      return `http://localhost:${at}/`
    }
  }
  type Answer = (req: IncomingMessage, res: ServerResponse) => void
  const says =
    (status: number, type: string): Answer =>
    (_, res) =>
      res.writeHead(status, { 'content-type': type }).end('<h1>Shop</h1>')
  const page = says(200, 'text/html')

  here('the one page served from that very folder', async () => {
    const serve = computer()
    const shop = scratch('shop')
    expect(await appRunningIn(shop)).toBeNull()
    const url = await serve(shop)
    expect(await appRunningIn(shop)).toBe(url)
    // Its API doesn't make it two; another page does.
    await serve(shop, { answer: says(200, 'application/json') })
    expect(await appRunningIn(shop)).toBe(url)
    await serve(shop)
    expect(await appRunningIn(shop)).toBeNull()
  })

  here('Laravel’s, which works in public', async () => {
    const serve = computer()
    const shop = scratch('shop')
    const url = await serve(join(shop, 'public'))
    expect(await appRunningIn(shop)).toBe(url)
  })

  here('at any of this computer’s addresses', async () => {
    for (const host of ['127.0.0.1', '::1', '0.0.0.0']) {
      const serve = computer()
      const shop = scratch('shop')
      const url = await serve(shop, { host })
      expect(await appRunningIn(shop), host).toBe(url)
    }
  })

  here('not an API’s, an error’s, or what isn’t a web server at all', async () => {
    const hangsUp: Answer = (req) => req.socket.destroy()
    for (const answer of [says(200, 'application/json'), says(404, 'text/html'), hangsUp]) {
      const serve = computer()
      const shop = scratch('shop')
      await serve(shop, { answer })
      expect(await appRunningIn(shop)).toBeNull()
    }
  })

  here('not a tool’s own page, or one of many', async () => {
    const shop = scratch('shop')
    // Storybook's port, a debugger's, and one that is no tool's.
    for (const port of [6006, 9229, 6007]) {
      const listeners = [{ pid: 900_000, port, host: '127.0.0.1' }]
      const folders = new Map([[900_000, shop]])
      known = { listeners: () => Promise.resolve(listeners), folders, pages: true }
      expect(await appRunningIn(shop)).toBe(port === 6007 ? 'http://localhost:6007/' : null)
    }
    const serve = computer()
    await serve(shop)
    for (let i = 0; i < 5; i++) await serve(shop, { answer: says(200, 'application/json') })
    expect(await appRunningIn(shop)).toBeNull()
  })

  here('over https too, where nothing answers http', async () => {
    const shop = scratch('shop')
    const listeners = [{ pid: 900_000, port: 7001, host: '127.0.0.1' }]
    const folders = new Map([[900_000, shop]])
    for (const pages of ['http:', 'https:'] as const) {
      known = { listeners: () => Promise.resolve(listeners), folders, pages }
      expect(await appRunningIn(shop)).toBe(`${pages}//localhost:7001/`)
    }
  })

  here('not another project’s, wherever that is', async () => {
    const serve = computer()
    const folder = scratch('projects')
    for (const name of ['shop', 'shop 2']) mkdirSync(join(folder, name))
    await serve(join(folder, 'shop 2'))
    expect(await appRunningIn(folder)).toBeNull()
    expect(await appRunningIn(join(folder, 'shop'))).toBeNull()
    // Nor one that was started from a folder above it.
    await serve(folder)
    expect(await appRunningIn(join(folder, 'shop'))).toBeNull()
  })

  here('not one that shares its port with another program', async () => {
    const serve = computer()
    const shop = scratch('shop')
    const url = await serve(shop)
    await serve(scratch('other'), { host: '::1', port: Number(new URL(url).port) })
    expect(await appRunningIn(shop)).toBeNull()
  })

  here('not in the home folder, or above it, and none of Gui’s own', async () => {
    const serve = computer()
    await serve(homedir())
    expect(await appRunningIn(homedir())).toBeNull()
    await serve('/')
    expect(await appRunningIn('/')).toBeNull()
    const shop = scratch('shop')
    await serve(shop, { pid: process.pid })
    expect(await appRunningIn(shop)).toBeNull()
    expect(await appRunningIn(join(shop, 'gone'))).toBeNull()
  })

  here('a system that doesn’t answer, or not in time, says nothing', async () => {
    const shop = scratch('shop')
    known = { listeners: () => Promise.resolve(null), folders: new Map() }
    expect(await appRunningIn(shop)).toBeNull()
    known = { listeners: () => new Promise(() => undefined), folders: new Map() }
    expect(await appRunningIn(shop, 20)).toBeNull()
  })

  here(
    'the system knows a program’s port and folder',
    async () => {
      const shop = scratch('café 東京 shop')
      const { child, url } = await outsideApp(shop)
      const pid = child.pid ?? 0
      // Asked again while a busy computer keeps it from answering in time.
      const until = async <T>(ask: () => Promise<T | undefined>) => {
        for (;;) {
          const answer = await ask()
          if (answer !== undefined) return answer
        }
      }
      const own = await until(async () =>
        (await realPorts.allListeners())?.find((listener) => listener.pid === pid),
      )
      expect(`http://localhost:${own.port}/`).toBe(url)
      const both = [process.pid, pid]
      const folders = await until(async () => {
        const found = await realPorts.processFolders(both)
        return found.size === 2 ? found : undefined
      })
      expect(folders).toEqual(
        new Map([
          [process.pid, realpathSync(process.cwd())],
          [pid, shop],
        ]),
      )
    },
    60_000,
  )

  test('is offered while nothing else is going on, and no longer once it’s gone', async () => {
    const offer = (found: string | null) => server.offerRunning(Promise.resolve(found), () => true)
    const server = new DevServer(scratch('shop'))
    cleanups.push(() => void server.dispose())
    let changes = 0
    server.on('change', () => changes++)
    await offer(null)
    expect(changes).toBe(0)
    const url = 'http://localhost:8000/'
    await offer(url)
    await offer(url)
    expect(changes).toBe(1)
    expect(server.state).toMatchObject({
      status: 'idle',
      alreadyRunning: { url, canStop: false },
    })
    // The agent hears that too, and of nothing Gui would start in its place.
    const project = { root: '/shop', name: 'shop', devCommand: null } as ProjectInfo
    const preview = { url: null, error: null }
    const said = startupFailure({ project, setup: null, devServer: server.state, preview })
    expect(said).toBe(`The app already runs outside Gui, at ${url}. The user can show it from Gui.`)
    await offer(null)
    expect(server.state.alreadyRunning).toBeNull()
    server.fail('It broke.')
    await offer(url)
    expect(server.state).toMatchObject({ status: 'exited', alreadyRunning: null })
  })

  here(
    'is found on a slow computer too, which takes seconds to look',
    async () => {
      const shop = scratch('shop')
      const listeners = [{ pid: 900_000, port: 8000, host: '127.0.0.1' }]
      const slow = () => new Promise<void>((resolve) => setTimeout(resolve, 2_500))
      known = {
        listeners: () => slow().then(() => listeners),
        folders: new Map([[900_000, shop]]),
        pages: true,
      }
      expect(await appRunningIn(shop)).toBe('http://localhost:8000/')
    },
    30_000,
  )

  test('is not what an older look says after a later one, or what nobody wants any more', async () => {
    const server = new DevServer(scratch('shop'))
    cleanups.push(() => void server.dispose())
    const url = 'http://localhost:8000/'
    let answerOlder = (_: string | null) => {}
    const older = new Promise<string | null>((resolve) => (answerOlder = resolve))
    const waiting = server.offerRunning(older, () => true)
    // It has ended since.
    await server.offerRunning(Promise.resolve(null), () => true)
    answerOlder(url)
    await waiting
    expect(server.state.alreadyRunning).toBeNull()
    // The project closed, or its start command was set meanwhile.
    let wanted = true
    const offered = server.offerRunning(Promise.resolve(url), () => wanted)
    wanted = false
    await offered
    expect(server.state.alreadyRunning).toBeNull()
  })
})

// PowerShell, asked whose app it is, takes seconds the first time.
const SLOW = process.platform === 'win32' ? 30_000 : 5000

describe('a port that is taken', () => {
  test('is read from what Node.js, Vite, Next.js, Python and Go print', () => {
    for (const [line, port] of [
      ['Error: listen EADDRINUSE: address already in use :::3000', 3000],
      ['Error: listen EADDRINUSE: address already in use 127.0.0.1:4100', 4100],
      ['Error: Port 5173 is already in use', 5173],
      ['[0] Error: listen EADDRINUSE: address already in use ::1:8080', 8080],
      ['2026/12/29 12:30:45 listen tcp :8080: bind: address already in use', 8080],
      ['[12:30:45] Error: listen EADDRINUSE: address already in use :::3000', 3000],
      ['OSError: [Errno 48] Address already in use', 0],
    ] as const)
      expect(takenIn(line), line).toBe(port)
    // The first that says which, whatever comes after.
    expect(takenIn('code: EADDRINUSE\nPort 3000 is in use\nPort 4000 is in use')).toBe(3000)
  })

  test('not when it takes another instead, or for another failure', () => {
    for (const line of [
      'Port 5173 is in use, trying another one...',
      '⚠ Port 3000 is in use by process 71, using available port 3001 instead.',
      'Error: listen EACCES: permission denied 0.0.0.0:80',
      'Local: http://localhost:3000/',
    ])
      expect(takenIn(line), line).toBeNull()
  })
})

describe('a start that finds the app running', () => {
  beforeEach(lsofAnswers, LSOF_WAIT_MS)

  /** Runs a start command that prints `lines` and ends with `code`; the states it went through. */
  async function start(
    folder: string,
    lines: string[],
    code: number,
    repair: InstanceType<typeof DevServer>['repair'] = null,
  ) {
    writeFileSync(
      join(folder, 'start.mjs'),
      `console.log(${JSON.stringify(lines.join('\n'))})\nprocess.exitCode = ${code}`,
    )
    const server = new DevServer(folder)
    server.repair = repair
    cleanups.push(() => void server.dispose())
    const states: DevServerState[] = []
    server.on('change', (state) => states.push(state))
    started = true
    await server.start(`"${process.execPath}" start.mjs`)
    const over = () => server.state.status === 'exited' || server.state.status === 'idle'
    for (const at = Date.now(); Date.now() - at < SLOW && !over(); )
      await new Promise((r) => setTimeout(r, 25))
    // Not before: looking for the app asks for the shell's environment too.
    started = false
    return { server, states }
  }
  const refusal = (url: string) => [
    'Another astro dev server is already running.',
    `  URL:  ${url}`,
  ]

  test(
    'says so once, with its address, and that it can be stopped',
    async () => {
      const shop = scratch('shop')
      const { url } = await outsideApp(shop)
      const { server, states } = await start(shop, refusal(url), 1)
      expect(server.state).toMatchObject({ status: 'exited', exitCode: 1, url: null })
      expect(server.state.alreadyRunning).toEqual({ url, canStop: true })
      // Never first as an app that only stopped.
      expect(states.filter((state) => state.status === 'exited' && !state.alreadyRunning)).toEqual(
        [],
      )

      const state = {
        project: { root: shop, name: 'shop', devCommand: 'npm run dev' } as ProjectInfo,
        setup: null,
        devServer: server.state,
        preview: { url: null, error: null },
      }
      expect(startupFailure(state)).toContain(`already runs outside Gui, at ${url}`)
      expect(describeServer(state)).toContain(`already running outside Gui at ${url}`)

      // Showing it takes nothing over: it's connected to, and left running.
      await server.attach(url, null, true)
      expect(server.state.alreadyRunning).toBeNull()
      expect(server.logs()).toContain('started outside Gui')
      await server.stopAndWait()
      expect((await fetch(url)).ok).toBe(true)
    },
    SLOW,
  )

  test(
    'another project’s, or one its own command put in the background, is only shown',
    async () => {
      const shop = scratch('shop')
      const theirs = await outsideApp(scratch('other'))
      const { server } = await start(shop, refusal(theirs.url), 1)
      expect(server.state.alreadyRunning).toEqual({ url: theirs.url, canStop: false })

      const mine = await outsideApp(shop)
      const says = `Dev server running at ${mine.url.slice(0, -1)} (pid 1)`
      const background = await start(shop, [says], 0)
      expect(background.server.state.alreadyRunning).toEqual({ url: mine.url, canStop: false })
    },
    SLOW,
  )

  test(
    'packages to install again: no one sees the failed start, only what is done about it',
    async () => {
      const asked: boolean[] = []
      let repaired = 0
      const run = (line: string, code: number, can = true) =>
        start(scratch('shop'), [line], code, (otherSystem) => {
          asked.push(otherSystem)
          return Promise.resolve(can ? () => void repaired++ : null)
        })
      const { server, states } = await run('Error: Cannot find native binding. npm has', 1)
      expect(server.state).toMatchObject({ status: 'idle', exitCode: null, errorLine: '' })
      expect(states.some((state) => state.status === 'exited')).toBe(false)
      expect(repaired).toBe(1)
      expect((await run('oops', 1, false)).server.state).toMatchObject({
        status: 'exited',
        exitCode: 1,
        errorLine: 'oops',
      })
      expect(asked).toEqual([true, false])
      // Ended well, or by something outside: nothing to repair.
      for (const code of [0, 130, 143]) await run('', code)
      expect(asked).toHaveLength(2)
    },
    SLOW,
  )

  const taken = (url: string) => {
    const { port } = new URL(url)
    return [
      `Error: listen EADDRINUSE: address already in use :::${port}`,
      '    at Server.setupListenHandle [as _listen2] (node:net:1908:16)',
      `  port: ${port}`,
    ]
  }

  test.skipIf(process.platform === 'win32')(
    'a port taken by this folder’s own app: the same offer, never first as a failed start',
    async () => {
      const shop = scratch('shop')
      const { url } = await outsideApp(shop)
      const { server, states } = await start(shop, taken(url), 1)
      expect(server.state).toMatchObject({ status: 'exited', exitCode: 1, url: null })
      expect(server.state.alreadyRunning).toEqual({ url, canStop: true })
      expect(states.filter((state) => state.status === 'exited' && !state.alreadyRunning)).toEqual(
        [],
      )
      expect(server.failureCause()).toBe('already_running')
      // One that ended well, or names no port, says as much as it can.
      expect((await start(shop, taken(url), 0)).server.state.alreadyRunning?.canStop).toBe(false)
      const unnamed = await start(shop, ['OSError: [Errno 48] Address already in use'], 1)
      expect(unnamed.server.state.alreadyRunning?.url).toBe(url)
    },
    SLOW * 3,
  )

  test(
    'a port taken by another project, or by something else of its own: a failed start, as it says',
    async () => {
      const shop = scratch('shop')
      const theirs = await outsideApp(scratch('other'))
      const failed = { status: 'exited', exitCode: 1, alreadyRunning: null }
      const { server } = await start(shop, taken(theirs.url), 1)
      expect(server.state).toMatchObject(failed)
      expect(server.state.errorLine).toContain('address already in use')
      expect(server.failureCause()).toBe('port_taken')
      // Its own app is up, but at another port than the one it couldn't have.
      await outsideApp(shop)
      expect((await start(shop, taken(theirs.url), 1)).server.state).toMatchObject(failed)
      // Nor for a start that failed for another reason, with its own app up.
      const nothing = () => Promise.resolve(null)
      const { server: other } = await start(shop, ['Error: no database'], 1, nothing)
      expect(other.state).toMatchObject(failed)
    },
    SLOW * 3,
  )

  test('gone again by then, it’s a failed start like any other', async () => {
    const { server } = await start(scratch('shop'), refusal('http://localhost:9'), 1)
    expect(server.state).toMatchObject({ status: 'exited', exitCode: 1, alreadyRunning: null })
    expect(server.state.errorLine).not.toBe('')
  })
})
