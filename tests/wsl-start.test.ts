import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import * as nodePty from 'node-pty'
import * as platform from '../src/shared/platform'
import type { ProjectInfo, ProjectSetup } from '../src/shared/types'

// Windows, where a project inside WSL is a network folder that cmd.exe can't work in. Every
// install and start ends in node-pty, so what it's asked to run is all that can run.

const real = { platform: { ...platform }, pty: { ...nodePty }, cwd: process.cwd() }
const spawned: { file: string; args: string; cwd: string }[] = []
mock.module('../src/shared/platform', () => ({
  ...real.platform,
  IS_MAC: false,
  IS_LINUX: false,
  IS_WINDOWS: true,
}))
mock.module('node-pty', () => ({
  ...real.pty,
  spawn: (file: string, args: string, { cwd }: { cwd: string }) => {
    spawned.push({ file, args: String(args), cwd })
    throw new Error('Stopped here: only what would run is looked at.')
  },
}))
let userData = ''
mock.module('electron', () => ({ app: { getPath: () => userData, isPackaged: false } }))

const { DevServer } = await import('../src/main/dev-server')
const { detectSetup, wslStart } = await import('../src/main/setup')
const { detectProject } = await import('../src/main/project')
const { installedStamps, recordInstall } = await import('../src/main/install-state')
const { startupFailure, describeServer } = await import('../src/main/startup')

afterAll(() => {
  mock.module('../src/shared/platform', () => real.platform)
  mock.module('node-pty', () => real.pty)
  process.chdir(real.cwd)
})

const ROOT = '\\\\wsl.localhost\\Ubuntu\\home\\dev\\app'
let dir = ''
beforeEach(() => {
  dir = mkdtempSync(join(realpathSync(tmpdir()), 'gui-wsl-start-'))
  userData = join(dir, 'data')
  mkdirSync(userData)
  // Off Windows that name is a plain (odd) one: the project is a folder called so, right here.
  process.chdir(dir)
  spawned.length = 0
})
afterEach(() => {
  process.chdir(real.cwd)
  rmSync(dir, { recursive: true, force: true })
})

function write(files: Record<string, unknown>) {
  for (const [path, contents] of Object.entries(files)) {
    const file = join(ROOT, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, typeof contents === 'string' ? contents : JSON.stringify(contents))
  }
}
const app = { scripts: { dev: 'vite' }, devDependencies: { vite: '^7' } }
const detect = async () => (await detectProject(ROOT, null, 'bun')).project
const custom = (project: ProjectInfo, command: string): ProjectInfo => ({
  ...project,
  devCommand: command,
  devScript: command,
  custom: { mode: 'spawn', command, dir: null, url: null },
})

/** On Windows ROOT is a real address: these would write in the Linux of whoever runs them. */
const inFiles = test.skipIf(process.platform === 'win32')

describe('a project inside WSL', () => {
  test('is never installed or started by Windows, whoever asks', async () => {
    const server = new DevServer(ROOT)
    await server.start('npm run dev')
    expect(server.state.status).toBe('exited')
    expect(await server.runTask('npm install', ROOT)).toBeNull()
    expect(await server.runTask('npm install', `${ROOT}\\web`)).toBeNull()
    expect(spawned).toEqual([])
    await server.dispose()
  })

  test('runs a start command that is WSL’s own, without cmd.exe', async () => {
    const server = new DevServer(ROOT)
    await server.start('wsl.exe -d Ubuntu -- npm install && npm run dev')
    expect(spawned).toHaveLength(1)
    expect(spawned[0].file).toMatch(/wsl\.exe$/)
    expect(spawned[0].args).toBe('-d Ubuntu -- npm install && npm run dev')
    expect(spawned[0].cwd).toBe(ROOT)
    await server.dispose()
  })

  test('any other project starts as it did', async () => {
    const server = new DevServer(dir)
    await server.start('npm run dev')
    await server.runTask('npm install', dir)
    expect(spawned.map(({ file }) => /cmd\.exe$/i.test(file))).toEqual([true, true])
    await server.dispose()
  })

  inFiles('says what to run in WSL, with the install while its packages are missing', async () => {
    write({ 'package.json': app, 'pnpm-lock.yaml': '' })
    expect(await detectSetup(await detect(), null)).toEqual({
      apps: null,
      dependencies: 'ok',
      wsl: { distro: 'Ubuntu', command: 'cd /home/dev/app && pnpm install && pnpm run dev' },
      env: null,
    })
  })

  inFiles(
    'leaves the install out once Linux’s packages are there, whatever Gui noted',
    async () => {
      write({ 'package.json': app, 'package-lock.json': '{}' })
      const project = await detect()
      // An older Gui noted its failed install.
      await recordInstall(ROOT, '', '')
      write({ 'node_modules/vite/package.json': {}, 'node_modules/.bin/vite': '' })
      const command = 'cd /home/dev/app && npm run dev'
      expect((await wslStart(project))?.command).toBe(command)
      expect(await installedStamps(ROOT)).toEqual({ '': '' })
      // A package added since.
      write({ 'package.json': { ...app, dependencies: { react: '^19' } } })
      expect((await wslStart(project))?.command).toContain('npm install && npm run dev')
    },
  )

  inFiles('takes npm where the project doesn’t say, not what Windows happens to have', async () => {
    write({ 'package.json': app })
    expect((await wslStart(await detect()))?.command).toBe(
      'cd /home/dev/app && npm install && npm run dev',
    )
  })

  inFiles('uses the start command set in Gui, and leaves one of WSL’s own to run', async () => {
    write({ 'package.json': { scripts: {} } })
    const project = await detect()
    expect((await wslStart(custom(project, 'make dev')))?.command).toBe(
      'cd /home/dev/app && make dev',
    )
    expect(await wslStart(custom(project, 'wsl -d Ubuntu -- make dev'))).toBeNull()
  })

  inFiles('has nothing to say while there’s nothing to start, or it’s connected', async () => {
    // Said here rather than found: on Linux, Bun can't resolve a folder with a name like ROOT's.
    write({ 'index.html': '<p>hi</p>' })
    const project = { ...(await detect()), staticSite: true }
    expect(await wslStart(project)).toBeNull()
    expect(await wslStart({ ...project, devCommand: null })).toBeNull()
  })

  inFiles('the agent hears why, and what to do instead', async () => {
    write({ 'package.json': app })
    const project = await detect()
    const setup = (await detectSetup(project, null)) as ProjectSetup
    const state = {
      project,
      setup,
      devServer: new DevServer(ROOT).state,
      preview: { url: null, error: null },
    }
    expect(startupFailure(state)).toContain('cd /home/dev/app && npm install && npm run dev')
    expect(startupFailure(state)).toContain("mode: 'attach'")
    expect(describeServer(state)).toStartWith('Status: not started (the project is inside WSL)')
  })
})
