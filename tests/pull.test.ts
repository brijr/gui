import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fetchUpstream, pullFastForward, upstreamStatus } from '../src/main/pull'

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
  }).trim()
}

function commit(root: string, file: string, text: string) {
  writeFileSync(join(root, file), text)
  git(root, 'add', '-Af')
  git(root, 'commit', '--quiet', '-m', `${file}: ${text}`)
}

/** `mine` follows a remote that `theirs` pushes to. Both start at one commit. */
function makeClones() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'gui-pull-')))
  dirs.push(base)
  const [remote, theirs, mine] = ['remote.git', 'theirs', 'mine'].map((name) => join(base, name))
  if (!remote || !theirs || !mine) throw new Error('no folders')
  git(base, 'init', '--quiet', '--bare', '-b', 'main', remote)
  git(base, 'clone', '--quiet', remote, theirs)
  git(theirs, 'checkout', '--quiet', '-B', 'main')
  commit(theirs, 'page.html', 'one')
  git(theirs, 'push', '--quiet', '-u', 'origin', 'main')
  git(base, 'clone', '--quiet', remote, mine)
  const push = (file: string, text: string) => {
    commit(theirs, file, text)
    git(theirs, 'push', '--quiet')
  }
  return { remote, mine, push }
}

const read = (root: string, file: string) => readFileSync(join(root, file), 'utf8')
const head = (root: string) => git(root, 'rev-parse', 'HEAD')

describe('upstreamStatus', () => {
  test('counts what is fetched, and a fetch changes no files', async () => {
    const { mine, push } = makeClones()
    push('page.html', 'two')
    push('page.html', 'three')
    expect(await upstreamStatus(mine, process.env)).toEqual({ ahead: 0, behind: 0 })
    expect((await fetchUpstream(mine, process.env)).ok).toBe(true)
    expect(await upstreamStatus(mine, process.env)).toEqual({ ahead: 0, behind: 2 })
    expect(read(mine, 'page.html')).toBe('one')
  })

  test('is null without an upstream, a branch or a repository', async () => {
    const { mine } = makeClones()
    git(mine, 'checkout', '--quiet', '-b', 'own')
    expect(await upstreamStatus(mine, process.env)).toBeNull()
    git(mine, 'checkout', '--quiet', '--detach')
    expect(await upstreamStatus(mine, process.env)).toBeNull()
    const plain = mkdtempSync(join(tmpdir(), 'gui-pull-'))
    dirs.push(plain)
    expect(await upstreamStatus(plain, process.env)).toBeNull()
  })
})

describe('pullFastForward', () => {
  test('moves the branch forward, keeping changes that are not in the way', async () => {
    const { mine, push } = makeClones()
    change(mine, 'notes.txt', 'mine')
    push('page.html', 'two')
    expect(await pullFastForward(mine, process.env)).toEqual({ ok: true })
    expect(read(mine, 'page.html')).toBe('two')
    expect(read(mine, 'notes.txt')).toBe('mine')
    expect(await upstreamStatus(mine, process.env)).toEqual({ ahead: 0, behind: 0 })
  })

  test('leaves a diverged branch as it is, whatever pull.rebase says', async () => {
    const { mine, push } = makeClones()
    git(mine, 'config', 'pull.rebase', 'true')
    commit(mine, 'own.txt', 'own')
    push('page.html', 'two')
    const before = head(mine)
    const outcome = await pullFastForward(mine, process.env)
    expect(outcome).toMatchObject({ ok: false, message: 'This branch has diverged' })
    expect(outcome.ok || outcome.detail).toContain('It has 1 commit the remote branch doesn’t')
    expect(head(mine)).toBe(before)
    expect(read(mine, 'page.html')).toBe('one')
  })

  test('leaves local changes in the way as they are, even with autostash on', async () => {
    const { mine, push } = makeClones()
    git(mine, 'config', 'merge.autostash', 'true')
    change(mine, 'page.html', 'mine')
    push('page.html', 'two')
    const before = head(mine)
    const outcome = await pullFastForward(mine, process.env)
    expect(outcome).toMatchObject({ ok: false, message: 'Couldn’t pull' })
    expect(outcome.ok || outcome.detail).toContain('page.html')
    expect(head(mine)).toBe(before)
    expect(read(mine, 'page.html')).toBe('mine')
    expect(git(mine, 'stash', 'list')).toBe('')
  })

  test('does not replace an ignored file, such as a .env', async () => {
    const { mine, push } = makeClones()
    writeFileSync(join(mine, '.git', 'info', 'exclude'), '.env\n')
    change(mine, '.env', 'SECRET=mine')
    push('.env', 'SECRET=theirs')
    expect((await pullFastForward(mine, process.env)).ok).toBe(false)
    expect(read(mine, '.env')).toBe('SECRET=mine')
  })

  test('stops before files change when asked to wait', async () => {
    const { mine, push } = makeClones()
    push('page.html', 'two')
    const outcome = await pullFastForward(mine, process.env, () => 'The agent is working.')
    expect(outcome.ok || outcome.detail).toContain('The agent is working.')
    expect(read(mine, 'page.html')).toBe('one')
  })

  test('says so when the remote is out of reach', async () => {
    const { remote, mine } = makeClones()
    rmSync(remote, { recursive: true })
    expect(await pullFastForward(mine, process.env)).toMatchObject({
      ok: false,
      message: 'Couldn’t reach the remote',
    })
    expect(existsSync(join(mine, 'page.html'))).toBe(true)
  })
})

/** Writes a file and leaves it uncommitted. */
function change(root: string, file: string, text: string) {
  writeFileSync(join(root, file), text)
}
