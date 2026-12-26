import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { packagesOf, workspacePackages } from '../src/main/workspace-packages'
import type { PackageManager } from '../src/shared/types'
import { linkDirSync } from './symlinks'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function project(workspaces: unknown, files: Record<string, string> = {}, folders = FOLDERS) {
  const base = mkdtempSync(join(realpathSync(tmpdir()), 'gui-workspace-'))
  dirs.push(base)
  const root = join(base, 'root')
  const all: Record<string, string> = { 'package.json': JSON.stringify({ workspaces }), ...files }
  for (const dir of folders) all[`${dir}/package.json`] = '{}'
  for (const [path, text] of Object.entries(all)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  return root
}

const FOLDERS = [
  'packages/ui',
  'packages/no',
  'packages/.hidden',
  'packages/a/b',
  'packages/node_modules/dep',
  'packages/ui/node_modules/dep',
  'apps/web',
  'deep/x/y/z',
  '../out',
]

/** The packages found, without the folders on the way that have no package.json of their own. */
async function found(root: string, packageManager: PackageManager = 'npm', base = '') {
  const { dirs: all, missed } = await workspacePackages(root, base, packageManager)
  return { dirs: all.filter((dir) => FOLDERS.includes(dir) || dir.startsWith('real/')), missed }
}

describe('the packages an install reaches', () => {
  // What npm 11, pnpm 12, Bun 1.4 and Yarn 4 did with the same folders and patterns.
  const cases: [patterns: string[], dirs: string[]][] = [
    [['packages/*'], ['packages/no', 'packages/ui']],
    [['./packages/ui/'], ['packages/ui']],
    [['packages/**'], ['packages/a/b', 'packages/no', 'packages/ui']],
    [['**/z'], ['deep/x/y/z']],
    [['*/*'], ['apps/web', 'packages/no', 'packages/ui']],
    [['packages/u?'], ['packages/ui']],
    [['{packages,apps}/*'], ['apps/web', 'packages/no', 'packages/ui']],
    [['packages/.hidden'], ['packages/.hidden']],
    [['packages/../apps/web'], ['apps/web']],
    [['packages/*', '!packages/no'], ['packages/ui']],
    [['!packages/no', 'packages/*'], ['packages/ui']],
    [
      ['packages/**', '!**/a/**'],
      ['packages/no', 'packages/ui'],
    ],
    [['!!packages/no'], ['packages/no']],
    [['.'], []],
  ]
  for (const [patterns, expected] of cases) {
    test(patterns.join(' '), async () => {
      expect(await found(project(patterns))).toEqual({ dirs: expected, missed: [] })
    })
  }

  test('one left out counts where a package manager may still run it', async () => {
    const later = project(['packages/*', '!packages/no', 'packages/no'])
    expect((await found(later)).dirs).toContain('packages/no')
    // Yarn 1 doesn't know about leaving out.
    const yarn = project(['packages/*', '!packages/no'])
    expect((await found(yarn, 'yarn')).dirs).toContain('packages/no')
    // Left out by where it is, and named through a link.
    const linked = project(['packages/*', '!real/**'], {}, ['packages/ui', 'real/evil'])
    linkDirSync('../real/evil', join(linked, 'packages/link'))
    expect((await found(linked)).dirs).toEqual(['packages/ui', 'real/evil'])
  })

  test('links that go round end, and one that leads outside is told', async () => {
    const root = project(['packages/**'])
    linkDirSync('..', join(root, 'packages/round'))
    const round = await found(root)
    expect(round.missed).toEqual([])
    expect(round.dirs).toContain('packages/ui')
    linkDirSync('../../out', join(root, 'packages/away'))
    expect((await found(root)).missed).toEqual(['packages/away'])
  })

  test('what Gui can’t follow is told rather than left out', async () => {
    const patterns = ['../out', 'packages/[u]i', 'packages/@(ui|no)', 'packages/*/../../../out']
    for (const pattern of [...patterns, 'packages/{a..c}', 'x\\y', 'a/'.repeat(200)]) {
      expect((await found(project([pattern]))).missed).toHaveLength(1)
    }
    expect((await found(project('packages/*'))).missed).toEqual(['workspaces'])
    const many = project(Array.from({ length: 300 }, (_, i) => `packages/${i}`))
    expect((await found(many)).missed).toEqual(['patterns'])
  })

  test('an app that is a workspace of its own, below the project’s folder', async () => {
    const root = project([], {
      'web/package.json': JSON.stringify({ workspaces: ['p/*', '../packages/ui'] }),
      'web/p/one/package.json': '{}',
    })
    expect((await workspacePackages(root, 'web', 'npm')).dirs).toEqual(['packages/ui', 'web/p/one'])
  })

  test('a project with too many folders is cut short, and says so', async () => {
    // Each pattern has all of them looked through again.
    const patterns = Array.from({ length: 200 }, (_, i) => `packages/**/none-${i}`)
    const root = project([...patterns.slice(1), 'packages/*'], {}, ['packages/ui'])
    expect((await workspacePackages(root, '', 'npm')).missed).toEqual([])
    for (let i = 0; i < 260; i++) mkdirSync(join(root, `packages/${i}`))
    expect((await workspacePackages(root, '', 'npm')).missed).toContain('folders')
  }, 60_000)

  test('pnpm and Bun also go by pnpm-workspace.yaml, npm and Yarn don’t', async () => {
    const root = project(undefined, { 'pnpm-workspace.yaml': 'packages:\n- packages/*\n' })
    for (const manager of ['pnpm', 'bun'] as const)
      expect((await found(root, manager)).dirs).toEqual(['packages/no', 'packages/ui'])
    for (const manager of ['npm', 'yarn'] as const)
      expect((await found(root, manager)).dirs).toEqual([])
    writeFileSync(join(root, 'pnpm-workspace.yaml'), '{ packages: ["packages/*"] }')
    expect((await found(root, 'pnpm')).missed).toEqual(['pnpm-workspace.yaml'])
  })
})

test('the packages a pnpm-workspace.yaml lists', () => {
  const both = ['apps/*', '!**/test/**']
  for (const yaml of [
    "packages:\n  - 'apps/*'\n  - '!**/test/**'\n",
    'packages:\r\n- "apps/*" # the apps\r\n\r\n# not these\r\n- "!**/test/**"\r\ncatalog:\r\n  react: ^19\r\n',
    "packages: ['apps/*', '!**/test/**']",
    '"packages": [\n  "apps/*",\n  "!**/test/**",\n]\n',
    "---\nautoInstallPeers: true\npackages:\n    - apps/*\n    - '!**/test/**'\nallowBuilds:\n  packages:\n    - x\n",
  ])
    expect(packagesOf(yaml)).toEqual(both)
  expect(packagesOf('')).toEqual([])
  expect(packagesOf('autoInstallPeers: true\n')).toEqual([])
  // Anything else that could name packages: not read, and said so.
  for (const yaml of [
    '{ packages: [apps/*] }',
    'packages: &list\n  - apps/*\n',
    'packages:\n  - *list\n',
    'packages:\n  - !packages/no\n',
    'packages:\n  - >-\n    apps/*\n',
    '? packages\n: - apps/*\n',
    "packages: ['{apps,packages}/*']\n",
    '"pack\\x61ges":\n  - apps/*\n',
    'packages: [apps/*\n',
  ])
    expect(packagesOf(yaml)).toBeNull()
})
