import { afterAll, afterEach, describe, expect, mock, test } from 'bun:test'
import { type ChildProcess, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import * as ports from '../src/main/ports'
import * as processes from '../src/main/process'
import { isOwnApp, namesFolder, RefusalReader, stopAppAt } from '../src/main/running-app'
import * as shellEnv from '../src/main/shell-env'
import { describeServer, startupFailure } from '../src/main/startup'
import { parseCharacters } from '../src/main/windows-processes'
import type { DevServerState, ProjectInfo } from '../src/shared/types'

// What starts here runs in a plain shell, not the login shell, and in pipes: Bun has no terminals.
const realShellEnv = { ...shellEnv }
const realProcess = { ...processes }
const realPorts = { ...ports }
let started = false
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
}))
afterAll(() => {
  mock.module('../src/main/ports', () => realPorts)
  mock.module('../src/main/shell-env', () => realShellEnv)
  mock.module('../src/main/process', () => realProcess)
})
const { DevServer } = await import('../src/main/dev-server')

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
const server = createServer((_, res) => res.end('hi'))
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

// PowerShell, asked whose app it is, takes seconds the first time.
const SLOW = process.platform === 'win32' ? 30_000 : 5000

describe('a start that finds the app running', () => {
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

  test('gone again by then, it’s a failed start like any other', async () => {
    const { server } = await start(scratch('shop'), refusal('http://localhost:9'), 1)
    expect(server.state).toMatchObject({ status: 'exited', exitCode: 1, alreadyRunning: null })
    expect(server.state.errorLine).not.toBe('')
  })
})
