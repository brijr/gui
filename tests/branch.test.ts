import { afterEach, expect, mock, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs/promises'
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { followBranch } from '../src/main/branch'

// The toolbar's branch after a checkout in one of Gui's terminals (src/main/branch.ts).

const real = { ...fs }
const dirs: string[] = []
afterEach(async () => {
  mock.module('node:fs/promises', () => real)
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

function git(cwd: string, ...args: string[]) {
  const config = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com']
  return execFileSync('git', [...config, '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: 'pipe',
  })
}
async function folder() {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'gui-branch-')))
  dirs.push(base)
  return base
}
async function repo() {
  const root = join(await folder(), 'repo')
  await mkdir(join(root, 'apps', 'web'), { recursive: true })
  await writeFile(join(root, 'apps', 'web', 'index.html'), '<h1>Web</h1>')
  git(root, 'init', '--quiet', '-b', 'main')
  git(root, 'add', '-A')
  git(root, 'commit', '--quiet', '-m', 'init')
  git(root, 'branch', 'side')
  return root
}
/** The toolbar: what it shows, and each time it was told to look again. */
function toolbar(root: string, branch: string | null | undefined, ms = 20) {
  const told: (string | null)[] = []
  const bar = { branch, told }
  const printed = followBranch(
    root,
    {
      shown: () => bar.branch,
      changed: () => {
        const head = git(root, 'symbolic-ref', '-q', '--short', 'HEAD').trim()
        bar.branch = head
        told.push(head)
      },
    },
    ms,
  )
  return { bar, printed }
}
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
async function until(done: () => boolean) {
  for (let tries = 0; !done() && tries < 400; tries++) await wait(10)
  expect(done()).toBe(true)
}

test('a checkout is followed once the terminal prints', async () => {
  const root = await repo()
  const { bar, printed } = toolbar(root, 'main')
  printed()
  await wait(80)
  expect(bar.told).toEqual([])
  git(root, 'checkout', '-q', 'side')
  await wait(80)
  expect(bar.told).toEqual([]) // nothing printed: nothing is read
  printed()
  await until(() => bar.branch === 'side')
  git(root, 'checkout', '-q', 'main')
  printed()
  await until(() => bar.branch === 'main')
  expect(bar.told).toEqual(['side', 'main'])
})

test('a project inside the repository, a linked worktree, and git init', async () => {
  const root = await repo()
  const inside = toolbar(join(root, 'apps', 'web'), 'main')
  git(root, 'checkout', '-q', 'side')
  inside.printed()
  await until(() => inside.bar.branch === 'side')

  const tree = join(root, '..', 'tree')
  git(root, 'worktree', 'add', '-q', '-b', 'feat/tree', tree)
  const linked = toolbar(tree, 'feat/tree')
  git(tree, 'checkout', '-q', '-b', 'feat/other')
  linked.printed()
  await until(() => linked.bar.branch === 'feat/other')

  const fresh = await folder()
  const started = toolbar(fresh, undefined)
  started.printed()
  await wait(80)
  expect(started.bar.told).toEqual([])
  git(fresh, 'init', '-q', '-b', 'trunk')
  started.printed()
  await until(() => started.bar.branch === 'trunk')
})

test('a detached HEAD and back; a HEAD that’s missing for a moment is no news', async () => {
  const root = await repo()
  let shown: string | null | undefined = 'main'
  let told = 0
  const printed = followBranch(
    root,
    {
      shown: () => shown,
      changed: () => {
        told++
        shown = null
      },
    },
    20,
  )
  git(root, 'checkout', '-q', '--detach')
  printed()
  await until(() => told === 1)
  // Where the toolbar showed no repository at all, a detached HEAD is news too.
  shown = undefined
  printed()
  await until(() => told === 2)
  told = 1
  // Still detached, elsewhere: nothing changed for the toolbar.
  printed()
  await wait(80)
  expect(told).toBe(1)
  await rename(join(root, '.git', 'HEAD'), join(root, '.git', 'HEAD.old'))
  shown = 'main'
  printed()
  await wait(80)
  expect(told).toBe(1)
})

test('a checkout that ends as HEAD is being read isn’t missed', async () => {
  const root = await repo()
  let answer: (() => void) | null = null
  mock.module('node:fs/promises', () => ({
    ...real,
    readFile: async (...args: Parameters<typeof readFile>) => {
      const old = await real.readFile(...args)
      if (!String(args[0]).startsWith(root)) return old
      await new Promise<void>((resolve) => {
        answer = resolve
      })
      return old
    },
  }))
  const { bar, printed } = toolbar(root, 'main', 5)
  printed()
  await until(() => answer !== null)
  git(root, 'checkout', '-q', 'side')
  printed() // the last thing the terminal prints
  mock.module('node:fs/promises', () => real)
  ;(answer as (() => void) | null)?.()
  await until(() => bar.branch === 'side')
})

test('it only reads: the repository’s files stay as they were', async () => {
  const root = await repo()
  const head = join(root, '.git', 'HEAD')
  const before = [await readFile(head, 'utf8'), git(root, 'status', '--porcelain')]
  const names = await fs.readdir(join(root, '.git'))
  const { printed } = toolbar(root, 'main', 1)
  for (let i = 0; i < 20; i++) {
    printed()
    await wait(3)
  }
  expect([await readFile(head, 'utf8'), git(root, 'status', '--porcelain')]).toEqual(before)
  expect(await fs.readdir(join(root, '.git'))).toEqual(names)
})

test('a terminal that never stops printing: one look at a time, and a last one after it', async () => {
  const root = await repo()
  let reads = 0
  mock.module('node:fs/promises', () => ({
    ...real,
    readFile: (...args: Parameters<typeof readFile>) => {
      if (String(args[0]).startsWith(root)) reads++
      return real.readFile(...args)
    },
  }))
  const { bar, printed } = toolbar(root, 'main', 50)
  const start = Date.now()
  for (let i = 0; i < 20_000; i++) {
    printed()
    if (i % 1000 === 0) await wait(10)
  }
  const looks = (Date.now() - start) / 50 + 1
  expect(reads).toBeLessThanOrEqual(looks)
  git(root, 'checkout', '-q', 'side')
  printed()
  await until(() => bar.branch === 'side')
})

test('a disk that doesn’t answer: one read waits, and it goes on from there', async () => {
  const root = await repo()
  const held: (() => void)[] = []
  mock.module('node:fs/promises', () => ({
    ...real,
    lstat: async (path: string) => {
      // A last look of an earlier test isn't this one's.
      if (!path.startsWith(root)) return real.lstat(path)
      await new Promise<void>((resolve) => held.push(resolve))
      return real.lstat(path)
    },
  }))
  const { bar, printed } = toolbar(root, 'main', 5)
  for (let i = 0; i < 30; i++) {
    printed()
    await wait(5)
  }
  await until(() => held.length > 0)
  expect(held).toHaveLength(1)
  // It answers again, with what came meanwhile still to be looked at.
  mock.module('node:fs/promises', () => real)
  const answered = held[0]
  git(root, 'checkout', '-q', 'side')
  answered()
  await until(() => bar.branch === 'side')
})
