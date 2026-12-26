import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { execFile, execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { lookupProjectSetting, mainWorktreeRoot } from '../src/main/worktree'
import { CAN_SYMLINK_FILES } from './symlinks'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
    stdio: 'pipe',
  }).toString('utf8')
}

function makeRepoWithWorktree() {
  const base = mkdtempSync(join(realpathSync(tmpdir()), 'gui-worktree-'))
  dirs.push(base)
  const main = join(base, 'repo')
  const wt = join(base, 'repo-wt')
  mkdirSync(join(main, 'apps', 'web'), { recursive: true })
  writeFileSync(join(main, 'README.md'), '# hello\n')
  writeFileSync(join(main, 'apps', 'web', 'index.html'), '<h1>hi</h1>\n')
  git(main, 'init', '--quiet')
  git(main, 'add', '-A')
  git(main, 'commit', '--quiet', '-m', 'init')
  git(main, 'worktree', 'add', '--quiet', '-b', 'feat-branch', wt)
  return { base, main: realpathSync(main), wt: realpathSync(wt) }
}

describe('mainWorktreeRoot', () => {
  test('resolves a linked git worktree (and its subfolders) back to the main worktree', () => {
    const { main, wt } = makeRepoWithWorktree()

    expect(mainWorktreeRoot(main)).toBeNull()
    expect(mainWorktreeRoot(wt)).toBe(main)

    const wtSub = join(wt, 'apps', 'web')
    const mainSub = join(main, 'apps', 'web')
    expect(mainWorktreeRoot(wtSub)).toBe(mainSub)
  })

  test('rejects forged .git pointers whose main repo does not point back', () => {
    const { base, main } = makeRepoWithWorktree()
    const forged = join(base, 'forged')
    mkdirSync(forged, { recursive: true })
    // Point at the real worktree metadata inside `main/.git/worktrees/repo-wt`, which points
    // back to `repo-wt/.git`, NOT to `forged/.git`.
    writeFileSync(join(forged, '.git'), `gitdir: ${join(main, '.git', 'worktrees', 'repo-wt')}\n`)

    expect(mainWorktreeRoot(forged)).toBeNull()
  })

  test('rejects submodules, bare repos, and non-git folders', () => {
    const base = mkdtempSync(join(realpathSync(tmpdir()), 'gui-worktree-nonwt-'))
    dirs.push(base)

    const plain = join(base, 'plain')
    mkdirSync(plain, { recursive: true })
    expect(mainWorktreeRoot(plain)).toBeNull()

    // Submodule layout: `.git` points into `.git/modules/sub` (no `commondir`).
    const parent = join(base, 'parent')
    const modGit = join(parent, '.git', 'modules', 'sub')
    const sub = join(parent, 'sub')
    mkdirSync(modGit, { recursive: true })
    mkdirSync(sub, { recursive: true })
    writeFileSync(join(sub, '.git'), `gitdir: ${modGit}\n`)
    expect(mainWorktreeRoot(sub)).toBeNull()

    // Bare repo + worktree: no main working tree (common git dir is `bare.git`, not `.git`).
    const bare = join(base, 'bare.git')
    mkdirSync(bare, { recursive: true })
    git(bare, 'init', '--bare', '--quiet')
    const seed = join(base, 'seed')
    mkdirSync(seed, { recursive: true })
    writeFileSync(join(seed, 'a.txt'), 'a\n')
    git(seed, 'init', '--quiet')
    git(seed, 'add', '-A')
    git(seed, 'commit', '--quiet', '-m', 'seed')
    git(seed, 'push', '--quiet', bare, 'HEAD:refs/heads/main')
    const bareWt = join(base, 'bare-wt')
    git(bare, 'worktree', 'add', '--quiet', bareWt, 'main')
    expect(mainWorktreeRoot(bareWt)).toBeNull()
  })

  test.skipIf(!CAN_SYMLINK_FILES)('rejects a symlinked .git file', () => {
    const { base, wt } = makeRepoWithWorktree()
    const linked = join(base, 'linked')
    mkdirSync(linked, { recursive: true })
    symlinkSync(join(wt, '.git'), join(linked, '.git'))
    expect(mainWorktreeRoot(linked)).toBeNull()
  })
})

describe('lookupProjectSetting', () => {
  test('inherits from main worktree unless the worktree has its own entry', () => {
    const { main, wt } = makeRepoWithWorktree()
    const inherited = { [main]: 'apps/web' }
    expect(lookupProjectSetting(inherited, wt)).toBe('apps/web')

    const overridden = { [main]: 'apps/web', [wt]: 'apps/docs' }
    expect(lookupProjectSetting(overridden, wt)).toBe('apps/docs')
    expect(lookupProjectSetting(overridden, main)).toBe('apps/web')
  })

  test('with nothing saved for any project, the disk isn’t asked: Gui stands still for that', () => {
    const { main, wt } = makeRepoWithWorktree()
    const asked = spyOn(fs, 'realpathSync')
    try {
      expect(lookupProjectSetting({}, wt)).toBeUndefined()
      expect(asked).not.toHaveBeenCalled()
      expect(lookupProjectSetting({ [main]: 'apps/web' }, wt)).toBe('apps/web')
      expect(asked).toHaveBeenCalled()
    } finally {
      asked.mockRestore()
    }
  })

  test('worktree settings, Ask/Auto isolation, and consent rules with an isolated Electron stub', async () => {
    const file = join(import.meta.dirname, 'fast', 'worktree-settings.ts')
    const result = await promisify(execFile)(process.execPath, ['test', file]).catch(
      (error: { stdout: string; stderr: string }) => error,
    )
    const report = `${result.stdout}${result.stderr}`
    expect(report).toContain('\n 0 fail\n')
    expect(report).toMatch(/\n \d+ pass\n/)
  }, 15_000)
})
