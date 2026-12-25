import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { branchStatus } from '../src/main/branch'
import {
  checkoutOf,
  hasOtherWorktree,
  listWorktrees,
  parseWorktrees,
  placeIn,
  worktreeFolder,
  worktreeName,
} from '../src/main/worktrees'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function git(cwd: string, ...args: string[]) {
  const config = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com']
  return execFileSync('git', [...config, '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: 'pipe',
  })
}

/** A repo with one commit, holding `apps/web`. */
function makeRepo() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'gui-worktrees-')))
  dirs.push(base)
  const main = join(base, 'repo')
  mkdirSync(join(main, 'apps', 'web'), { recursive: true })
  writeFileSync(join(main, 'apps', 'web', 'index.html'), '<h1>Web</h1>')
  git(main, 'init', '--quiet', '-b', 'main')
  git(main, 'add', '-A')
  git(main, 'commit', '--quiet', '-m', 'init')
  return { base, main }
}

/** Entries as `git worktree list --porcelain` writes them, each line ending in `end`. */
const porcelain = (entries: string[][], end = '\0') =>
  entries.map((lines) => [...lines, ''].join(end) + end).join('')

describe('parseWorktrees', () => {
  const entries = [
    ['worktree /repo', 'HEAD 1111111111', 'branch refs/heads/main'],
    ['worktree /wt/with space', 'HEAD 2222222222', 'branch refs/heads/feat/a', 'locked on a disk'],
    ['worktree /wt/detached', 'HEAD 3333333333', 'detached'],
    ['worktree /wt/gone', 'HEAD 4444444444', 'branch refs/heads/old', 'prunable gone'],
  ]
  const wanted = [
    { path: '/repo', branch: 'main', head: '1111111111' },
    { path: '/wt/with space', branch: 'feat/a', head: '2222222222' },
    { path: '/wt/detached', branch: null, head: '3333333333' },
  ]

  test('reads branches, detached and locked ones, and leaves out the prunable', () => {
    expect(parseWorktrees(porcelain(entries))).toEqual(wanted)
  })

  test('reads the newline form of a git before 2.36', () => {
    expect(parseWorktrees(porcelain(entries, '\n'), '\n')).toEqual(wanted)
  })

  test('keeps a newline in a path, and leaves out a bare repository', () => {
    const odd = [
      ['worktree /repo.git', 'bare'],
      ['worktree /wt/a\nb', 'HEAD 5555555555', 'detached'],
    ]
    expect(parseWorktrees(porcelain(odd)).map(({ path }) => path)).toEqual(['/wt/a\nb'])
    expect(parseWorktrees('')).toEqual([])
  })
})

test('the checkout a folder is in is the innermost one', () => {
  const tops = ['/repo', '/repo/.worktrees/a', '/repo-b']
  expect(checkoutOf('/repo/apps/web', tops)).toBe('/repo')
  expect(checkoutOf('/repo/.worktrees/a/apps', tops)).toBe('/repo/.worktrees/a')
  expect(checkoutOf('/repo-b', tops)).toBe('/repo-b')
  expect(checkoutOf('/repo-bc', tops)).toBeNull()
})

test('a subfolder keeps its place in another checkout, or gives way to its top', async () => {
  const { base, main } = makeRepo()
  const other = join(base, 'other')
  mkdirSync(join(other, 'apps', 'web'), { recursive: true })
  writeFileSync(join(other, 'docs'), 'a file, not a folder')
  expect(await placeIn(join(main, 'apps', 'web'), main, other)).toBe(join(other, 'apps', 'web'))
  expect(await placeIn(join(main, 'docs'), main, other)).toBe(other)
  expect(await placeIn(join(main, 'gone'), main, other)).toBe(other)
  expect(await placeIn(main, main, other)).toBe(other)
  expect(await placeIn('/elsewhere', null, other)).toBe(other)
})

describe('a real repository', () => {
  test('lists its checkouts as they are now, with the current one and the same subfolder', async () => {
    const { base, main } = makeRepo()
    expect(await hasOtherWorktree(main)).toBe(false)

    const inside = join(main, '.worktrees', 'inside')
    const detached = join(base, 'detached')
    const gone = join(base, 'gone')
    git(main, 'worktree', 'add', '--quiet', '-b', 'feat/inside', inside)
    git(main, 'worktree', 'add', '--quiet', '--detach', detached)
    git(main, 'worktree', 'add', '--quiet', '-b', 'gone', gone)
    git(main, 'worktree', 'lock', detached)
    rmSync(gone, { recursive: true })
    rmSync(join(detached, 'apps'), { recursive: true })
    const head = git(main, 'rev-parse', 'HEAD').trim()

    const web = join(inside, 'apps', 'web')
    expect(await listWorktrees(web, process.env)).toEqual([
      { path: main, branch: 'main', head, target: join(main, 'apps', 'web'), current: false },
      { path: detached, branch: null, head, target: detached, current: false },
      { path: inside, branch: 'feat/inside', head, target: web, current: true },
    ])
    expect(await hasOtherWorktree(main)).toBe(true)
    expect(await hasOtherWorktree(web)).toBe(true)
    expect(await branchStatus(web)).toEqual({ branch: 'feat/inside' })
  })

  test('a worktree whose folder is gone is no other worktree', async () => {
    const { base, main } = makeRepo()
    const gone = join(base, 'gone')
    git(main, 'worktree', 'add', '--quiet', '-b', 'gone', gone)
    expect(await hasOtherWorktree(main)).toBe(true)
    rmSync(gone, { recursive: true })
    expect(await hasOtherWorktree(main)).toBe(false)
    expect((await listWorktrees(main, process.env)).map(({ path }) => path)).toEqual([main])
  })

  test('a bare repository is never offered, by either name', async () => {
    const { base, main } = makeRepo()
    for (const name of ['bare.git', join('project', '.git')]) {
      const bare = join(base, name)
      git(base, 'clone', '--quiet', '--bare', main, bare)
      const one = join(base, `${name.length}-one`)
      git(bare, 'worktree', 'add', '--quiet', '-b', 'one', one)
      expect(await hasOtherWorktree(one)).toBe(false)
      git(bare, 'worktree', 'add', '--quiet', '-b', 'two', join(base, `${name.length}-two`))
      expect(await hasOtherWorktree(one)).toBe(true)
      expect((await listWorktrees(one, process.env)).map(({ branch }) => branch)).toEqual([
        'one',
        'two',
      ])
    }
  })

  test('says so when there is no git to ask, or no repository', async () => {
    const { base, main } = makeRepo()
    expect(listWorktrees(main, { PATH: '' })).rejects.toThrow('git was not found')
    expect(listWorktrees(base, process.env)).rejects.toThrow()
    expect(await hasOtherWorktree(base)).toBe(false)
  })
})

test('names a checkout by its branch or short commit, long ones cut in the middle', () => {
  expect(worktreeName({ path: '/a', branch: 'main', head: 'abcdef0123' })).toBe('main')
  expect(worktreeName({ path: '/a', branch: null, head: 'abcdef0123' })).toBe('abcdef0')
  const long = worktreeName({ path: '/a', branch: `start-${'x'.repeat(200)}-end`, head: null })
  expect(long).toHaveLength(36)
  expect(long).toMatch(/^start-x+…x+-end$/)
})

test.skipIf(process.platform === 'win32')('shortens the home folder, and only it', () => {
  expect(worktreeFolder('/Users/a/code/app', '/Users/a')).toBe('~/code/app')
  expect(worktreeFolder('/Users/ab/code', '/Users/a')).toBe('/Users/ab/code')
  expect(worktreeFolder('/Users/a', '/Users/a')).toBe('/Users/a')
})
