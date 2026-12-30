import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const script = resolve(import.meta.dirname, '..', 'bin', 'gui')
let root: string
let stubExe: string
let argsFile: string

function runGui(args: string[], cwd: string) {
  return execFileSync('/bin/sh', [script, ...args], {
    cwd,
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: root,
      GUI_EXECUTABLE: stubExe,
      ARGS_FILE: argsFile,
    },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

async function readArgs(): Promise<string[]> {
  const deadline = Date.now() + 2000
  while (Date.now() < deadline) {
    try {
      const content = readFileSync(argsFile, 'utf8')
      if (content.length > 0) return content.split('\0').filter(Boolean)
    } catch {
      // nohup background stub may not have written yet
    }
    await new Promise((r) => setTimeout(r, 15))
  }
  throw new Error('Timed out waiting for stub GUI_EXECUTABLE to record argv')
}

function git(args: string[], cwd: string) {
  execFileSync('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
    stdio: 'ignore',
  })
}

function setupRepoWithWorktree() {
  const mainRepo = join(root, 'main-repo')
  const wtRepo = join(root, 'wt-feature')
  mkdirSync(mainRepo, { recursive: true })
  git(['init', '-b', 'main'], mainRepo)
  writeFileSync(join(mainRepo, 'README.md'), '# demo\n')
  git(['add', 'README.md'], mainRepo)
  git(['commit', '-m', 'init'], mainRepo)
  git(['worktree', 'add', '-b', 'feat', wtRepo], mainRepo)
  const subDir = join(wtRepo, 'lib', 'my_app_web', 'live')
  mkdirSync(subDir, { recursive: true })
  return {
    mainRepo: realpathSync(mainRepo),
    wtRepo: realpathSync(wtRepo),
    subDir: realpathSync(subDir),
  }
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'gui-cli-url-')))
  argsFile = join(root, 'args.bin')
  stubExe = join(root, 'fake-gui')
  writeFileSync(
    stubExe,
    `#!/bin/sh
printf '%s\\0' "$@" > "$ARGS_FILE"
`,
    { mode: 0o755 },
  )
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe.skipIf(process.platform === 'win32')('bin/gui --url and worktree detection', () => {
  describe.skipIf(process.platform === 'darwin')('Linux launcher forwarding', () => {
    test('auto-detects linked worktree root from a nested subdirectory with --url', async () => {
      const { wtRepo, subDir } = setupRepoWithWorktree()
      runGui(['--url', 'http://127.0.0.1:4006'], subDir)
      expect(await readArgs()).toEqual(['--gui-url=http://127.0.0.1:4006', wtRepo])
    })

    test('translates --url= and relative --log-file against caller cwd', async () => {
      const { wtRepo, subDir } = setupRepoWithWorktree()
      runGui(['--url=127.0.0.1:4006/funds', '--log-file', 'log/dev.log'], subDir)
      expect(await readArgs()).toEqual([
        '--gui-url=127.0.0.1:4006/funds',
        `--gui-log-file=${join(subDir, 'log/dev.log')}`,
        wtRepo,
      ])
    })

    test('opens the folder it runs in without --url, whatever is in it', async () => {
      const { wtRepo, subDir } = setupRepoWithWorktree()
      runGui([], subDir)
      expect(await readArgs()).toEqual([subDir])

      rmSync(argsFile, { force: true })
      const appDir = join(wtRepo, 'apps', 'web')
      mkdirSync(appDir, { recursive: true })
      writeFileSync(join(appDir, 'package.json'), '{}')
      runGui([], realpathSync(appDir))
      expect(await readArgs()).toEqual([realpathSync(appDir)])

      rmSync(argsFile, { force: true })
      const canvasDir = join(wtRepo, 'canvas-sub')
      mkdirSync(canvasDir, { recursive: true })
      writeFileSync(join(canvasDir, 'canvas.json'), '{}')
      runGui([], realpathSync(canvasDir))
      expect(await readArgs()).toEqual([realpathSync(canvasDir)])
    })

    test('preserves explicit [folder] argument', async () => {
      const { mainRepo, subDir } = setupRepoWithWorktree()
      runGui(['--url', 'localhost:4006', mainRepo], subDir)
      expect(await readArgs()).toEqual(['--gui-url=localhost:4006', mainRepo])
    })

    test('passes a name such as myapp.test on to Gui, which looks it up and asks', async () => {
      const { wtRepo, subDir } = setupRepoWithWorktree()
      runGui(['--url', 'https://myapp.test/admin'], subDir)
      expect(await readArgs()).toEqual(['--gui-url=https://myapp.test/admin', wtRepo])
    })

    test('passes on a number that may be a virtual machine’s, which Gui finds out', async () => {
      const { wtRepo, subDir } = setupRepoWithWorktree()
      for (const number of ['192.168.64.3', '10.211.55.3', '172.30.98.229', '198.19.249.204']) {
        rmSync(argsFile, { force: true })
        runGui(['--url', `http://${number}:3000/`], subDir)
        expect(await readArgs()).toEqual([`--gui-url=http://${number}:3000/`, wtRepo])
      }
    })

    test('accepts uppercase loopback URLs', async () => {
      const { wtRepo, subDir } = setupRepoWithWorktree()
      runGui(['--url', 'HTTP://LOCALHOST:4006'], subDir)
      expect(await readArgs()).toEqual(['--gui-url=HTTP://LOCALHOST:4006', wtRepo])
    })
  })

  test.skipIf(process.platform !== 'darwin')(
    'on a Mac, --url starts a second Gui, which hands its arguments to the one running',
    () => {
      // A stand-in for `open`: on a Mac the real one would bring up the installed Gui.
      const bin = join(root, 'bin')
      mkdirSync(bin)
      writeFileSync(join(bin, 'open'), `#!/bin/sh\nprintf '%s\\0' "$@" > "$ARGS_FILE"\n`, {
        mode: 0o755,
      })
      const open = (args: string[]) => {
        execFileSync('/bin/sh', [script, ...args], {
          cwd: root,
          env: { PATH: `${bin}:/usr/bin:/bin`, HOME: root, ARGS_FILE: argsFile },
          stdio: 'ignore',
        })
        return readFileSync(argsFile, 'utf8').split('\0').filter(Boolean)
      }
      expect(open(['--url', 'localhost:4006', '--log-file', 'dev.log'])).toEqual([
        '-n',
        '-b',
        'dev.gui.app',
        '--args',
        '--gui-url=localhost:4006',
        `--gui-log-file=${join(root, 'dev.log')}`,
        root,
      ])
      // A name goes to Gui, which looks it up and asks about it (tab.ts `nameSettled`).
      expect(open(['--url', 'https://myapp.test/admin'])).toContain(
        '--gui-url=https://myapp.test/admin',
      )
      expect(open([])).toEqual(['-b', 'dev.gui.app', root])
    },
  )

  test('rejects spoofed loopback URLs, non-loopback --url, missing values, --log-file without --url, and unknown flags', () => {
    const fail = (args: string[]) => {
      try {
        runGui(args, root)
        throw new Error(`Expected failure for ${args.join(' ')}`)
      } catch (error) {
        return String((error as { stderr?: string }).stderr ?? '')
      }
    }
    expect(fail(['--url', 'http://my-laptop.tail1234.ts.net:4006'])).toContain('gui_open_url')
    for (const number of ['203.0.113.9', '172.32.0.1', '100.64.0.1', '169.254.1.5', '10.0.0.1.5'])
      expect(fail(['--url', `http://${number}:4006`]), number).toContain('gui_open_url')
    expect(fail(['--url', 'https://user@myapp.test'])).toContain('gui_open_url')
    expect(fail(['--url', 'https://myapp..test'])).toContain('gui_open_url')
    expect(fail(['--url', 'http://localhost:80@evil.com'])).toContain('gui_open_url')
    expect(fail(['--url', 'http://127.0.0.2:4006'])).toContain('gui_open_url')
    expect(fail(['--url'])).toContain('--url')
    expect(fail(['--log-file', 'dev.log'])).toContain('--url')
    expect(fail(['--bogus'])).toContain('unknown')
  })

  test('bare URL prints guidance for both gui --url and gui mcp / gui_open_url', () => {
    let stderr = ''
    try {
      runGui(['http://127.0.0.1:4006'], root)
    } catch (error) {
      stderr = String((error as { stderr?: string }).stderr ?? '')
    }
    expect(stderr).toContain('gui --url')
    expect(stderr).toContain('gui mcp')
    expect(stderr).toContain('gui_open_url')
  })
})
