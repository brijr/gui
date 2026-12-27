import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ProjectInfo } from '../src/shared/types'

let userData = ''
mock.module('electron', () => ({ app: { getPath: () => userData } }))

const { DevServer } = await import('../src/main/dev-server')
const {
  getStartCommand,
  resolveProject,
  saveStartCommand,
  validateStartCommand,
  validateStartCommandUrl,
} = await import('../src/main/start-commands')
const { needsNode } = await import('../src/main/tab-helpers')

const dirs: string[] = []
const scratch = () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'gui-start-commands-'))
  dirs.push(dir)
  return dir
}

beforeEach(() => {
  userData = scratch()
})

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

test('a line that comes in pieces, colors and all, is read whole', () => {
  const dev = new DevServer(scratch())
  const lines: string[] = []
  dev.on('line', (line) => lines.push(line))
  const reader = dev as unknown as { onData(chunk: string): void }
  for (const chunk of ['  Local: \x1b[3', '6mhttp://local', 'host:4321/\x1b[0m\r', '\nready\n'])
    reader.onData(chunk)
  expect(lines).toEqual(['Local: http://localhost:4321/', 'ready'])
})

describe('validateStartCommandUrl', () => {
  test('accepts loopback addresses and normalizes missing schemes', () => {
    expect(validateStartCommandUrl('localhost:3000')).toEqual({ url: 'http://localhost:3000/' })
    expect(validateStartCommandUrl('http://127.0.0.1:4000/design-system')).toEqual({
      url: 'http://127.0.0.1:4000/design-system',
    })
    expect(validateStartCommandUrl('http://[::1]:5173/')).toEqual({ url: 'http://[::1]:5173/' })
  })

  test('rejects addresses on another machine, in words for a person', () => {
    for (const remote of [
      'http://mbp-strive:4000/design-system',
      'http://mbp-strive.taile0f16.ts.net:4000',
      'https://example.com',
      '100.64.0.10:4000',
    ]) {
      const checked = validateStartCommandUrl(remote)
      expect('error' in checked).toBe(true)
      if ('error' in checked) {
        expect(checked.error).toContain('http://localhost:3000')
        expect(checked.error).not.toContain('gui_open_url')
      }
    }
  })
})

describe('validateStartCommand attach mode', () => {
  test('accepts loopback URLs with optional path and normalizes missing schemes', async () => {
    const root = scratch()
    expect(await validateStartCommand(root, { mode: 'attach', url: 'localhost:4006' })).toEqual({
      mode: 'attach',
      url: 'http://localhost:4006/',
      logFile: null,
    })
    expect(
      await validateStartCommand(root, {
        mode: 'attach',
        url: 'http://127.0.0.1:4006/marketplace/funds',
      }),
    ).toEqual({
      mode: 'attach',
      url: 'http://127.0.0.1:4006/marketplace/funds',
      logFile: null,
    })
    expect(await validateStartCommand(root, { mode: 'attach', url: 'http://[::1]:4006/' })).toEqual(
      {
        mode: 'attach',
        url: 'http://[::1]:4006/',
        logFile: null,
      },
    )
  })

  test('rejects missing or non-loopback attach URLs', async () => {
    const root = scratch()
    await expect(validateStartCommand(root, { mode: 'attach', url: '   ' })).rejects.toThrow(
      'Enter the address',
    )
    await expect(
      validateStartCommand(root, { mode: 'attach', url: 'http://example.com:4006' }),
    ).rejects.toThrow('address must be on')
  })

  test('validates optional logFile paths safely', async () => {
    const root = scratch()
    const outside = scratch()
    mkdirSync(join(root, 'log'), { recursive: true })
    symlinkSync(outside, join(root, 'escape'))

    expect(
      await validateStartCommand(root, {
        mode: 'attach',
        url: 'http://127.0.0.1:4006',
        logFile: '   ',
      }),
    ).toEqual({ mode: 'attach', url: 'http://127.0.0.1:4006/', logFile: null })

    await expect(
      validateStartCommand(root, {
        mode: 'attach',
        url: 'http://127.0.0.1:4006',
        logFile: 'log/dev.log\nsecond',
      }),
    ).rejects.toThrow('one line')

    await expect(
      validateStartCommand(root, {
        mode: 'attach',
        url: 'http://127.0.0.1:4006',
        logFile: 'log/dev\0.log',
      }),
    ).rejects.toThrow('one line')

    // Not-yet-created relative log file inside project is allowed.
    expect(
      await validateStartCommand(root, {
        mode: 'attach',
        url: 'http://127.0.0.1:4006',
        logFile: './log/dev.log',
      }),
    ).toEqual({ mode: 'attach', url: 'http://127.0.0.1:4006/', logFile: 'log/dev.log' })

    // Traversal and symlink escape outside the project root are rejected.
    await expect(
      validateStartCommand(root, {
        mode: 'attach',
        url: 'http://127.0.0.1:4006',
        logFile: '../outside.log',
      }),
    ).rejects.toThrow('in this project')

    await expect(
      validateStartCommand(root, {
        mode: 'attach',
        url: 'http://127.0.0.1:4006',
        logFile: 'escape/dev.log',
      }),
    ).rejects.toThrow('in this project')

    // Absolute paths are accepted as user/approval-gated paths.
    const absLog = join(outside, 'phoenix.log')
    expect(
      await validateStartCommand(root, {
        mode: 'attach',
        url: 'http://127.0.0.1:4006',
        logFile: absLog,
      }),
    ).toEqual({ mode: 'attach', url: 'http://127.0.0.1:4006/', logFile: absLog })
  })

  test('connecting keeps the start command it takes the place of, through a change of address', async () => {
    const root = scratch()
    const command = { command: 'bin/dev', dir: null, url: 'http://localhost:3000/' }
    const at = (port: number) =>
      ({ mode: 'attach', url: `http://localhost:${port}/`, logFile: null }) as const
    await saveStartCommand(root, at(4000))
    expect(await getStartCommand(root)).toEqual(at(4000))
    await saveStartCommand(root, command)
    await saveStartCommand(root, at(4000))
    expect(await getStartCommand(root)).toEqual({ ...at(4000), previous: command })
    await saveStartCommand(root, at(5000))
    expect(await getStartCommand(root)).toEqual({ ...at(5000), previous: command })
    await saveStartCommand(root, null)
    expect(await getStartCommand(root)).toBeNull()
  })

  test('keeps spawn records backward compatible without writing mode', async () => {
    const root = scratch()
    const saved = await validateStartCommand(root, {
      command: 'npm run dev',
      dir: null,
      url: null,
    })
    expect(saved).toEqual({ command: 'npm run dev', dir: null, url: null })
    expect('mode' in saved).toBe(false)

    writeFileSync(
      join(userData, 'start-commands.json'),
      JSON.stringify({ [root]: { command: 'bun run dev', dir: null, url: null } }),
    )
    expect(await getStartCommand(root)).toEqual({ command: 'bun run dev', dir: null, url: null })
  })

  test('resolveProject returns choosing: false and devCommand: null for attached projects, and needsNode is false', async () => {
    const root = scratch()
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'demo', scripts: { dev: 'vite' } }),
    )
    await saveStartCommand(root, {
      mode: 'attach',
      url: 'http://127.0.0.1:4006/marketplace/funds',
      logFile: null,
    })
    const resolved = await resolveProject(root, null)
    expect(resolved.choosing).toBe(false)
    expect(resolved.project.devCommand).toBeNull()
    expect(resolved.project.devScript).toBeNull()
    expect(resolved.project.appDir).toBeNull()
    expect(resolved.project.expo).toBeNull()
    expect(resolved.project.custom).toEqual({
      mode: 'attach',
      url: 'http://127.0.0.1:4006/marketplace/funds',
      logFile: null,
    })
    expect(needsNode(resolved.project, [])).toBe(false)
    const info: ProjectInfo = resolved.project
    expect(info.custom?.mode).toBe('attach')
  })

  test('rejects backslash absolute paths, dangling symlinks, directories, paths under files, and secret files', async () => {
    const root = scratch()
    const outside = scratch()
    mkdirSync(join(root, 'logs'))
    writeFileSync(join(root, 'package.json'), '{}')
    writeFileSync(join(root, '.env'), 'SECRET=1')
    symlinkSync(join(outside, 'does-not-exist.log'), join(root, 'logs', 'dangling.log'))

    if (process.platform !== 'win32') {
      await expect(
        validateStartCommand(root, {
          mode: 'attach',
          url: 'http://127.0.0.1:4006',
          logFile: '\\etc\\passwd',
        }),
      ).rejects.toThrow(/in this project/)
    }
    await expect(
      validateStartCommand(root, {
        mode: 'attach',
        url: 'http://127.0.0.1:4006',
        logFile: 'logs/dangling.log',
      }),
    ).rejects.toThrow(/in this project/)
    await expect(
      validateStartCommand(root, {
        mode: 'attach',
        url: 'http://127.0.0.1:4006',
        logFile: 'logs',
      }),
    ).rejects.toThrow(/folder/)
    await expect(
      validateStartCommand(root, {
        mode: 'attach',
        url: 'http://127.0.0.1:4006',
        logFile: 'package.json/dev.log',
      }),
    ).rejects.toThrow(/valid file path/)
    await expect(
      validateStartCommand(root, {
        mode: 'attach',
        url: 'http://127.0.0.1:4006',
        logFile: '.env',
      }),
    ).rejects.toThrow(/can’t be used/)
    // A full path into the project stays in it too: `gui --log-file` sends one.
    writeFileSync(join(outside, 'private.txt'), 'private')
    symlinkSync(join(outside, 'private.txt'), join(root, 'logs', 'linked.log'))
    symlinkSync(root, join(outside, 'alias'))
    for (const logFile of [
      join(root, 'logs', 'linked.log'),
      join(outside, 'alias', 'logs', 'linked.log'),
    ]) {
      await expect(
        validateStartCommand(root, { mode: 'attach', url: 'http://127.0.0.1:4006', logFile }),
      ).rejects.toThrow(/in this project/)
    }
    const normalizedAbs = await validateStartCommand(root, {
      mode: 'attach',
      url: 'http://127.0.0.1:4006',
      logFile: join(root, 'logs', '..', 'logs', 'app.log'),
    })
    expect(normalizedAbs).toEqual({
      mode: 'attach',
      url: 'http://127.0.0.1:4006/',
      logFile: 'logs/app.log',
    })
  })

  test('refuses an attach address with a user name or password in it', async () => {
    await expect(
      validateStartCommand(scratch(), { mode: 'attach', url: 'http://me:secret@localhost:4006' }),
    ).rejects.toThrow(/user name and password/)
  })
})

describe('DevServer.start with non-loopback custom URL', () => {
  test('fails immediately with an error instead of spawning or stopping silently', async () => {
    const server = new DevServer(tmpdir())
    try {
      await server.start('echo should-not-run', 'http://mbp-strive:4000/design-system')
      expect(server.state.status).toBe('exited')
      expect(server.state.url).toBeNull()
      expect(server.state.errorLine).toContain('address must be on')
      expect(server.state.lastLine).toContain('address must be on')
      expect(server.logs()).toContain('address must be on')
      expect(server.logs()).not.toContain('should-not-run')
    } finally {
      await server.dispose()
    }
  })
})
