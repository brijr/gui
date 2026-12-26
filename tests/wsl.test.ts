import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as acp from '@agentclientprotocol/sdk'
import { refusesWindowsFolder } from '../src/main/agent-protocol'
import { installCommand } from '../src/main/setup'
import { runsInWsl, startInWsl, wslFolder } from '../src/main/wsl'

const folder = (path: string) => wslFolder(path, true)

describe('a folder inside WSL', () => {
  test('is known by either of its names, in any case, with either slash', () => {
    const app = { distro: 'Ubuntu-24.04', path: '/home/dev/app' }
    expect(folder('\\\\wsl.localhost\\Ubuntu-24.04\\home\\dev\\app')).toEqual(app)
    expect(folder('\\\\wsl$\\Ubuntu-24.04\\home\\dev\\app')).toEqual(app)
    expect(folder('\\\\WSL.LocalHost\\Ubuntu-24.04\\home\\dev\\app\\')).toEqual(app)
    expect(folder('\\\\WSL$\\Ubuntu-24.04\\home\\dev\\app')).toEqual(app)
    expect(folder('//wsl.localhost/Ubuntu-24.04/home/dev/app')).toEqual(app)
    expect(folder('//wsl$/Ubuntu-24.04/home/dev/app/')).toEqual(app)
    expect(folder('\\\\?\\UNC\\wsl.localhost\\Ubuntu-24.04\\home\\dev\\app')).toEqual(app)
  })

  test('can be the top of the file system, and have any name', () => {
    expect(folder('\\\\wsl$\\Debian')).toEqual({ distro: 'Debian', path: '/' })
    expect(folder('\\\\wsl$\\Debian\\')).toEqual({ distro: 'Debian', path: '/' })
    expect(folder('\\\\wsl$\\My Linux\\srv\\my app')).toEqual({
      distro: 'My Linux',
      path: '/srv/my app',
    })
  })

  // Windows has no `"`, `:` or `?` in a name, so it shows Linux's as private characters.
  test('gets back the characters Windows can’t have in a name', () => {
    expect(folder('\\\\wsl$\\Ubuntu\\home\\a\uf022b\uf022\uf03a\uf03f')?.path).toBe('/home/a"b":?')
  })

  test('is nowhere else', () => {
    for (const path of [
      'C:\\Users\\dev\\app',
      'C:\\wsl.localhost\\Ubuntu\\app',
      '\\\\server\\share\\app',
      '\\\\wsl.localhost.example\\Ubuntu\\app',
      '\\\\wsl.localhost',
      '\\\\wsl.localhost\\',
      '\\wsl.localhost\\Ubuntu\\app',
      '/home/dev/app',
      '/mnt/wsl/app',
    ]) {
      expect(folder(path)).toBeNull()
    }
  })

  test('is a Windows thing: elsewhere no path is one', () => {
    expect(wslFolder('//wsl.localhost/Ubuntu/home/dev/app', false)).toBeNull()
  })
})

describe('a start command that runs in WSL by itself', () => {
  test('starts with wsl', () => {
    for (const command of [
      'wsl npm run dev',
      'wsl.exe -d Ubuntu --cd /home/dev/app -- npm run dev',
      '  WSL -e sh -c "npm run dev"',
    ]) {
      expect(runsInWsl(command)).toBe(true)
    }
  })

  test('isn’t one that runs something else, or something on Windows first', () => {
    for (const command of [
      'npm run dev',
      'wslview http://localhost:3000',
      'wsl',
      'npm install && wsl npm run dev',
      'echo wsl',
      'cmd /c wsl npm run dev',
    ]) {
      expect(runsInWsl(command)).toBe(false)
    }
  })
})

describe('the command to run in WSL', () => {
  const start = (
    root: string,
    devCommand: string,
    appDir: string | null = null,
    installs: { dir: string; command: string }[] = [],
  ) => startInWsl(root, { devCommand, appDir }, installs)

  test('goes to the folder and starts the app', () => {
    expect(start('/home/dev/app', 'npm run dev')).toBe('cd /home/dev/app && npm run dev')
  })

  test('installs first where that’s needed, with the project’s own package manager', () => {
    for (const pm of ['npm', 'pnpm', 'yarn', 'bun'] as const) {
      expect(
        start('/srv/app', `${pm} run dev`, null, [{ dir: '', command: installCommand(pm) }]),
      ).toBe(`cd /srv/app && ${pm} install && ${pm} run dev`)
    }
  })

  test('installs and starts in the folders inside it that need it', () => {
    expect(start('/srv/app', 'pnpm run dev', 'apps/web')).toBe(
      'cd /srv/app/apps/web && pnpm run dev',
    )
    expect(
      start('/srv/app', 'npm run dev', 'web', [
        { dir: '', command: 'pnpm install' },
        { dir: 'web', command: 'npm install' },
      ]),
    ).toBe('cd /srv/app && pnpm install && cd /srv/app/web && npm install && npm run dev')
    expect(start('/', 'npm run dev', 'web')).toBe('cd /web && npm run dev')
  })

  test('quotes a folder name a shell would read as more than a name', () => {
    expect(start('/srv/my app', 'npm run dev')).toBe("cd '/srv/my app' && npm run dev")
    expect(start("/srv/it's $HOME", 'npm run dev')).toBe("cd '/srv/it'\\''s $HOME' && npm run dev")
  })
})

describe('the command, pasted into a shell', () => {
  let dir = ''
  beforeEach(() => {
    dir = mkdtempSync(join(realpathSync(tmpdir()), 'gui-wsl-'))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  const awkward = [
    'plain',
    'my app',
    "it's",
    'a "quoted" one',
    '$HOME',
    '$(touch pwned)',
    '`touch pwned`',
    'a;touch pwned',
    'a&&b|c',
    'back\\slash',
    '~',
    '-dash',
    '*',
    '!!',
    'é ☃',
    // What a terminal takes as Ctrl+C or Return as it's pasted never gets there.
    'a\u0003touch pwned\rb',
    'a\ntouch pwned\nb',
  ]
  test.skipIf(process.platform === 'win32')('ends up in the folder it names', () => {
    for (const name of awkward) {
      const root = join(dir, name)
      mkdirSync(join(root, name), { recursive: true })
      const command = startInWsl(root, { devCommand: 'pwd', appDir: name }, [])
      // biome-ignore lint/suspicious/noControlCharactersInRegex: the point of it
      expect(command).not.toMatch(/[\u0000-\u001f\u007f]/)
      const out = execFileSync('/bin/bash', ['-c', command], { cwd: dir, encoding: 'utf8' })
      expect(out).toBe(`${join(root, name)}\n`)
    }
  })
})

describe('an agent that runs in WSL', () => {
  const refusal = (message: string) => new acp.RequestError(-32602, message, { field: 'cwd' })
  const cwd = 'C:\\Users\\never\\AppData\\Roaming\\Gui\\agent-check'

  // OpenCode 2.6.7's words, from issue #89.
  test('is known by not taking a Windows folder for a full path', () => {
    const error = refusal(`Invalid params: cwd must be an absolute path: ${cwd}`)
    expect(refusesWindowsFolder(error, cwd, true)).toBe(true)
  })

  test('isn’t known by any other error, a folder of Linux’s, or another system', () => {
    const error = refusal(`Invalid params: cwd must be an absolute path: ${cwd}`)
    expect(refusesWindowsFolder(error, cwd, false)).toBe(false)
    expect(refusesWindowsFolder(error, '/home/dev', true)).toBe(false)
    for (const other of ['Invalid params', 'Authentication required', 'cwd does not exist']) {
      expect(refusesWindowsFolder(refusal(other), cwd, true)).toBe(false)
    }
    expect(refusesWindowsFolder(new Error('cwd must be an absolute path: .'), cwd, true)).toBe(
      false,
    )
  })
})
