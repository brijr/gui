import { describe, expect, mock, test } from 'bun:test'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  nodeIsEnough,
  nodeNeeds,
  nodeRanges,
  nodeVersionIn,
  oldestAllowed,
  parseNodeVersion,
  unmetNeeds,
  wantsGuiNode,
} from '../src/main/node-version'
import { shellEnvLoader } from '../src/main/shell-env'
import { writeTemplate } from '../src/main/templates'
import { ELECTRON_EXPORTS } from './electron-stand-in'
import { projectInfo } from './project-info'

// Gui's own Node.js lives under userData (shell-env.ts looks for it); here, nowhere.
const userData = join(tmpdir(), 'gui-node-version-no-user-data')
mock.module('electron', () => ({
  ...ELECTRON_EXPORTS,
  app: { ...ELECTRON_EXPORTS.app, getPath: () => userData },
}))

const VITE = '^20.19.0 || >=22.12.0'

async function scratch(files: Record<string, string>) {
  const root = await mkdtemp(join(tmpdir(), 'gui-node-version-'))
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true })
    await writeFile(join(root, path), text)
  }
  return root
}

const pkg = (engines?: unknown) => JSON.stringify({ name: 'x', ...(engines ? { engines } : {}) })

describe('what Node.js a project needs', () => {
  test('reads engines.node from the app and, in a monorepo, the root', async () => {
    const root = await scratch({
      'package.json': pkg({ node: '>=20' }),
      'apps/web/package.json': pkg({ node: VITE }),
      'apps/plain/package.json': pkg(),
    })
    try {
      expect(await nodeRanges(root, null)).toEqual(['>=20'])
      expect(await nodeRanges(root, 'apps/web')).toEqual([VITE, '>=20'])
      expect(await nodeRanges(root, 'apps/plain')).toEqual(['>=20'])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('reads a package.json saved with a byte order mark', async () => {
    const root = await scratch({ 'package.json': `\uFEFF${pkg({ node: VITE })}` })
    try {
      expect(await nodeRanges(root, null)).toEqual([VITE])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('no package.json, no engines, broken JSON or a range that is not one say nothing', async () => {
    const root = await scratch({
      'a/package.json': pkg(),
      'b/package.json': '{ not json',
      'c/package.json': pkg({ node: 'latest and greatest' }),
      'd/package.json': pkg({ node: 20 }),
      'e/package.json': pkg({ npm: '>=10' }),
    })
    try {
      for (const dir of ['a', 'b', 'c', 'd', 'e', 'missing']) {
        expect(await nodeRanges(join(root, dir), null)).toEqual([])
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("Gui's starters say what Vite needs", async () => {
    const root = await mkdtemp(join(tmpdir(), 'gui-node-version-'))
    try {
      await writeTemplate(root, 'website', 'Site')
      expect(await nodeRanges(root, null)).toEqual([VITE])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('what the framework and a version file need', () => {
  const app = (dev: string, dependencies: Record<string, string>, engines?: unknown) =>
    JSON.stringify({ scripts: { dev }, dependencies, ...(engines ? { engines } : {}) })
  const needs = async (files: Record<string, string>, devScript = 'vite', appDir?: string) => {
    const root = await scratch(files)
    try {
      return await nodeNeeds(projectInfo({ root, devScript, appDir: appDir ?? null }))
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }

  test('an installed framework says it itself', async () => {
    const files = {
      'package.json': app('next dev', { next: '^16.0.0' }),
      'node_modules/next/package.json': pkg({ node: '>=20.9.0' }),
    }
    expect(await needs(files, 'next dev')).toEqual({ stated: [], framework: ['>=20.9.0'] })
    // One installed in the monorepo's root serves the app
    const workspace = {
      'package.json': pkg(),
      'node_modules/astro/package.json': pkg({ node: '>=22.23.4' }),
      'apps/web/package.json': app('astro dev', { astro: '^7.4.2' }),
    }
    expect((await needs(workspace, 'astro dev', 'apps/web')).framework).toEqual(['>=22.23.4'])
  })

  test('before it is installed, by the major version asked for', async () => {
    const asked = async (dev: string, name: string, range: string) =>
      (await needs({ 'package.json': app(dev, { [name]: range }) }, dev)).framework
    expect(await asked('next dev', 'next', '16.2.0')).toEqual(['>=20.9.0'])
    expect(await asked('cross-env A=1 next dev', 'next', '~16.1')).toEqual(['>=20.9.0'])
    expect(await asked('vite', 'vite', '^8.0.0')).toEqual([VITE])
    expect(await asked('astro dev', 'astro', '^7.0.0')).toEqual(['>=22.12.0'])
    expect(await asked('ng serve', '@angular/cli', '^22.0.0')).toEqual([
      '^22.22.3 || ^24.15.0 || >=26.0.0',
    ])
    // An old one, one that can't be told, and one that isn't on the list say nothing.
    for (const range of ['^12.0.0', 'latest', '*', 'catalog:', 'workspace:*', 'file:../next']) {
      expect(await asked('next dev', 'next', range)).toEqual([])
    }
    expect(await asked('node server.js', 'express', '^5.0.0')).toEqual([])
    expect(await asked('constructor', 'constructor', '^5.0.0')).toEqual([])
  })

  test('SvelteKit and SolidStart, which `vite` starts', async () => {
    const files = { 'package.json': app('vite dev', { '@sveltejs/kit': '^3.0.0', vite: '^8.0.0' }) }
    expect((await needs(files, 'vite dev')).framework).toEqual([VITE, '>=22.17'])
  })

  test('.nvmrc and .node-version, as the oldest that will do', async () => {
    const said = async (text: string, file = '.nvmrc') =>
      (await needs({ 'package.json': pkg(), [file]: text })).stated
    expect(await said('22')).toEqual(['>=22'])
    expect(await said('v22.11.0\n')).toEqual(['>=22'])
    expect(await said('# for CI\r\n20.x # Iron\r\n')).toEqual(['>=20'])
    expect(await said('lts/Jod')).toEqual(['>=22'])
    expect(await said('24.1.0', '.node-version')).toEqual(['>=24'])
    // Any will do, an old app's own, and what isn't a version
    for (const text of [
      '',
      'node',
      'stable',
      'lts/*',
      'lts/constructor',
      '16.20.2',
      '22 || 24',
      'x',
    ]) {
      expect(await said(text)).toEqual([])
    }
  })

  test('the app’s version file before the root’s, next to what engines says', async () => {
    const files = {
      'package.json': pkg({ node: '>=18' }),
      '.nvmrc': '20',
      'apps/web/package.json': pkg(),
      'apps/web/.nvmrc': '24',
    }
    expect((await needs(files, 'vite', 'apps/web')).stated).toEqual(['>=18', '>=24'])
    expect((await needs(files)).stated).toEqual(['>=18', '>=20'])
  })

  test('a range or a file made to be long costs nothing', async () => {
    const long = Array.from({ length: 20_000 }, (_, i) => `^${i}.0.0`).join(' || ')
    const spaces = `>=20${' '.repeat(100_000)}x`
    const began = performance.now()
    for (const range of [long, spaces, `${'1.'.repeat(50_000)}0`]) {
      const files = {
        'package.json': app('next dev', { next: range }, { node: range }),
        'node_modules/next/package.json': pkg({ node: range }),
        '.nvmrc': range,
      }
      expect(await needs(files, 'next dev')).toEqual({ stated: [], framework: [] })
    }
    expect(performance.now() - began).toBeLessThan(1000)
  })

  test('a framework that refuses the older Node.js decides, whatever engines says', () => {
    const next = { stated: [], framework: ['>=20.9.0'] }
    expect(unmetNeeds(next, '18.20.8', '24.24.0')).toEqual(['>=20.9.0'])
    expect(unmetNeeds({ ...next, stated: ['18.x'] }, '18.20.8', '24.24.0')).toEqual(['>=20.9.0'])
    // Good enough, newer than Gui's, or unknown: the user's own
    expect(unmetNeeds(next, '20.9.0', '24.24.0')).toBeNull()
    expect(unmetNeeds({ stated: [], framework: ['^24.15.0'] }, '26.0.0', '24.24.0')).toBeNull()
    expect(unmetNeeds(next, null, '24.24.0')).toBeNull()
    // Gui's wouldn't help
    expect(unmetNeeds({ stated: [], framework: ['>=26'] }, '22.0.0', '24.24.0')).toBeNull()
    expect(unmetNeeds({ stated: ['>=22'], framework: ['>=20'] }, '20.1.0', '24.24.0')).toEqual([
      '>=22',
      '>=20',
    ])
  })

  test.skipIf(process.platform === 'win32')(
    'the login shell is only asked when the PATH’s own isn’t enough',
    async () => {
      const root = await scratch({ 'bin/node': '#!/bin/sh\necho v22.14.0\n' })
      try {
        await chmod(join(root, 'bin/node'), 0o755)
        const env = { PATH: join(root, 'bin') }
        const enough = (stated: string[], framework: string[]) =>
          nodeIsEnough({ stated, framework }, root, env)
        expect(await enough([], ['>=20.9.0'])).toBe(true)
        expect(await enough([], ['>=24'])).toBe(false)
        // The project's own word is for the version its folder picks, which only a shell knows.
        expect(await enough(['>=20'], [])).toBe(false)
        expect(await enough([], [])).toBe(true)
        expect(await nodeIsEnough({ stated: [], framework: ['>=20'] }, root, {})).toBe(false)
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
  )
})

describe("when a project runs on Gui's Node.js", () => {
  test('only when the user’s is known, too old, and Gui’s fits', () => {
    // Vite 8 on Node 18, or a 20 or 22 too early in its line.
    expect(wantsGuiNode([VITE], '18.20.8', '24.21.0')).toBe(true)
    expect(wantsGuiNode([VITE], '20.11.1', '24.21.0')).toBe(true)
    expect(wantsGuiNode([VITE], '22.11.0', '24.21.0')).toBe(true)
    // The user's meets it: theirs, always.
    expect(wantsGuiNode([VITE], '20.19.0', '24.21.0')).toBe(false)
    expect(wantsGuiNode([VITE], '26.13.0', '24.21.0')).toBe(false)
    // Nothing stated, or the user's version unknown: nothing changes.
    expect(wantsGuiNode([], '18.20.8', '24.21.0')).toBe(false)
    expect(wantsGuiNode([VITE], null, '24.21.0')).toBe(false)
  })

  test("never when Gui's doesn't meet it either", () => {
    // Pinned to an older line: switching wouldn't help.
    expect(wantsGuiNode(['18.x'], '16.20.2', '24.21.0')).toBe(false)
    expect(wantsGuiNode(['>=16 <21'], '22.0.0', '24.21.0')).toBe(false)
    // Asks for newer than Gui has.
    expect(wantsGuiNode(['>=26'], '22.12.0', '24.21.0')).toBe(false)
  })

  test('every stated range must be met (app and root)', () => {
    expect(wantsGuiNode([VITE, '>=20'], '20.11.0', '24.21.0')).toBe(true)
    expect(wantsGuiNode([VITE, '<24'], '18.20.8', '24.21.0')).toBe(false)
  })

  test('a prerelease Node counts as its version', () => {
    expect(wantsGuiNode(['>=22.12.0'], '25.0.0-pre', '24.21.0')).toBe(false)
  })

  test('names the oldest version every range allows', () => {
    expect(oldestAllowed([VITE])).toBe('20.19.0')
    expect(oldestAllowed(['>=18', '>=22.12'])).toBe('22.12.0')
    expect(oldestAllowed(['<10', '>=20'])).toBeNull()
  })
})

describe('the Node.js the project would run', () => {
  test('reads the version after anything a profile printed', () => {
    expect(parseNodeVersion('v18.20.8\n')).toBe('18.20.8')
    expect(parseNodeVersion('Welcome v1.2.3 shell\nv22.12.0\n')).toBe('22.12.0')
    expect(parseNodeVersion('zsh: command not found: node')).toBeNull()
  })

  test.skipIf(process.platform !== 'win32')('on Windows, asks node itself', async () => {
    const root = await scratch({})
    try {
      const version = await nodeVersionIn(root, { ...process.env, PATH: process.env.PATH })
      expect(version).toMatch(/^\d+\.\d+\.\d+$/)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  // Stand-in POSIX login shell; Windows probes `node --version` directly.
  test.skipIf(process.platform === 'win32')(
    'asks the login shell, in the project folder',
    async () => {
      // A stand-in shell (a real login shell reads this Mac's profile) and a `node` that answers
      // with what the folder it runs in says.
      const root = await scratch({
        'bin/shell': '#!/bin/sh\n[ "$1" = -lc ] || exit 9\nexec /bin/sh -c "$2"\n',
        'bin/node': '#!/bin/sh\necho "v$(cat .version)"\n',
        'app/.version': '18.20.8\n',
      })
      try {
        await chmod(join(root, 'bin/shell'), 0o755)
        await chmod(join(root, 'bin/node'), 0o755)
        const shell = join(root, 'bin/shell')
        const env = { SHELL: shell, PATH: `${join(root, 'bin')}:/usr/bin:/bin` }
        expect(await nodeVersionIn(join(root, 'app'), env)).toBe('18.20.8')
        expect(await nodeVersionIn(join(root, 'app'), { ...env, PATH: '/usr/bin:/bin' })).toBeNull()
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
  )

  test.skipIf(process.platform === 'win32')(
    "asks with the login shell's PATH first, as the app starts, though the profile sets PATH",
    async () => {
      // A real login shell (sh) whose profile, in a home of its own, sets PATH outright, and a
      // `node` found only on the PATH Gui read from the login shell.
      const root = await scratch({
        'home/.profile': 'PATH=/usr/bin:/bin; export PATH\n',
        'bin/node': '#!/bin/sh\necho v99.1.2\n',
      })
      const guiPath = process.env.GUI_PATH
      delete process.env.GUI_PATH
      try {
        await chmod(join(root, 'bin/node'), 0o755)
        const home = join(root, 'home')
        const read = async () =>
          `__GUI_ENV__PATH=${join(root, 'bin')}:/usr/bin:/bin\0SHELL=/bin/sh\0HOME=${home}\0`
        const env = await shellEnvLoader(read, home).get()
        expect(await nodeVersionIn(root, env)).toBe('99.1.2')
        // Before: the PATH the profile set, without that `node`.
        expect(await nodeVersionIn(root, { ...env })).not.toBe('99.1.2')
      } finally {
        if (guiPath !== undefined) process.env.GUI_PATH = guiPath
        await rm(root, { recursive: true, force: true })
      }
    },
  )
})
