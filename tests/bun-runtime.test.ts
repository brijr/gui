import { afterAll, describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultPackageManagerForPath } from '../src/main/executables'
import { detectProject } from '../src/main/project'
import { detectSetup, installTargets } from '../src/main/setup'
import { resolveProject } from '../src/main/start-commands'
import { needsNode } from '../src/main/tab-helpers'
import type { ProjectInfo } from '../src/shared/types'

const root = mkdtempSync(join(realpathSync(tmpdir()), 'gui-bun-runtime-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

const EXE = process.platform === 'win32' ? '.exe' : ''

function makeBin(name: string, commands: string[]) {
  const dir = join(root, name, 'bin')
  mkdirSync(dir, { recursive: true })
  for (const command of commands) {
    const file = join(dir, `${command}${EXE}`)
    writeFileSync(file, '#!/bin/sh\n')
    chmodSync(file, 0o755)
  }
  return dir
}

function makeProject(name: string, files: Record<string, unknown>) {
  const dir = join(root, name)
  mkdirSync(dir, { recursive: true })
  for (const [rel, body] of Object.entries(files)) {
    const file = join(dir, rel)
    mkdirSync(join(file, '..'), { recursive: true })
    writeFileSync(file, typeof body === 'string' ? body : JSON.stringify(body))
  }
  return dir
}

describe('defaultPackageManagerForPath', () => {
  test('picks bun when bun is installed and node is absent', async () => {
    const bunOnly = makeBin('bun-only', ['bun'])
    expect(await defaultPackageManagerForPath(bunOnly)).toBe('bun')
  })

  test('keeps npm when node is installed (with or without bun)', async () => {
    const nodeOnly = makeBin('node-only', ['node'])
    const both = makeBin('both', ['node', 'bun'])
    expect(await defaultPackageManagerForPath(nodeOnly)).toBe('npm')
    expect(await defaultPackageManagerForPath(both)).toBe('npm')
  })

  test('keeps npm when neither node nor bun is installed', async () => {
    const empty = makeBin('empty', [])
    expect(await defaultPackageManagerForPath(empty)).toBe('npm')
    expect(await defaultPackageManagerForPath(undefined)).toBe('npm')
  })
})

describe('Bun fallback for empty and lockfile-less projects', () => {
  test('blank project uses bun fallback and does not require Node.js', async () => {
    const dir = makeProject('blank-bun', {})
    const { project } = await detectProject(dir, null, 'bun')
    expect(project.packageManager).toBe('bun')
    expect(project.devCommand).toBeNull()
    expect(needsNode(project, [])).toBe(false)
  })

  test('project with package.json and no lockfile uses bun for dev and install when fallback is bun', async () => {
    const dir = makeProject('template-bun', {
      'package.json': {
        name: 'my-app',
        scripts: { dev: 'vite' },
        devDependencies: { vite: '^8.0.0' },
      },
    })
    const { project } = await detectProject(dir, null, 'bun')
    expect(project.packageManager).toBe('bun')
    expect(project.devCommand).toBe('bun run dev')
    const targets = await installTargets(project, 'bun')
    expect(targets.map((t) => t.packageManager)).toEqual(['bun'])
    expect(needsNode(project, targets)).toBe(false)
  })

  test('explicit lockfile or packageManager still overrides bun fallback', async () => {
    const npmLocked = makeProject('npm-locked', {
      'package.json': { scripts: { dev: 'vite' } },
      'package-lock.json': '{}',
    })
    expect((await detectProject(npmLocked, null, 'bun')).project.packageManager).toBe('npm')

    const pnpmDeclared = makeProject('pnpm-declared', {
      'package.json': { packageManager: 'pnpm@9.0.0', scripts: { dev: 'vite' } },
    })
    expect((await detectProject(pnpmDeclared, null, 'bun')).project.packageManager).toBe('pnpm')
  })

  test('a fallback that has to be looked up is only looked up when nothing names one', async () => {
    let asked = 0
    const never = () => {
      asked++
      return new Promise<never>(() => {})
    }
    const pkg = { scripts: { dev: 'vite' }, devDependencies: { vite: '^8.0.0' } }
    const locked = makeProject('lazy-locked', { 'package.json': pkg, 'yarn.lock': '' })
    const declared = makeProject('lazy-declared', {
      'package.json': { ...pkg, packageManager: 'pnpm@9.0.0' },
    })
    for (const [dir, packageManager] of [
      [locked, 'yarn'],
      [declared, 'pnpm'],
    ] as const) {
      const { project } = await resolveProject(dir, null, never)
      expect(project.packageManager).toBe(packageManager)
      expect((await detectSetup(project, null, never))?.dependencies).toBe('missing')
      expect((await installTargets(project, never)).map((t) => t.packageManager)).toEqual([
        packageManager,
      ])
    }
    expect(asked).toBe(0)

    const undeclared = makeProject('lazy-undeclared', { 'package.json': pkg })
    const { project } = await resolveProject(undeclared, null, async () => 'bun')
    expect(project.packageManager).toBe('bun')
    expect(project.devCommand).toBe('bun run dev')
    // An app outside the root's workspaces is asked about on its own.
    const nested = makeProject('lazy-nested', {
      'package.json': pkg,
      'yarn.lock': '',
      'web/package.json': pkg,
    })
    const targets = await installTargets(
      { ...project, root: nested, appDir: 'web' },
      async () => 'bun',
    )
    expect(targets.map((t) => t.packageManager)).toEqual(['yarn', 'bun'])
  })

  test('needsNode stays true for custom node commands or mixed npm install targets', () => {
    const bunProject: ProjectInfo = {
      root: '/p',
      name: 'p',
      packageManager: 'bun',
      devCommand: 'bun run dev',
      devScript: 'vite',
      appDir: null,
      custom: null,
      productionScript: null,
      expo: null,
    }
    expect(needsNode(bunProject, [])).toBe(false)
    expect(
      needsNode(bunProject, [{ dir: 'web', packageManager: 'npm', stamp: 'x', asks: '' }]),
    ).toBe(true)
    expect(
      needsNode(
        {
          ...bunProject,
          custom: { command: 'node server.js', dir: null, url: null },
        },
        [],
      ),
    ).toBe(true)
    expect(
      needsNode(
        {
          ...bunProject,
          custom: { command: 'bun run server.ts', dir: null, url: null },
        },
        [],
      ),
    ).toBe(false)
  })
})
