import { afterEach, beforeEach, describe, expect, jest, mock, spyOn, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { IS_LINUX, IS_WINDOWS } from '../src/shared/platform'

// Gui's own Node.js lives under userData; here, nowhere it's installed.
const userData = join(tmpdir(), 'gui-shell-env-no-user-data')
const app = { isPackaged: false, getPath: () => userData }
mock.module('electron', () => ({ app }))
const { loginShellPath, readLoginShell, shellEnvLoader } = await import('../src/main/shell-env')
const { nodeBinDir, nodeExecutable } = await import('../src/main/node-paths')
const { readRegistryPath, registryPath } = await import('../src/main/windows-processes')

/** What `$SHELL -ilc` prints: profile noise, the marker, then the env, NUL-separated. */
const shellOutput = (env: Record<string, string>) =>
  `Welcome!\n__GUI_ENV__${Object.entries(env)
    .map(([k, v]) => `${k}=${v}`)
    .join('\0')}\0`

/** A shell read the test answers by hand, recording each call's time limit. */
function fakeShell() {
  const calls: { timeoutMs: number; answer: (output: string | null) => void }[] = []
  const read = (timeoutMs: number) =>
    new Promise<string | null>((resolve) => calls.push({ timeoutMs, answer: resolve }))
  return { read, calls }
}

const tick = () => new Promise((resolve) => setImmediate(resolve))

let home: string
let savedGuiPath: string | undefined
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'gui-shell-env-'))
  savedGuiPath = process.env.GUI_PATH
  delete process.env.GUI_PATH
  spyOn(console, 'log').mockImplementation(() => {})
  spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(async () => {
  jest.useRealTimers()
  mock.restore()
  if (savedGuiPath === undefined) delete process.env.GUI_PATH
  else process.env.GUI_PATH = savedGuiPath
  await rm(home, { recursive: true, force: true })
})

describe('PATH filtering', () => {
  test('drops relative and empty PATH entries while keeping absolute ones', async () => {
    const bin = join(home, 'bin')
    await mkdir(bin, { recursive: true })
    process.env.GUI_PATH = ['.', '', './node_modules/.bin', bin].join(delimiter)
    const loader = shellEnvLoader(async () => shellOutput({}), home)
    const env = await loader.get()
    expect(env.PATH?.split(delimiter)).toEqual([bin])
  })

  // On a Mac each lookup in there waits for the automounter, and freezes the windows meanwhile.
  test("adds Linux Homebrew's folder only on Linux", async () => {
    const env = await shellEnvLoader(async () => shellOutput({ PATH: '/usr/bin' }), home).get()
    const path = env.PATH?.split(delimiter) ?? []
    expect(path.some((dir) => dir.startsWith('/home/'))).toBe(IS_LINUX)
    expect(path.includes('/opt/homebrew/bin')).toBe(!IS_WINDOWS)
  })
})

describe('NODE_OPTIONS', () => {
  const saved = process.env.NODE_OPTIONS
  beforeEach(() => {
    process.env.NODE_OPTIONS = '--inspect'
  })
  afterEach(() => {
    if (saved === undefined) delete process.env.NODE_OPTIONS
    else process.env.NODE_OPTIONS = saved
  })
  const options = async (output: string | null) =>
    (await shellEnvLoader(async () => output, home).get()).NODE_OPTIONS

  test.skipIf(IS_WINDOWS)("is the profile's, never the one Gui was started with", async () => {
    const own = '--max-old-space-size=8192'
    expect(await options(shellOutput({ NODE_OPTIONS: own }))).toBe(own)
    expect(await options(shellOutput({ PATH: '/usr/bin' }))).toBeUndefined()
    expect(await options(null)).toBeUndefined()
  })

  test.skipIf(!IS_WINDOWS)('on Windows is what the user set for every program', async () => {
    expect(await options(null)).toBe('--inspect')
  })
})

describe('GUI_E2E_AGENT_ENV', () => {
  const inherited = { CODEX_HOME: '/Users/me/.codex', GUI_E2E_AGENT_ENV: '{"CODEX_HOME":"/test"}' }
  const saved = Object.keys(inherited).map((key) => [key, process.env[key]] as const)
  beforeEach(() => Object.assign(process.env, inherited))
  afterEach(() => {
    app.isPackaged = false
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  const profile = shellOutput({ CODEX_HOME: '/from/profile', PATH: '/usr/bin' })
  const codexHome = async (output: string | null) =>
    (await shellEnvLoader(async () => output, home).get()).CODEX_HOME

  test("gives a test's agents a settings folder of their own, whatever the profile says", async () => {
    expect(await codexHome(profile)).toBe('/test')
    // The login shell didn't answer.
    expect(await codexHome(null)).toBe('/test')
  })

  test('empty changes nothing', async () => {
    process.env.GUI_E2E_AGENT_ENV = ''
    expect(await codexHome(null)).toBeUndefined()
  })

  test('is ignored in the packaged app', async () => {
    app.isPackaged = true
    expect(await codexHome(null)).toBeUndefined()
    if (process.platform !== 'win32') expect(await codexHome(profile)).toBe('/from/profile')
  })
})

// Windows has no login shell (shell-env.ts reads process.env directly instead of spawning $SHELL).
describe.skipIf(process.platform === 'win32')("the login shell's environment", () => {
  test('a shell that answers in time is used, read once, with no retry', async () => {
    const shell = fakeShell()
    const loader = shellEnvLoader(shell.read, home)
    const pending = loader.get()
    expect(loader.get()).toBe(pending)
    shell.calls[0].answer(shellOutput({ PATH: '/Users/me/.nvm/versions/node/v22/bin:/usr/bin' }))
    const env = await pending
    expect(env.PATH?.split(':')[0]).toBe('/Users/me/.nvm/versions/node/v22/bin')
    // What a project's command gets back once its own login shell's profile has run.
    expect(loginShellPath(env)).toBe(env.PATH ?? null)
    await tick()
    expect(shell.calls.map((c) => c.timeoutMs)).toEqual([60_000])
  })

  test('a slow shell: the fallback now, the real env for what starts after it answers', async () => {
    await mkdir(join(home, '.bun/bin'), { recursive: true })
    await mkdir(join(home, '.local/bin'), { recursive: true })
    jest.useFakeTimers()
    const shell = fakeShell()
    const loader = shellEnvLoader(shell.read, home)
    let arrived = 0
    loader.onArrived(() => arrived++)
    let ready = false
    const pending = loader.get()
    void pending.then(() => {
      ready = true
    })
    jest.advanceTimersByTime(7999)
    await Promise.resolve()
    expect(ready).toBe(false)
    jest.advanceTimersByTime(1)
    const env = await pending
    jest.useRealTimers()
    const fallback = env.PATH?.split(':') ?? []
    // Tools installed for this user, when they exist, and the usual folders.
    expect(fallback).toContain(join(home, '.bun/bin'))
    expect(fallback).toContain(join(home, '.local/bin'))
    expect(fallback).not.toContain(join(home, '.volta/bin'))
    expect(fallback).toContain('/usr/local/bin')
    expect(console.warn).toHaveBeenCalledTimes(1)
    // A guess: a command's own profile knows better, so its PATH isn't put back over it.
    expect(loginShellPath(env)).toBeNull()

    // The same shell goes on in the background; meanwhile a runtime is added.
    expect(shell.calls).toHaveLength(1)
    await loader.addToPath('/gui/node/bin')
    expect(arrived).toBe(0)
    shell.calls[0].answer(shellOutput({ PATH: '/Users/me/.nvm/bin:/usr/bin', NVM_DIR: '/n' }))
    await tick()

    // The same object, now the real env: later spawns (and holders of it) get it.
    expect(await loader.get()).toBe(env)
    const real = env.PATH?.split(':') ?? []
    expect(real[0]).toBe('/Users/me/.nvm/bin')
    expect(real).toContain('/gui/node/bin')
    expect(real).not.toContain(join(home, '.bun/bin'))
    expect(env.NVM_DIR).toBe('/n')
    expect(loginShellPath(env)).toBe(env.PATH ?? null)
    expect(loginShellPath({ ...env })).toBeNull()
    expect(arrived).toBe(1)
    expect(console.log).toHaveBeenCalledTimes(1)
  })

  test('a shell that never answers keeps the fallback and tells no one', async () => {
    jest.useFakeTimers()
    const shell = fakeShell()
    const loader = shellEnvLoader(shell.read, home)
    let arrived = 0
    loader.onArrived(() => arrived++)
    const pending = loader.get()
    jest.advanceTimersByTime(8000)
    const env = await pending
    jest.useRealTimers()
    const before = env.PATH
    shell.calls[0].answer(null)
    await tick()
    expect(env.PATH).toBe(before)
    expect(arrived).toBe(0)
    expect(shell.calls).toHaveLength(1)
    expect(console.warn).toHaveBeenCalledTimes(2)
  })

  test('a shell that failed is read once more', async () => {
    const shell = fakeShell()
    const loader = shellEnvLoader(shell.read, home)
    const pending = loader.get()
    shell.calls[0].answer(null)
    const env = await pending
    expect(shell.calls).toHaveLength(2)
    shell.calls[1].answer(shellOutput({ PATH: '/from/profile' }))
    await tick()
    expect(env.PATH?.split(':')[0]).toBe('/from/profile')
  })

  test('a listener that throws does not stop the others', async () => {
    const shell = fakeShell()
    const loader = shellEnvLoader(shell.read, home)
    let reached = false
    spyOn(console, 'error').mockImplementation(() => {})
    loader.onArrived(() => {
      throw new Error('boom')
    })
    loader.onArrived(() => {
      reached = true
    })
    const pending = loader.get()
    shell.calls[0].answer(null)
    await pending
    shell.calls[1].answer(shellOutput({ PATH: '/usr/bin' }))
    await tick()
    expect(reached).toBe(true)
  })
})

describe.skipIf(process.platform === 'win32')('running the login shell', () => {
  const savedShell = process.env.SHELL
  const pids: number[] = []
  afterEach(() => {
    if (savedShell === undefined) delete process.env.SHELL
    else process.env.SHELL = savedShell
    for (const pid of pids.splice(0)) if (alive(pid)) process.kill(pid, 'SIGKILL')
  })
  const alive = (pid: number) => {
    try {
      return process.kill(pid, 0)
    } catch {
      return false
    }
  }
  /** Makes $SHELL one whose `profile` runs before the command it's given (`-ilc`). */
  async function useShell(profile: string) {
    process.env.SHELL = join(home, 'shell')
    await writeFile(
      process.env.SHELL,
      `#!/bin/sh\ncd '${home}'\nPROFILE=read\nexport PROFILE\n${profile}\neval "$2"\n`,
      { mode: 0o755 },
    )
  }
  const pidIn = async (file: string) => {
    const pid = Number(await readFile(join(home, file), 'utf8'))
    pids.push(pid)
    return pid
  }

  test('ends one that ignores being asked to stop', async () => {
    await useShell("trap '' TERM\necho $$ > shell-pid\nwhile :; do sleep 0.05; done")
    expect(await readLoginShell(1000)).toBeNull()
    expect(alive(await pidIn('shell-pid'))).toBe(false)
  })

  test('has its answer while something the profile started holds the output open', async () => {
    await useShell('sleep 60 &\necho $! > left-pid')
    const env = await shellEnvLoader(readLoginShell, home).get()
    expect(env.PROFILE).toBe('read')
    expect(loginShellPath(env)).not.toBeNull()
    expect(alive(await pidIn('left-pid'))).toBe(true)
  })

  test('a shell that prints the command it runs is still read to the end', async () => {
    await useShell('printf "%s" "$2"')
    expect((await shellEnvLoader(readLoginShell, home).get()).PROFILE).toBe('read')
  })

  test('a shell that prints no end mark is read by how it ended', async () => {
    await useShell('printf() { case $1 in *END__) ;; *) command printf "$1" ;; esac; }')
    expect((await shellEnvLoader(readLoginShell, home).get()).PROFILE).toBe('read')
    await useShell(
      'printf() { case $1 in *END__) ;; *) command printf "$1" ;; esac; }\ntrap "exit 3" EXIT',
    )
    expect(await readLoginShell(10_000)).toBeNull()
  })

  test('a profile that asks something isn’t waited for: it goes on without an answer', async () => {
    await useShell('printf "Update? [y/n] "\nread answer\nexport ANSWER="$answer"')
    const env = await shellEnvLoader(readLoginShell, home).get()
    expect(env).toMatchObject({ PROFILE: 'read', ANSWER: '' })
    expect(loginShellPath(env)).not.toBeNull()
  })

  test('a profile that ends the shell gave no environment, whatever it exits with', async () => {
    await useShell('echo Bye\nexit 0')
    expect(await readLoginShell(10_000)).toBeNull()
  })
})

describe('reading it again for a program that was missing', () => {
  const dir = (name: string) => join(home, name)
  /** What a read answers for these folders: on Windows the PATH itself, from the registry. */
  const answer = (dirs: string[], env: Record<string, string> = {}) => {
    const path = dirs.join(delimiter)
    return IS_WINDOWS ? path : shellOutput({ PATH: path, ...env })
  }
  const has = (name: string) => async (env: NodeJS.ProcessEnv) =>
    (env.PATH ?? '').split(delimiter).includes(dir(name))
  let savedPath: string | undefined
  beforeEach(() => {
    savedPath = process.env.PATH
  })
  afterEach(() => {
    process.env.PATH = savedPath
  })
  /** A loader whose environment was read, with these folders. */
  async function ready(dirs: string[], env: Record<string, string> = {}) {
    process.env.PATH = dirs.map(dir).join(delimiter)
    const shell = fakeShell()
    const loader = shellEnvLoader(shell.read, home)
    const pending = loader.get()
    if (!IS_WINDOWS) shell.calls.shift()?.answer(answer(dirs.map(dir), env))
    let arrived = 0
    loader.onArrived(() => arrived++)
    return { loader, calls: shell.calls, env: await pending, arrived: () => arrived }
  }

  test('its folder comes first, in the same env object, and nothing there was is lost', async () => {
    const { loader, calls, env, arrived } = await ready(['old', 'only-before'], { KEPT: 'yes' })
    await loader.addToPath(dir('added'))
    const done = loader.refresh(has('new'), false)
    await tick()
    calls[0].answer(answer([dir('new'), dir('old')], { NEW: '1' }))
    await done
    expect(await loader.get()).toBe(env)
    const path = env.PATH?.split(delimiter) ?? []
    expect(path.slice(0, 2)).toEqual([dir('new'), dir('old')])
    expect(path).toContain(dir('only-before'))
    expect(path).toContain(dir('added'))
    expect(new Set(path).size).toBe(path.length)
    if (!IS_WINDOWS) expect([env.KEPT, env.NEW]).toEqual(['yes', '1'])
    expect(loginShellPath(env)).toBe(IS_WINDOWS ? null : (env.PATH ?? null))
    expect(arrived()).toBe(1)
  })

  test('an answer without the program, or none, changes nothing and tells no one', async () => {
    const { loader, calls, env, arrived } = await ready(['old'], { KEPT: 'yes' })
    const before = { ...env }
    const outputs = [null, answer([dir('other')], { KEPT: 'no' })]
    for (const output of outputs) {
      const done = loader.refresh(has('new'), false)
      await tick()
      calls.shift()?.answer(output)
      await done
    }
    expect(env).toEqual(before)
    expect(arrived()).toBe(0)
  })

  test('a check that fails leaves the others theirs', async () => {
    const { loader, calls, env } = await ready(['old'])
    const all = [
      loader.refresh(async () => {
        throw new Error('project gone')
      }, false),
      loader.refresh(has('new'), false),
    ]
    await tick()
    calls[0].answer(answer([dir('new')]))
    await Promise.all(all)
    expect(await has('new')(env)).toBe(true)
  })

  test('one read at a time, and none so soon after the last unless asked for', async () => {
    const { loader, calls } = await ready(['old'])
    // Straight after the first read; Windows has read nothing yet.
    if (!IS_WINDOWS) {
      await loader.refresh(has('new'), true)
      expect(calls).toHaveLength(0)
    }
    const all = Array.from({ length: 60 }, () => loader.refresh(has('new'), false))
    await tick()
    expect(calls).toHaveLength(1)
    calls[0].answer(null)
    await Promise.all(all)
    await loader.refresh(has('new'), true)
    expect(calls).toHaveLength(1)
    const clicked = loader.refresh(has('new'), false)
    await tick()
    expect(calls).toHaveLength(2)
    calls[1].answer(null)
    await clicked
    // A clock that's ahead but goes on: whatever waits for a stopped one never ends.
    const { now } = performance
    performance.now = () => now.call(performance) + 3100
    try {
      void loader.refresh(has('new'), true)
      await tick()
    } finally {
      performance.now = now
    }
    expect(calls).toHaveLength(3)
  })

  test.skipIf(IS_WINDOWS)('joins the first read when that one is late', async () => {
    const shell = fakeShell()
    const loader = shellEnvLoader(shell.read, home)
    const pending = loader.get()
    shell.calls[0].answer(null)
    const env = await pending
    const done = loader.refresh(has('new'), false)
    await tick()
    expect(shell.calls).toHaveLength(2)
    // The shell's own is better than the fallback, with the program or without.
    shell.calls[1].answer(answer([dir('other')]))
    await done
    expect(await has('other')(env)).toBe(true)
  })

  test("Gui's own Node.js stays behind every folder of the user's", async () => {
    const own = nodeBinDir()
    const { loader, calls, env } = await ready(['old'])
    await loader.addToPath(own)
    const exe = nodeExecutable()
    await mkdir(join(exe, '..'), { recursive: true })
    await writeFile(exe, '')
    try {
      const done = loader.refresh(has('new'), false)
      await tick()
      calls[0].answer(answer([dir('new')]))
      await done
      expect(env.PATH?.split(delimiter).at(-1)).toBe(own)
    } finally {
      await rm(userData, { recursive: true, force: true })
    }
  })
})

describe("the PATH in Windows' registry", () => {
  const lines = (entries: string[]) =>
    entries.map((entry) => [...entry].map((c) => c.charCodeAt(0)).join(' ')).join('\r\n')

  test("the computer's folders, then the user's, with the names in them filled in", () => {
    const path = registryPath(
      lines([
        'NVM_SYMLINK=C:\\old',
        'Path=C:\\Windows;C:\\Program Files\\nodejs\\',
        'PSPath=Microsoft.PowerShell.Core\\Registry',
        'NVM_SYMLINK=C:\\nvm4w\\nodejs',
        'Path=C:\\Users\\Jürgen 東\\bin;%NVM_Symlink%;%LocalAppData%\\pnpm;%NOBODY%\\x;C:\\100%',
      ]),
      { LOCALAPPDATA: 'C:\\Local' },
    )
    expect(path?.split(';')).toEqual([
      'C:\\Windows',
      'C:\\Program Files\\nodejs\\',
      'C:\\Users\\Jürgen 東\\bin',
      'C:\\nvm4w\\nodejs',
      'C:\\Local\\pnpm',
      '%NOBODY%\\x',
      'C:\\100%',
    ])
  })

  test('is null when there is none', () => {
    expect(registryPath('', {})).toBeNull()
    expect(registryPath(lines(['TEMP=C:\\Temp']), {})).toBeNull()
  })

  test.skipIf(!IS_WINDOWS)(
    'is read from the real one',
    async () => {
      const path = await readRegistryPath(60_000)
      expect(path?.toLowerCase()).toContain('\\windows\\system32')
      expect(path).not.toContain('%SystemRoot%')
    },
    90_000,
  )
})
