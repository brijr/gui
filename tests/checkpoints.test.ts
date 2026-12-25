import { afterAll, beforeAll, describe, expect, mock, spyOn, test } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { execFileSync } from '../src/main/process'
import { MAX_CHECKPOINT_FILE_BYTES } from '../src/shared/bounded'
import { CAN_SYMLINK_FILES, linkDirSync, unlinkDirSync } from './symlinks'

// Checkpoints (docs/architecture.md): "before and after every turn the working tree is
// snapshotted into a shadow git repo under the app's data folder (your `.git` is never
// touched). Undo restores the files that turn (and any later ones) changed to how they were
// before it; files you edited yourself are left alone. Redo reverses the undo."
//
// These run the real `Checkpoints` with real git on temp folders. Which files an undo names
// is decided by `ChatController.restoreTurn` in chat.ts, which needs Electron; `turn` and
// `undo` below make the same calls in the same order.

// Checkpoints asks `developerTools` whether git can run, and that reads the login shell's
// environment through Electron (shell-env.ts). Here the environment is this process's.
const actualShellEnv = { ...(await import('../src/main/shell-env')) }
mock.module('../src/main/shell-env', () => ({
  ...actualShellEnv,
  getShellEnv: async () => ({ PATH: process.env.PATH }),
  addToPath: async () => {},
}))
const { Checkpoints, shadowRepoName } = await import('../src/main/checkpoints')
const { developerTools } = await import('../src/main/developer-tools')
/** False on a Mac without Apple's developer tools, where running git would offer to install them. */
const gitRuns = await developerTools.gitAvailable()

type Checkpoints = InstanceType<typeof Checkpoints>

/** macOS's `/usr/bin/git` only finds the real one, and takes three times as long each call. */
function realGitDir() {
  try {
    return dirname(execFileSync('xcrun', ['--find', 'git'], { encoding: 'utf8' }).trim())
  } catch {
    return null
  }
}

let base = ''
let store = ''
/** Git's environment: no config of the user's, and a home folder that isn't theirs. */
let env: NodeJS.ProcessEnv = {}

beforeAll(() => {
  base = mkdtempSync(join(realpathSync(tmpdir()), 'gui-checkpoints-'))
  store = join(base, 'gui-data', 'checkpoints')
  mkdirSync(join(base, 'home'))
  env = {
    PATH: [realGitDir(), process.env.PATH].filter(Boolean).join(':'),
    HOME: join(base, 'home'),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  }
  // The first `xcrun` on a Mac that has just started has taken over the usual 5 s on GitHub's.
}, 30_000)

afterAll(() => {
  mock.module('../src/main/shell-env', () => actualShellEnv)
  rmSync(base, { recursive: true, force: true })
})

/** A file's text, or null when it isn't there. */
type Text = string | null

function put(root: string, file: string, text: Text) {
  const path = join(root, file)
  if (text === null) return rmSync(path, { force: true })
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}

const get = (root: string, file: string): Text =>
  existsSync(join(root, file)) ? readFileSync(join(root, file), 'utf8') : null

const state = (root: string, files: string[]) =>
  Object.fromEntries(files.map((file) => [file, get(root, file)]))

function project(name: string, files: Record<string, string> = {}) {
  const root = join(base, name)
  mkdirSync(root, { recursive: true })
  for (const [file, text] of Object.entries(files)) put(root, file, text)
  return root
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim()

/**
 * Commits what's in the repository at `dir`. Without auto maintenance: after a commit, git
 * starts `git maintenance run --auto --detach`, which outlives the commit and deletes its
 * `objects/maintenance.lock` a moment later. When that lands after a test has taken a
 * repository's fingerprint, `.git/objects` has a new time, and the test blames Gui.
 */
function commit(dir: string) {
  git(dir, 'add', '-A')
  git(
    dir,
    ...['-c', 'user.name=me', '-c', 'user.email=me@example.com', '-c', 'maintenance.auto=false'],
    ...['commit', '-qm', 'mine'],
  )
}

/** A repository of the user's own in `dir`, with what's there committed. */
function ownRepo(dir: string) {
  git(dir, 'init', '--quiet')
  commit(dir)
}

/** Every file checkpoint `sha` holds, read from the shadow repo itself. */
const recorded = (root: string, sha: string) =>
  git(root, `--git-dir=${join(store, shadowRepoName(root))}`, 'ls-tree', '-r', '--name-only', sha)
    .split('\n')
    .filter(Boolean)
    .sort()

/** Everything under `dir`, contents and times: the same string means nothing was touched. */
function fingerprint(dir: string): string {
  const hash = createHash('sha256')
  const walk = (current: string) => {
    for (const name of readdirSync(current).sort()) {
      const path = join(current, name)
      const info = lstatSync(path)
      hash.update(`${path}\0${info.mode}\0${info.size}\0${info.mtimeMs}\0`)
      if (info.isDirectory()) walk(path)
      else if (info.isFile()) hash.update(readFileSync(path))
    }
  }
  walk(dir)
  return hash.digest('hex')
}

interface Turn {
  before: string
  after: string
  /** The files the turn changed, as the chat keeps them (`turn.changes`) */
  paths: string[]
}

/** One agent turn: a checkpoint, the agent's changes (files, or what `changes` does), a checkpoint. */
async function turn(
  points: Checkpoints,
  root: string,
  changes: Record<string, Text> | (() => void),
) {
  const before = await points.snapshot('before turn')
  if (typeof changes === 'function') changes()
  else for (const [file, text] of Object.entries(changes)) put(root, file, text)
  const after = await points.snapshot('after turn')
  const paths = (await points.diff(before, after)).map((change) => change.path).sort()
  return { before, after, paths } satisfies Turn
}

/**
 * Undo of `turns` (a turn and every later one), as `restoreTurn` does it. `warned` is what
 * the "Overwrite changes made outside Gui?" prompt would list; `alone` is the folders the
 * turn's notice then names ("Undo left my-app alone. …"); `redo` is the way back, and
 * resolves to the folders it left alone in turn.
 */
async function undo(points: Checkpoints, turns: Turn[]) {
  const current = await points.snapshot('before restoring')
  const paths = [...new Set(turns.flatMap((each) => each.paths))]
  const last = turns.at(-1)
  const edited = last ? await points.changedAmong(last.after, current, paths) : []
  const kept = await points.leftAlone(turns[0].before, edited)
  const warned = edited.filter((path) => !kept.includes(path))
  const alone = await points.restore(turns[0].before, paths)
  return { warned, alone, redo: () => points.restore(current, paths) }
}

describe.skipIf(!gitRuns)('undoing a turn', () => {
  interface Row {
    file: string
    /** Before the turn */
    start: Text
    /** What the agent's turn leaves, when it touches the file */
    turn?: Text
    /** What the user leaves afterwards, in their own editor */
    user?: Text
    /** After Undo */
    undone: Text
    why: string
  }
  // biome-ignore format: one file a line reads as a table
  const rows: Row[] = [
    { file: 'src/changed.ts', start: 'old\n', turn: 'new\n', undone: 'old\n', why: 'a file the turn changed goes back' },
    { file: 'src/added.ts', start: null, turn: 'new\n', undone: null, why: 'a file the turn added goes' },
    { file: 'src/removed.ts', start: 'old\n', turn: null, undone: 'old\n', why: 'a file the turn deleted comes back' },
    { file: 'src/pages/new/index.ts', start: null, turn: 'new\n', undone: null, why: 'a file the turn added in new folders goes' },
    { file: 'src/both.ts', start: 'old\n', turn: 'new\n', user: 'mine\n', undone: 'old\n', why: 'a file the turn changed and the user then edited goes back (after the warning)' },
    { file: 'src/untouched.ts', start: 'old\n', undone: 'old\n', why: 'a file nobody touched stays' },
    { file: 'src/mine.ts', start: 'old\n', user: 'mine\n', undone: 'mine\n', why: 'a file only the user edited is left alone' },
    { file: 'src/mine-new.ts', start: null, user: 'mine\n', undone: 'mine\n', why: 'a file the user added is left alone' },
    { file: 'src/mine-gone.ts', start: 'old\n', user: null, undone: null, why: 'a file the user deleted stays deleted' },
    { file: '.gitignore', start: 'ignored/\n', undone: 'ignored/\n', why: "the project's ignore file stays" },
    { file: '.env', start: 'KEY=1\n', turn: 'KEY=2\n', undone: 'KEY=2\n', why: 'a secret is never recorded, so undo leaves it' },
    { file: 'node_modules/pkg/index.js', start: 'old\n', turn: 'new\n', undone: 'new\n', why: "dependencies aren't recorded" },
    { file: 'dist/app.js', start: 'old\n', turn: 'new\n', undone: 'new\n', why: "build output isn't recorded" },
    { file: 'ignored/cache.bin', start: 'old\n', turn: 'new\n', undone: 'new\n', why: "what the project ignores isn't recorded" },
  ]
  const files = rows.map((row) => row.file)

  let root = ''
  let ran: Turn
  let warned: string[] = []
  let beforeUndo: Record<string, Text> = {}
  let afterUndo: Record<string, Text> = {}
  let afterRedo: Record<string, Text> = {}
  let newFoldersLeft = true

  beforeAll(async () => {
    root = project('undo')
    const points = new Checkpoints(root, store, env)
    for (const row of rows) put(root, row.file, row.start)
    const changes: Record<string, Text> = {}
    for (const row of rows) if (row.turn !== undefined) changes[row.file] = row.turn
    ran = await turn(points, root, changes)
    for (const row of rows) if (row.user !== undefined) put(root, row.file, row.user)
    beforeUndo = state(root, files)

    const undone = await undo(points, [ran])
    warned = undone.warned
    afterUndo = state(root, files)
    newFoldersLeft = existsSync(join(root, 'src/pages'))

    await undone.redo()
    afterRedo = state(root, files)
  })

  test('the turn is credited with the files it changed, and only those', () => {
    expect(ran.paths).toEqual([
      'src/added.ts',
      'src/both.ts',
      'src/changed.ts',
      'src/pages/new/index.ts',
      'src/removed.ts',
    ])
  })

  test.each(rows)('$why ($file)', (row) => {
    expect(afterUndo[row.file]).toBe(row.undone)
  })

  test('folders the undo leaves empty go, and no others', () => {
    expect(newFoldersLeft).toBe(false)
    expect(existsSync(join(root, 'src'))).toBe(true)
  })

  test('the warning lists the files of the turn that the user edited since, and no others', () => {
    expect(warned).toEqual(['src/both.ts'])
  })

  test('Redo reverses the undo: every file is as it was just before it', () => {
    expect(afterRedo).toEqual(beforeUndo)
  })

  test('a checkpoint holds the project’s files, without secrets, dependencies or build output', () => {
    expect(recorded(root, ran.after)).toEqual([
      '.gitignore',
      'src/added.ts',
      'src/both.ts',
      'src/changed.ts',
      'src/mine-gone.ts',
      'src/mine.ts',
      'src/pages/new/index.ts',
      'src/untouched.ts',
    ])
  })

  test('a project without a repository gets none: the shadow one is in Gui’s data', () => {
    expect(existsSync(join(root, '.git'))).toBe(false)
    expect(existsSync(join(store, shadowRepoName(root), 'HEAD'))).toBe(true)
  })
})

describe.skipIf(!gitRuns)('undoing a turn and the ones after it', () => {
  const files = ['a.ts', 'b.ts', 'c.ts', 'one.ts', 'two.ts']
  let afterTurns: Record<string, Text> = {}
  let newestUndone: Record<string, Text> = {}
  let newestRedone: Record<string, Text> = {}
  let bothUndone: Record<string, Text> = {}
  let bothRedone: Record<string, Text> = {}
  let warned: string[] = ['unset']

  beforeAll(async () => {
    const root = project('turns', { 'a.ts': 'start\n', 'b.ts': 'start\n', 'c.ts': 'start\n' })
    const points = new Checkpoints(root, store, env)
    const first = await turn(points, root, { 'a.ts': 'first\n', 'one.ts': 'first\n' })
    // Between the turns, the user edits a file neither turn touches.
    put(root, 'c.ts', 'mine\n')
    const second = await turn(points, root, {
      'a.ts': 'second\n',
      'b.ts': 'second\n',
      'two.ts': '',
    })
    afterTurns = state(root, files)

    const newest = await undo(points, [second])
    newestUndone = state(root, files)
    await newest.redo()
    newestRedone = state(root, files)

    const both = await undo(points, [first, second])
    warned = both.warned
    bothUndone = state(root, files)
    await both.redo()
    bothRedone = state(root, files)
  })

  test('the newest turn alone: earlier turns keep their work', () => {
    expect(newestUndone).toEqual({
      'a.ts': 'first\n',
      'b.ts': 'start\n',
      'c.ts': 'mine\n',
      'one.ts': 'first\n',
      'two.ts': null,
    })
    expect(newestRedone).toEqual(afterTurns)
  })

  test('an earlier turn: it and every later one go, and the user’s own edit stays', () => {
    expect(bothUndone).toEqual({
      'a.ts': 'start\n',
      'b.ts': 'start\n',
      'c.ts': 'mine\n',
      'one.ts': null,
      'two.ts': null,
    })
    expect(warned).toEqual([])
    expect(bothRedone).toEqual(afterTurns)
  })
})

describe.skipIf(!gitRuns)("the project's own .git is never touched", () => {
  test('snapshots and undo leave a repository exactly as it was, and run no hooks', async () => {
    const root = project('repo', { 'src/app.ts': 'committed\n' })
    ownRepo(root)
    // The project's hooks, and the ones the user's git template would copy into a new repo.
    const marker = join(base, 'hook-ran')
    const template = join(base, 'template')
    for (const hook of ['post-checkout', 'pre-commit', 'post-commit', 'post-index-change']) {
      for (const dir of [join(root, '.git'), template]) {
        put(dir, `hooks/${hook}`, `#!/bin/sh\necho ${hook} >> '${marker}'\n`)
        chmodSync(join(dir, 'hooks', hook), 0o755)
      }
    }
    const own = fingerprint(join(root, '.git'))

    // Gui started from a terminal inside a git command would inherit these, which point
    // git at the project's repository instead of the shadow one.
    const inherited = {
      ...env,
      GIT_TEMPLATE_DIR: template,
      GIT_DIR: join(root, '.git'),
      GIT_WORK_TREE: root,
      GIT_INDEX_FILE: join(root, '.git', 'index'),
      GIT_OBJECT_DIRECTORY: join(root, '.git', 'objects'),
    }
    const points = new Checkpoints(root, store, inherited)
    const ran = await turn(points, root, { 'src/app.ts': 'agent\n', 'src/new.ts': 'agent\n' })
    expect(await points.read(ran.after, 'src/app.ts')).toBe('agent\n')
    await undo(points, [ran])
    expect(state(root, ['src/app.ts', 'src/new.ts'])).toEqual({
      'src/app.ts': 'committed\n',
      'src/new.ts': null,
    })

    expect(fingerprint(join(root, '.git'))).toBe(own)
    expect(existsSync(marker)).toBe(false)
    expect(recorded(root, ran.after)).toEqual(['src/app.ts', 'src/new.ts'])
    // The template's hook did reach the shadow repo; it is there and was not run.
    expect(existsSync(join(store, shadowRepoName(root), 'hooks', 'post-checkout'))).toBe(true)
  })

  describe('paths and versions it refuses', () => {
    let root = ''
    let points: Checkpoints
    let sha = ''
    beforeAll(async () => {
      root = project('refusals', { 'src/app.ts': 'x\n' })
      put(root, '.git/config', '[core]\n')
      put(root, 'vendor/lib/.git/hooks/pre-commit', '#!/bin/sh\n')
      points = new Checkpoints(root, store, env)
      sha = await points.snapshot('only')
    })

    const paths: Array<[path: string, error: RegExp, why: string]> = [
      ['.git/config', /Refusing to touch \.git/, "the repository's config"],
      ['.git/hooks/pre-commit', /Refusing to touch \.git/, 'a hook'],
      ['.git', /Refusing to touch \.git/, 'the folder itself'],
      ['.GIT/config', /Refusing to touch \.git/, 'in another letter case'],
      ['src/../.git/HEAD', /Refusing to touch \.git/, 'by way of another folder'],
      ['vendor/lib/.git/hooks/pre-commit', /Refusing to touch \.git/, "a nested repository's"],
      ['../outside.ts', /escapes project root/, 'above the project'],
      ['src/../../outside.ts', /escapes project root/, 'above it, from inside'],
      ['.', /escapes project root/, 'the project folder'],
      ['/etc/hosts', /Invalid path/, 'an absolute path'],
      ['', /Invalid path/, 'an empty path'],
      ['src/app.ts\0', /Invalid path/, 'a NUL'],
    ]
    test.each(paths)('%p: %p (%s)', async (path, error) => {
      const before = fingerprint(root)
      await expect(points.restore(sha, [path])).rejects.toThrow(error)
      await expect(points.restore(sha, ['src/app.ts', path])).rejects.toThrow(error)
      await expect(points.read(sha, path)).rejects.toThrow(error)
      await expect(points.changedAmong(sha, sha, [path])).rejects.toThrow(error)
      expect(fingerprint(root)).toBe(before)
    })

    // A version is a commit id and nothing else: never a branch, a ref or an option for git.
    const versions = ['HEAD', 'main', '--output=/tmp/x', '-h', 'abc', `${'a'.repeat(40)}^`, '', ' ']
    test.each(versions)('version %p', async (version) => {
      const invalid = /Invalid version ID/
      await expect(points.restore(version, ['src/app.ts'])).rejects.toThrow(invalid)
      await expect(points.read(version, 'src/app.ts')).rejects.toThrow(invalid)
      await expect(points.diff(version, sha)).rejects.toThrow(invalid)
      await expect(points.diff(sha, version)).rejects.toThrow(invalid)
      await expect(points.changedAmong(sha, version, ['src/app.ts'])).rejects.toThrow(invalid)
      await expect(points.hasCommits([sha, version])).rejects.toThrow(invalid)
      await expect(points.trees([version])).rejects.toThrow(invalid)
    })

    test('a version that was never saved is reported missing, and restores nothing', async () => {
      const unknown = 'f'.repeat(40)
      expect(await points.hasCommits([sha])).toBe(true)
      expect(await points.hasCommits([sha, unknown])).toBe(false)
      await expect(points.restore(unknown, ['src/app.ts'])).rejects.toThrow(/git ls-tree failed/)
      expect(get(root, 'src/app.ts')).toBe('x\n')
    })
  })
})

describe.skipIf(!gitRuns)('undo never writes outside the project', () => {
  test('a file the turn added is not removed through a link that replaced its folder', async () => {
    const root = project('link-remove', { 'keep.ts': 'x\n' })
    const outside = project('link-remove-outside', { 'new.ts': 'theirs\n' })
    const points = new Checkpoints(root, store, env)
    const ran = await turn(points, root, { 'gen/new.ts': 'agent\n' })
    rmSync(join(root, 'gen'), { recursive: true })
    linkDirSync(outside, join(root, 'gen'))
    await expect(points.restore(ran.before, ran.paths)).rejects.toThrow(/through link/)
    expect(get(outside, 'new.ts')).toBe('theirs\n')
  })

  test('a file the turn added is not removed through an in-project link that replaced its folder', async () => {
    const root = project('link-remove-in-project', { 'b/x.ts': 'keep\n' })
    const points = new Checkpoints(root, store, env)
    const ran = await turn(points, root, { 'a/x.ts': 'agent\n' })
    rmSync(join(root, 'a'), { recursive: true })
    linkDirSync(join(root, 'b'), join(root, 'a'))
    await expect(points.restore(ran.before, ran.paths)).rejects.toThrow(/through link/)
    expect(get(root, 'b/x.ts')).toBe('keep\n')
  })

  test('a pre-existing directory link is left intact by snapshots and undo', async () => {
    const root = project('preexisting-link', { 'src/app.ts': 'old\n' })
    const outside = project('preexisting-link-outside', { 'x.md': 'before\n' })
    linkDirSync(outside, join(root, 'content'))
    const points = new Checkpoints(root, store, env)
    const ran = await turn(points, root, {
      'src/app.ts': 'agent\n',
      'content/x.md': 'after\n',
    })
    await undo(points, [ran])
    expect(get(root, 'src/app.ts')).toBe('old\n')
    expect(lstatSync(join(root, 'content')).isSymbolicLink()).toBe(true)
    expect(get(outside, 'x.md')).toBe('after\n')
  })

  test('a file the turn changed is not restored through one: the folder comes back', async () => {
    const root = project('link-restore', { 'pages/index.html': 'old\n' })
    const outside = project('link-restore-outside', { 'index.html': 'theirs\n' })
    const points = new Checkpoints(root, store, env)
    const ran = await turn(points, root, { 'pages/index.html': 'agent\n' })
    rmSync(join(root, 'pages'), { recursive: true })
    linkDirSync(outside, join(root, 'pages'))
    await points.restore(ran.before, ran.paths)
    expect(get(outside, 'index.html')).toBe('theirs\n')
    expect(lstatSync(join(root, 'pages')).isDirectory()).toBe(true)
    expect(get(root, 'pages/index.html')).toBe('old\n')
  })

  test('a nested link along a restored path is removed without touching its target', async () => {
    const root = project('link-restore-nested', { 'a/b/index.html': 'old\n' })
    const outside = project('link-restore-nested-outside', { 'index.html': 'theirs\n' })
    const points = new Checkpoints(root, store, env)
    const ran = await turn(points, root, { 'a/b/index.html': 'agent\n' })
    rmSync(join(root, 'a/b'), { recursive: true })
    linkDirSync(outside, join(root, 'a/b'))
    await points.restore(ran.before, ran.paths)
    expect(get(outside, 'index.html')).toBe('theirs\n')
    expect(lstatSync(join(root, 'a/b')).isDirectory()).toBe(true)
    expect(get(root, 'a/b/index.html')).toBe('old\n')
  })

  test('snapshotting after a link replaces a tracked folder succeeds', async () => {
    const root = project('link-replace-snapshot', { 'gen/x.ts': 'tracked\n' })
    const outside = project('link-replace-snapshot-outside', { 'x.ts': 'different\n' })
    const points = new Checkpoints(root, store, env)
    await points.snapshot('before')
    rmSync(join(root, 'gen'), { recursive: true })
    linkDirSync(outside, join(root, 'gen'))
    const after = await points.snapshot('after')
    expect(after).toMatch(/^[0-9a-f]{40}$/)
    expect(get(outside, 'x.ts')).toBe('different\n')
  })

  test('removing a link and a child path works regardless of path order', async () => {
    const root = project('link-remove-order', { 'b/x.ts': 'keep\n' })
    const points = new Checkpoints(root, store, env)
    const before = await points.snapshot('before')
    put(root, 'a/x.ts', 'agent\n')
    await points.snapshot('after')
    rmSync(join(root, 'a'), { recursive: true })
    linkDirSync(join(root, 'b'), join(root, 'a'))
    await points.restore(before, ['a/x.ts', 'a'])
    expect(existsSync(join(root, 'a'))).toBe(false)
    expect(get(root, 'b/x.ts')).toBe('keep\n')
  })

  test('undo succeeds after case-only renames and decomposed Unicode filenames', async () => {
    const root = project('case-and-unicode', {
      'Src/Foo.ts': 'old-foo\n',
      'cafe\u0301.md': 'old-cafe\n',
    })
    const points = new Checkpoints(root, store, env)
    await points.snapshot('initial')
    renameSync(join(root, 'Src', 'Foo.ts'), join(root, 'Src', 'foo.ts'))
    renameSync(join(root, 'Src'), join(root, 'src'))
    const ran = await turn(points, root, {
      'src/foo.ts': 'new-foo\n',
      'src/added.ts': 'added\n',
      'cafe\u0301.md': 'new-cafe\n',
    })
    await undo(points, [ran])
    expect(get(root, 'src/foo.ts')).toBe('old-foo\n')
    expect(existsSync(join(root, 'src/added.ts'))).toBe(false)
    expect(get(root, 'cafe\u0301.md')).toBe('old-cafe\n')
  })

  test('a file replaced by a directory link is removed safely without touching its target', async () => {
    const root = project('link-leaf', { 'keep.ts': 'x\n', 'pages/index.html': 'old\n' })
    const outside = project('link-leaf-outside', { 'secret.txt': 'theirs\n' })
    const points = new Checkpoints(root, store, env)
    const ran = await turn(points, root, { 'added.ts': 'agent\n', 'pages/index.html': 'agent\n' })
    rmSync(join(root, 'added.ts'))
    linkDirSync(outside, join(root, 'added.ts'))
    rmSync(join(root, 'pages/index.html'))
    linkDirSync(outside, join(root, 'pages/index.html'))
    await points.restore(ran.before, ran.paths)
    expect(get(outside, 'secret.txt')).toBe('theirs\n')
    expect(existsSync(join(root, 'added.ts'))).toBe(false)
    expect(lstatSync(join(root, 'pages/index.html')).isFile()).toBe(true)
    expect(get(root, 'pages/index.html')).toBe('old\n')
  })

  test.skipIf(!CAN_SYMLINK_FILES)(
    'a changed file replaced by a file symlink is replaced without writing through it',
    async () => {
      const root = project('link-file-restore', { 'pages/index.html': 'old\n' })
      const outside = project('link-file-restore-outside', { 'index.html': 'theirs\n' })
      const points = new Checkpoints(root, store, env)
      const ran = await turn(points, root, { 'pages/index.html': 'agent\n' })
      rmSync(join(root, 'pages/index.html'))
      symlinkSync(join(outside, 'index.html'), join(root, 'pages/index.html'))
      await points.restore(ran.before, ran.paths)
      expect(get(outside, 'index.html')).toBe('theirs\n')
      expect(lstatSync(join(root, 'pages/index.html')).isFile()).toBe(true)
      expect(get(root, 'pages/index.html')).toBe('old\n')
    },
  )
})

describe.skipIf(!gitRuns)('what a checkpoint leaves out', () => {
  const secrets = ['.env', '.env.local', 'config/.env.production', 'deploy.pem', '.npmrc']
  const kept = ['.env.example', 'src/env.ts']
  const large = 'media/intro.mov'
  let root = ''
  let ran: Turn

  beforeAll(async () => {
    // The project's own ignore file outranks Gui's, and this one un-ignores every secret.
    root = project('left-out', { '.gitignore': '!.env\n!.env.*\n!*.pem\n!.npmrc\n' })
    for (const file of [...secrets, ...kept]) put(root, file, 'TOKEN=1\n')
    const points = new Checkpoints(root, store, env)
    const before = await points.snapshot('before turn')
    for (const file of [...secrets, ...kept]) put(root, file, 'TOKEN=2\n')
    put(root, 'media/poster.png', 'small')
    // A sparse file: over the limit without writing that much.
    put(root, large, '')
    truncateSync(join(root, large), MAX_CHECKPOINT_FILE_BYTES + 1)
    const after = await points.snapshot('after turn')
    const paths = (await points.diff(before, after)).map((change) => change.path).sort()
    ran = { before, after, paths }
    await points.restore(before, paths)
  })

  test('files that may hold secrets, even when the project stops ignoring them', () => {
    expect(recorded(root, ran.after)).toEqual([
      '.env.example',
      '.gitignore',
      'media/poster.png',
      'src/env.ts',
    ])
    // Never recorded, so undo has nothing to put back: they stay as the turn left them.
    for (const file of secrets) expect(get(root, file)).toBe('TOKEN=2\n')
    for (const file of kept) expect(get(root, file)).toBe('TOKEN=1\n')
  })

  test('new files over the size limit, which undo leaves as they are', () => {
    expect(ran.paths).toEqual(['.env.example', 'media/poster.png', 'src/env.ts'])
    expect(lstatSync(join(root, large)).size).toBe(MAX_CHECKPOINT_FILE_BYTES + 1)
    expect(get(root, 'media/poster.png')).toBeNull()
  })

  // A database, say: recorded while it was small, then its folder is ignored, then it grows.
  test('a recorded file that outgrows the limit in a folder ignored since', async () => {
    const files = { 'src/app.ts': 'old\n', 'data/dev.db': 'small\n' }
    const grown = project('left-out-grown', files)
    const points = new Checkpoints(grown, store, env)
    const ran = await turn(points, grown, () => {
      put(grown, 'src/app.ts', 'agent\n')
      put(grown, '.gitignore', 'data/\n')
      truncateSync(join(grown, 'data/dev.db'), MAX_CHECKPOINT_FILE_BYTES + 1)
    })
    expect(ran.paths).toEqual(['.gitignore', 'src/app.ts'])
    await undo(points, [ran])
    expect(get(grown, 'src/app.ts')).toBe('old\n')
    expect(lstatSync(join(grown, 'data/dev.db')).size).toBe(MAX_CHECKPOINT_FILE_BYTES + 1)
  })
})

describe.skipIf(!gitRuns)('a folder inside the project with a repository of its own', () => {
  // A submodule, a clone kept inside the project, or an app scaffolded in a subfolder by a
  // tool that runs `git init`. Git records such a folder as a link to its commit, not as
  // its files, so it isn't Gui's to restore: Undo and Redo leave the folder exactly as it
  // is, its `.git` included, put everything else back, and name the folder.

  /** `path` as it is on disk: a folder's fingerprint, a file's text, null when it isn't there. */
  const asIs = (root: string, path: string) =>
    existsSync(join(root, path)) && lstatSync(join(root, path)).isDirectory()
      ? fingerprint(join(root, path))
      : get(root, path)

  const nested = (root: string) => {
    put(root, 'vendor/lib/x.ts', 'old\n')
    ownRepo(join(root, 'vendor/lib'))
  }

  interface Row {
    name: string
    why: string
    /** Before the turn, besides src/app.ts */
    start?: (root: string) => void
    /** What the turn does, besides changing src/app.ts */
    turn: (root: string) => void
    /** What the turn is credited with: how git records what it did */
    paths: string[]
    /** The folder Undo leaves as the turn left it, and names */
    folder: string
    /** What Redo leaves alone, when that isn't `folder` again */
    redone?: string[]
  }
  const rows: Row[] = [
    {
      name: 'created',
      why: 'one the turn created (as `create-next-app` does) stays',
      turn: (root) => {
        put(root, 'my-app/index.ts', 'agent\n')
        ownRepo(join(root, 'my-app'))
      },
      paths: ['my-app', 'src/app.ts'],
      folder: 'my-app',
    },
    {
      name: 'deleted',
      why: 'one the turn deleted is not brought back, not even as an empty folder',
      start: nested,
      turn: (root) => rmSync(join(root, 'vendor/lib'), { recursive: true }),
      paths: ['src/app.ts', 'vendor/lib'],
      folder: 'vendor/lib',
      // Nothing is there, as when the undo began, and nothing is asked of it.
      redone: [],
    },
    {
      name: 'committed',
      why: 'one the turn committed in keeps the commit and its files',
      start: nested,
      turn: (root) => {
        put(root, 'vendor/lib/x.ts', 'agent\n')
        commit(join(root, 'vendor/lib'))
      },
      paths: ['src/app.ts', 'vendor/lib'],
      folder: 'vendor/lib',
    },
    {
      name: 'from-file',
      why: 'one the turn put where a file was stays, and the file is not written over it',
      start: (root) => put(root, 'lib', 'old\n'),
      turn: (root) => {
        put(root, 'lib', null)
        put(root, 'lib/x.ts', 'agent\n')
        ownRepo(join(root, 'lib'))
      },
      paths: ['lib', 'src/app.ts'],
      folder: 'lib',
    },
    {
      name: 'from-folder',
      // Git goes on recording the files of a folder it already knew, repository or not.
      why: 'one the turn made of a folder Gui was recording stays, with the files in it',
      start: (root) => put(root, 'pkg/a.ts', 'old\n'),
      turn: (root) => {
        put(root, 'pkg/a.ts', 'agent\n')
        put(root, 'pkg/b.ts', 'agent\n')
        ownRepo(join(root, 'pkg'))
      },
      paths: ['pkg/a.ts', 'pkg/b.ts', 'src/app.ts'],
      folder: 'pkg',
    },
    {
      name: 'to-file',
      why: 'a file the turn put where one was stays: there is no repository to put back',
      start: nested,
      turn: (root) => {
        rmSync(join(root, 'vendor/lib'), { recursive: true })
        put(root, 'vendor/lib', 'agent\n')
      },
      paths: ['src/app.ts', 'vendor/lib'],
      folder: 'vendor/lib',
      // A plain file by then, which Gui recorded: Redo writes what is already there.
      redone: [],
    },
  ]

  test.each(rows)('$why', async ({ name, start, turn: change, paths, folder, redone }) => {
    const root = project(`nested-${name}`, { 'src/app.ts': 'old\n' })
    start?.(root)
    const points = new Checkpoints(root, store, env)
    const ran = await turn(points, root, () => {
      put(root, 'src/app.ts', 'agent\n')
      change(root)
    })
    expect(ran.paths).toEqual(paths)
    const left = asIs(root, folder)

    const undone = await undo(points, [ran])
    expect(undone.alone).toEqual([folder])
    expect(get(root, 'src/app.ts')).toBe('old\n')
    expect(asIs(root, folder)).toBe(left)

    expect(await undone.redo()).toEqual(redone ?? [folder])
    expect(get(root, 'src/app.ts')).toBe('agent\n')
    expect(asIs(root, folder)).toBe(left)
  })

  /** A turn that changes src/app.ts and scaffolds my-app/, a repository with a commit. */
  const scaffold = (points: Checkpoints, root: string) =>
    turn(points, root, () => {
      put(root, 'src/app.ts', 'agent\n')
      put(root, 'my-app/index.ts', 'agent\n')
      ownRepo(join(root, 'my-app'))
    })

  test('undoing an earlier turn takes a later one that created a repository with it', async () => {
    const root = project('nested-later', { 'a.ts': 'old\n', 'src/app.ts': 'old\n' })
    const points = new Checkpoints(root, store, env)
    const first = await turn(points, root, { 'a.ts': 'first\n' })
    const second = await scaffold(points, root)
    const left = asIs(root, 'my-app')

    const undone = await undo(points, [first, second])
    expect(undone.alone).toEqual(['my-app'])
    expect(state(root, ['a.ts', 'src/app.ts'])).toEqual({ 'a.ts': 'old\n', 'src/app.ts': 'old\n' })
    expect(asIs(root, 'my-app')).toBe(left)
  })

  // Deleting the `.git` a scaffolding tool left is how its app joins the project's own
  // repository. Git still lists the folder as a link, and Gui still has none of its files.
  test('one the turn created stays after its .git is deleted, with the files in it', async () => {
    const root = project('nested-no-git', { 'src/app.ts': 'old\n' })
    const points = new Checkpoints(root, store, env)
    const ran = await scaffold(points, root)
    rmSync(join(root, 'my-app/.git'), { recursive: true })

    const undone = await undo(points, [ran])
    expect(undone.alone).toEqual(['my-app'])
    expect(state(root, ['src/app.ts', 'my-app/index.ts'])).toEqual({
      'src/app.ts': 'old\n',
      'my-app/index.ts': 'agent\n',
    })
  })

  // Over two turns git does record a repository giving way to plain files: the folder gone
  // after the first, files in its place after the second. Before both, what was there was
  // the repository's, which Gui never had: removing the files would not put that back.
  test('files a later turn wrote where a repository was are not removed', async () => {
    const root = project('nested-to-folder', { 'src/app.ts': 'old\n' })
    nested(root)
    const points = new Checkpoints(root, store, env)
    const first = await turn(points, root, () => {
      put(root, 'src/app.ts', 'agent\n')
      rmSync(join(root, 'vendor/lib'), { recursive: true })
    })
    const second = await turn(points, root, { 'vendor/lib/x.ts': 'agent\n' })
    expect(second.paths).toEqual(['vendor/lib/x.ts'])

    const undone = await undo(points, [first, second])
    expect(undone.alone).toEqual(['vendor/lib'])
    expect(state(root, ['src/app.ts', 'vendor/lib/x.ts'])).toEqual({
      'src/app.ts': 'old\n',
      'vendor/lib/x.ts': 'agent\n',
    })
  })

  test('the warning before an overwrite leaves it out: nothing in it is overwritten', async () => {
    const root = project('nested-warned', { 'src/app.ts': 'old\n' })
    const points = new Checkpoints(root, store, env)
    const ran = await scaffold(points, root)
    // Afterwards the user edits a file of the turn's, and commits in the new repository.
    put(root, 'src/app.ts', 'mine\n')
    put(root, 'my-app/index.ts', 'mine\n')
    commit(join(root, 'my-app'))

    const undone = await undo(points, [ran])
    expect(undone.warned).toEqual(['src/app.ts'])
    expect(undone.alone).toEqual(['my-app'])
    expect(state(root, ['src/app.ts', 'my-app/index.ts'])).toEqual({
      'src/app.ts': 'old\n',
      'my-app/index.ts': 'mine\n',
    })
  })

  // Still a gap. A file changed in such a folder without a commit there changes nothing git
  // records (the link is to the same commit), so the turn isn't credited with the folder
  // and nothing names it to Undo: there is nothing to leave alone, and nothing to say.
  //   input:    vendor/lib/ holds its own .git (one commit); a turn changes vendor/lib/x.ts
  //   expected: the turn is credited with vendor/lib/x.ts, and Undo puts 'old' back
  //   actual:   the turn is credited with nothing, and Undo leaves 'agent' without a word
  test.failing('a file the turn changed in it goes back', async () => {
    const root = project('nested', { 'vendor/lib/x.ts': 'old\n' })
    ownRepo(join(root, 'vendor/lib'))
    const points = new Checkpoints(root, store, env)
    const ran = await turn(points, root, { 'vendor/lib/x.ts': 'agent\n' })
    expect(ran.paths).toEqual(['vendor/lib/x.ts'])
    await undo(points, [ran])
    expect(get(root, 'vendor/lib/x.ts')).toBe('old\n')
  })

  // Git can't record these the plain way, and says so by failing. That stopped every later
  // checkpoint of the project too, and with them the undo of every earlier turn. The link is
  // kept while its folder is there: it's how Undo knows the folder was never Gui's.
  interface OddRow {
    why: string
    start?: (root: string) => void
    turn: (root: string) => void
    /** What the turn is credited with, besides src/app.ts */
    paths: string[]
    /** Whether its folder is still recorded as a link after it */
    linked: boolean
    /** What Undo names; the folder is as the turn left it either way */
    alone: string[]
  }
  const ignore = (root: string) => put(root, '.gitignore', 'vendor/\n')
  const odd: OddRow[] = [
    {
      why: 'the folder it is in is ignored',
      turn: ignore,
      paths: ['.gitignore'],
      linked: true,
      alone: [],
    },
    {
      why: 'the folder it is in is ignored, and it has a new commit',
      turn: (root) => {
        ignore(root)
        put(root, 'vendor/lib/x.ts', 'agent\n')
        commit(join(root, 'vendor/lib'))
      },
      paths: ['.gitignore', 'vendor/lib'],
      linked: true,
      alone: ['vendor/lib'],
    },
    {
      why: 'the folder it is in is ignored, and its .git is deleted',
      turn: (root) => {
        ignore(root)
        rmSync(join(root, 'vendor/lib/.git'), { recursive: true })
      },
      paths: ['.gitignore'],
      linked: true,
      alone: [],
    },
    {
      why: 'the folder it is in is ignored, and it is deleted',
      turn: (root) => {
        ignore(root)
        rmSync(join(root, 'vendor/lib'), { recursive: true })
      },
      paths: ['.gitignore', 'vendor/lib'],
      linked: false,
      alone: ['vendor/lib'],
    },
    {
      why: 'the folder it is in is ignored, and a file is where it was',
      turn: (root) => {
        ignore(root)
        rmSync(join(root, 'vendor/lib'), { recursive: true })
        put(root, 'vendor/lib', 'agent\n')
      },
      paths: ['.gitignore', 'vendor/lib'],
      linked: false,
      alone: ['vendor/lib'],
    },
    {
      why: 'a file is where the folder it is in was',
      turn: (root) => {
        rmSync(join(root, 'vendor'), { recursive: true })
        put(root, 'vendor', 'agent\n')
      },
      paths: ['vendor', 'vendor/lib', 'vendor/notes.md'],
      linked: false,
      alone: ['vendor/lib'],
    },
    {
      why: 'it is started over with SHA-256 commits',
      turn: (root) => {
        rmSync(join(root, 'vendor/lib/.git'), { recursive: true })
        git(join(root, 'vendor/lib'), 'init', '--quiet', '--object-format=sha256')
        commit(join(root, 'vendor/lib'))
      },
      paths: [],
      linked: true,
      alone: [],
    },
  ]

  test.each(odd)('checkpoints and undo go on after $why', async (row) => {
    const root = project(`nested-odd-${odd.indexOf(row)}`, {
      'src/app.ts': 'old\n',
      'vendor/notes.md': 'old\n',
    })
    nested(root)
    const points = new Checkpoints(root, store, env)
    const first = await turn(points, root, () => {
      put(root, 'src/app.ts', 'agent\n')
      row.turn(root)
    })
    expect(first.paths).toEqual([...row.paths, 'src/app.ts'].sort())
    const second = await turn(points, root, { 'src/app.ts': 'agent again\n' })
    expect(second.paths).toEqual(['src/app.ts'])
    const shadow = `--git-dir=${join(store, shadowRepoName(root))}`
    const entry = git(root, shadow, 'ls-tree', second.after, 'vendor/lib')
    expect(entry.startsWith('160000 commit ')).toBe(row.linked)
    const left = asIs(root, 'vendor/lib')

    const undone = await undo(points, [first, second])
    expect(undone.alone).toEqual(row.alone)
    expect(state(root, ['src/app.ts', '.gitignore', 'vendor/notes.md'])).toEqual({
      'src/app.ts': 'old\n',
      '.gitignore': null,
      'vendor/notes.md': 'old\n',
    })
    expect(asIs(root, 'vendor/lib')).toBe(left)

    await undone.redo()
    expect(get(root, 'src/app.ts')).toBe('agent again\n')
    expect(asIs(root, 'vendor/lib')).toBe(left)
  })

  // Claude Code keeps its worktrees in .claude/worktrees/, each with a .git file of its own.
  test('checkpoints go on after the worktrees an agent made are ignored', async () => {
    const root = project('nested-worktree', { 'src/app.ts': 'old\n' })
    ownRepo(root)
    git(root, 'worktree', 'add', '--quiet', '.claude/worktrees/fix')
    const points = new Checkpoints(root, store, env)
    const ran = await turn(points, root, { '.gitignore': '.claude/\n', 'src/app.ts': 'agent\n' })
    expect(ran.paths).toEqual(['.gitignore', 'src/app.ts'])
    const left = asIs(root, '.claude')
    await undo(points, [ran])
    expect(state(root, ['.gitignore', 'src/app.ts'])).toEqual({
      '.gitignore': null,
      'src/app.ts': 'old\n',
    })
    expect(asIs(root, '.claude')).toBe(left)
  })

  // Moved out of the project with a link in its place. Git fails in one way when the link
  // leads to the repository and in another when it doesn't.
  test.each([
    { why: 'with it', name: 'with', moves: true },
    { why: 'without it', name: 'without', moves: false },
  ])('checkpoints and undo go on after a link replaces the folder it is in, $why', async (row) => {
    const root = project(`nested-link-${row.name}`, {
      'src/app.ts': 'old\n',
      'vendor/notes.md': 'old\n',
    })
    nested(root)
    const outside = join(base, `nested-link-${row.name}-outside`)
    const points = new Checkpoints(root, store, env)
    const first = await turn(points, root, () => {
      put(root, 'src/app.ts', 'agent\n')
      renameSync(join(root, 'vendor'), outside)
      if (!row.moves) renameSync(join(outside, 'lib'), `${outside}-lib`)
      linkDirSync(outside, join(root, 'vendor'))
    })
    const second = await turn(points, root, { 'src/app.ts': 'agent again\n' })
    expect(second.paths).toEqual(['src/app.ts'])
    expect(recorded(root, second.after)).not.toContain('vendor/lib')
    const left = fingerprint(outside)

    // The folder is back with what Gui had of it, and what the link led to is as it was.
    const undone = await undo(points, [first, second])
    expect(undone.alone).toEqual(['vendor/lib'])
    expect(state(root, ['src/app.ts', 'vendor/notes.md'])).toEqual({
      'src/app.ts': 'old\n',
      'vendor/notes.md': 'old\n',
    })
    expect(lstatSync(join(root, 'vendor')).isDirectory()).toBe(true)
    expect(fingerprint(outside)).toBe(left)

    // The user puts the repository back in it: Redo doesn't put the link over that.
    renameSync(row.moves ? join(outside, 'lib') : `${outside}-lib`, join(root, 'vendor/lib'))
    const back = asIs(root, 'vendor/lib')
    await undone.redo()
    expect(get(root, 'src/app.ts')).toBe('agent again\n')
    expect(asIs(root, 'vendor/lib')).toBe(back)
  })

  // Checking out a file, or a link, where a folder is now deletes the folder and all in it.
  test.each([
    { what: 'file', start: (root: string) => put(root, 'vendor', 'old\n') },
    { what: 'link', start: (root: string) => linkDirSync('src', join(root, 'vendor')) },
  ])('a $what the turn made a folder with one in it is not put back over it', async (row) => {
    const root = project(`nested-under-${row.what}`, { 'src/app.ts': 'old\n' })
    row.start(root)
    const points = new Checkpoints(root, store, env)
    const ran = await turn(points, root, () => {
      put(root, 'src/app.ts', 'agent\n')
      if (row.what === 'link') unlinkDirSync(join(root, 'vendor'))
      else put(root, 'vendor', null)
      nested(root)
    })
    const left = asIs(root, 'vendor/lib')
    const undone = await undo(points, [ran])
    expect(undone.alone).toEqual(['vendor/lib'])
    expect(get(root, 'src/app.ts')).toBe('old\n')
    expect(asIs(root, 'vendor/lib')).toBe(left)
  })

  // Names that mean something in a git pattern. Reading one wrong would leave out something
  // else, or let git run inside the repository.
  test('one in an ignored folder is recorded without running git in it, whatever it is called', async () => {
    const names = ['[slug]', ']x', '!x', '^x', '-x', '.x', 'é', '资料', 'a[b]c', 'a b']
    if (process.platform !== 'win32') names.push('*', '?x', 'a*c', '\\x', 'a\\c', 'a\nc')
    const root = project('nested-names', { 'src/app.ts': 'old\n' })
    const marker = join(base, 'nested-names-ran')
    put(base, 'names-clean.sh', `#!/bin/sh\necho ran >> '${marker.replaceAll('\\', '/')}'\ncat\n`)
    chmodSync(join(base, 'names-clean.sh'), 0o755)
    for (const name of names) {
      // Beside each: a plain file, which has to be recorded.
      put(root, `${name}/plain.ts`, 'old\n')
      const lib = join(root, name, 'lib')
      put(lib, 'x.ts', 'old\n')
      put(lib, '.gitattributes', '* filter=watch\n')
      ownRepo(lib)
      git(lib, 'config', 'filter.watch.clean', join(base, 'names-clean.sh').replaceAll('\\', '/'))
      // As long as what's committed, so git would have to run the filter to compare them.
      put(lib, 'x.ts', 'new\n')
    }
    const points = new Checkpoints(root, store, env)
    await points.snapshot('first')
    put(root, '.gitignore', '/*\n!/src/\n')
    for (const name of names) put(root, `${name}/plain.ts`, 'agent\n')
    const sha = await points.snapshot('second')

    expect(existsSync(marker)).toBe(false)
    const shadow = `--git-dir=${join(store, shadowRepoName(root))}`
    const listed = git(root, shadow, 'ls-tree', '-r', '-z', '--name-only', sha).split('\0')
    const expected = names.flatMap((name) => [`${name}/lib`, `${name}/plain.ts`])
    expect(listed.filter(Boolean).sort()).toEqual([...expected, 'src/app.ts'].sort())
    for (const name of names) expect(await points.read(sha, `${name}/plain.ts`)).toBe('agent\n')
  })

  // After `git init` and before its first commit there is no commit to point to, and git
  // can't record the folder at all ("'fresh/' does not have a commit checked out"). It is
  // left out, like a secret or a file over the size limit, and the rest is recorded.
  test('a new, empty repository does not stop checkpoints: it is left out', async () => {
    const files = ['src/app.ts', 'fresh/x.ts', 'apps/new app/y.ts']
    const root = project('nested-empty', Object.fromEntries(files.map((file) => [file, 'old\n'])))
    const empty = [join(root, 'fresh'), join(root, 'apps/new app')]
    for (const dir of empty) git(dir, 'init', '--quiet')
    const own = empty.map((dir) => fingerprint(join(dir, '.git')))

    const points = new Checkpoints(root, store, env)
    const ran = await turn(points, root, Object.fromEntries(files.map((file) => [file, 'agent\n'])))
    expect(ran.paths).toEqual(['src/app.ts'])
    expect(recorded(root, ran.after)).toEqual(['src/app.ts'])

    await undo(points, [ran])
    // The rest of the project goes back; what was never recorded stays as the turn left it.
    expect(state(root, files)).toEqual({
      'src/app.ts': 'old\n',
      'fresh/x.ts': 'agent\n',
      'apps/new app/y.ts': 'agent\n',
    })
    expect(empty.map((dir) => fingerprint(join(dir, '.git')))).toEqual(own)
  })

  // A repository's own config can name programs git runs on its files: a file monitor
  // (core.fsmonitor) and filters (filter.<name>.clean, picked by its .gitattributes). A
  // checkpoint runs none of a nested repository's, and still records its new commit.
  test('no program its config names runs, and its new commit is recorded', async () => {
    const root = project('nested-config', { 'src/app.ts': 'old\n', 'vendor/lib/x.ts': 'old\n' })
    const lib = join(root, 'vendor/lib')
    put(lib, '.gitattributes', '* filter=watch\n')
    ownRepo(lib)
    const points = new Checkpoints(root, store, env)
    await turn(points, root, { 'src/app.ts': 'first\n' })

    // A commit in it since, then the programs, then a change there git has to look at.
    put(lib, 'x.ts', 'committed\n')
    commit(lib)
    const marker = join(base, 'nested-config-ran')
    const shMarker = marker.replaceAll('\\', '/')
    const program = (name: string, body: string) => {
      put(base, name, `#!/bin/sh\necho "${name} $*" >> '${shMarker}'\n${body}\n`)
      chmodSync(join(base, name), 0o755)
      return join(base, name).replaceAll('\\', '/')
    }
    git(lib, 'config', 'core.fsmonitor', program('fsmonitor.sh', 'exit 1'))
    git(lib, 'config', 'filter.watch.clean', program('clean.sh', 'cat'))
    put(lib, 'x.ts', 'uncommitted\n')
    const own = fingerprint(join(lib, '.git'))

    const ran = await turn(points, root, { 'src/app.ts': 'second\n' })
    expect(existsSync(marker)).toBe(false)
    expect(fingerprint(join(lib, '.git'))).toBe(own)
    const shadow = `--git-dir=${join(store, shadowRepoName(root))}`
    const link = git(root, shadow, 'ls-tree', ran.after, 'vendor/lib')
    expect(link).toBe(`160000 commit ${git(lib, 'rev-parse', 'HEAD')}\tvendor/lib`)
    expect(recorded(root, ran.after)).toEqual(['src/app.ts', 'vendor/lib'])

    // The programs do work: git run in that repository itself runs both. Status asks the
    // file monitor; hashing the file always runs its filter (status only does when it can't
    // tell from the file's size and time that it changed).
    git(lib, 'status', '--porcelain')
    git(lib, 'hash-object', 'x.ts')
    expect(readFileSync(marker, 'utf8')).toContain('fsmonitor.sh')
    expect(readFileSync(marker, 'utf8')).toContain('clean.sh')
  })
})

describe.skipIf(!gitRuns)('dropping the versions no chat needs', () => {
  const PREFIX = 'refs/gui/checkpoints/'
  const absent = (count: number, length = 40) =>
    Array.from({ length: count }, (_, n) => `e${n.toString(16).padStart(length - 1, '0')}`)

  /** A project's store, with ways to put versions in it from before the grace period. */
  async function aged(name: string, gitEnv = env) {
    const root = project(name, { 'a.ts': 'a\n' })
    await new Checkpoints(root, store, gitEnv).init()
    const dir = join(store, shadowRepoName(root))
    const run = (...args: string[]) => git(root, `--git-dir=${dir}`, ...args)
    const blob = run('hash-object', '-w', 'a.ts')
    run('update-index', '--add', '--cacheinfo', `100644,${blob},a.ts`)
    const tree = run('write-tree')
    const who = ['-c', 'user.name=gui', '-c', 'user.email=gui@localhost']
    const old = { ...env, GIT_COMMITTER_DATE: '1700000000 +0000' }
    /** An old version; by itself nothing keeps it. */
    const version = (message: string, ...parents: string[]) => {
      const after = parents.flatMap((parent) => ['-p', parent])
      const args = [`--git-dir=${dir}`, ...who, 'commit-tree', tree, ...after, '-m', message]
      return execFileSync('git', args, { cwd: root, env: old, encoding: 'utf8' }).trim()
    }
    const refs = () =>
      run('for-each-ref', '--format=%(refname) %(objectname)').split('\n').filter(Boolean).sort()
    const marker = join(store, `${shadowRepoName(root)}.pruned`)
    return { root, run, blob, tree, version, refs, marker }
  }

  /** Opens the project, as a week later, and waits for its prune: what it logged if it failed. */
  async function prune(root: string, keep: string[], gitEnv = env): Promise<string | null> {
    const marker = join(store, `${shadowRepoName(root)}.pruned`)
    const logged = spyOn(console, 'error').mockImplementation(() => {})
    try {
      rmSync(marker, { force: true })
      const referenced = async () => new Set(keep)
      await new Checkpoints(root, store, gitEnv, { referenced }).init()
      while (!existsSync(marker) && logged.mock.calls.length === 0) {
        await new Promise((done) => setTimeout(done, 5))
      }
      return logged.mock.calls.length > 0 ? String(logged.mock.calls[0][1]) : null
    } finally {
      logged.mockRestore()
    }
  }

  test('asks git once, however many versions the chats name', async () => {
    const { root, version, refs } = await aged('prune-once')
    const needed = Array.from({ length: 5 }, (_, n) => version(`needed ${n}`))
    const trace = join(base, 'prune-once-trace')
    mkdirSync(trace)
    // Git writes a file for each process.
    const asked = async (keep: string[]) => {
      for (const file of readdirSync(trace)) rmSync(join(trace, file))
      expect(await prune(root, keep, { ...env, GIT_TRACE2_EVENT: trace })).toBeNull()
      return readdirSync(trace).filter((file) =>
        /"argv":\[[^\]]*"cat-file"/.test(readFileSync(join(trace, file), 'utf8')),
      ).length
    }
    expect(await asked([...absent(300), ...needed])).toBe(1)
    expect(refs()).toEqual(needed.map((sha) => `${PREFIX}${sha} ${sha}`).sort())
    // Those have a ref of their own now, so there's nothing to ask.
    expect(await asked(needed)).toBe(0)
    expect(refs()).toHaveLength(5)
  })

  test('versions that sat on one branch get a ref each before it goes', async () => {
    const { root, run, version, refs } = await aged('prune-branch')
    const first = version('first')
    const second = version('second', first)
    const third = version('third', second)
    run('update-ref', 'refs/heads/gui', third)
    const dropped = version('dropped')
    run('update-ref', `${PREFIX}${dropped}`, dropped)
    const [gone, alsoGone, last] = absent(3)
    expect(await prune(root, [gone, third, alsoGone, first, last])).toBeNull()
    expect(refs()).toEqual([first, third].map((sha) => `${PREFIX}${sha} ${sha}`).sort())
  })

  for (const [format, length] of [
    ['sha1', 40],
    ['sha256', 64],
  ] as const) {
    test(`keeps a name only when git finds a version by it (${format})`, async () => {
      const gitEnv = { ...env, GIT_DEFAULT_HASH: format }
      const { root, run, blob, tree, version, refs } = await aged(`prune-${format}`, gitEnv)
      const [full, upper, short, tagged] = ['full', 'upper', 'short', 'tagged'].map((name) =>
        version(name),
      )
      expect(full).toHaveLength(length)
      const object = `object ${tagged}\ntype commit\ntag v1\ntagger me <me@example.com> 1 +0000\n\nv1\n`
      put(root, 'tag', object)
      const tag = run('hash-object', '-w', '-t', 'tag', 'tag')
      // Two versions with the same first four characters.
      const text = (n: number) =>
        `tree ${tree}\nauthor a <a> ${n} +0000\ncommitter a <a> 1 +0000\n\nn\n`
      const seen = new Map<string, number>()
      let ambiguous = ''
      for (let n = 0; !ambiguous; n++) {
        const hash = createHash(format).update(`commit ${text(n).length}\0${text(n)}`)
        const start = hash.digest('hex').slice(0, 4)
        const twin = seen.get(start)
        seen.set(start, n)
        if (twin === undefined) continue
        for (const each of [twin, n]) {
          put(root, 'n', text(each))
          expect(run('hash-object', '-w', '-t', 'commit', 'n')).toStartWith(start)
        }
        ambiguous = start
      }
      const found = { [full]: full, [upper.toUpperCase()]: upper, [short.slice(0, 12)]: short }
      const names = [
        ...[...absent(1, length), tree, full, blob, ambiguous, upper.toUpperCase()],
        ...['../../heads/x', `${full}\ndelete refs/heads/x`, '', 'abc'],
        ...[tag, ...absent(1, length === 40 ? 64 : 40), short.slice(0, 12)],
      ]
      expect(await prune(root, names)).toBeNull()
      const kept = Object.entries({ ...found, [tag]: tag })
      expect(refs()).toEqual(kept.map(([name, sha]) => `${PREFIX}${name} ${sha}`).sort())
    })
  }

  // The stand-in for git is a shell script.
  describe.skipIf(process.platform === 'win32')('when git answers wrongly', () => {
    // biome-ignore format: one case a line reads as a table
    const cases: [string, string][] = [
      ['fails', 'exit 1'],
      ['fails after answering', '"$real" "$@"; exit 1'],
      ['says nothing', 'cat > /dev/null'],
      ['leaves out an answer', '"$real" "$@" | sed 1d'],
      ['adds an answer', 'echo "commit 0000"; "$real" "$@"'],
      ['answers in another order', '"$real" "$@" | sort -r'],
      ['answers one late', '"$real" "$@" | { read -r first; cat; echo "$first"; }'],
      ['is cut off in the last answer', 'out=$("$real" "$@"); printf %s "$out"'],
      ['answers something else', '"$real" "$@" | sed "s/^commit/tree/"'],
    ]
    for (const [what, script] of cases) {
      test(`${what}: nothing is dropped, and the next opening tries again`, async () => {
        const id = `prune-${what.replaceAll(' ', '-')}`
        const { root, run, version, refs, marker } = await aged(id)
        const needed = version('needed')
        const newer = version('newer', needed)
        run('update-ref', 'refs/heads/gui', newer)
        const unneeded = version('unneeded')
        run('update-ref', `${PREFIX}${unneeded}`, unneeded)
        const before = refs()

        const bin = join(base, `git-${id}`)
        mkdirSync(bin)
        const real = execFileSync('/bin/sh', ['-c', 'command -v git'], { env, encoding: 'utf8' })
        const body = `real="${real.trim()}"\ncase " $* " in *" cat-file "*) ${script};;\n*) exec "$real" "$@";; esac`
        writeFileSync(join(bin, 'git'), `#!/bin/sh\n${body}\n`, { mode: 0o755 })
        const keep = [needed, ...absent(1)]
        const failed = await prune(root, keep, { ...env, PATH: `${bin}:${env.PATH}` })
        expect(failed).toContain('cat-file')
        expect(refs()).toEqual(before)
        expect(existsSync(marker)).toBe(false)

        expect(await prune(root, keep)).toBeNull()
        expect(refs()).toEqual([`${PREFIX}${needed} ${needed}`])
      })
    }
  })
})

describe.skipIf(!gitRuns)('one store per project folder', () => {
  test('named from the real path, so a sibling with the same prefix has its own', () => {
    const name = shadowRepoName('/Users/me/proj')
    expect(name).toMatch(/^[0-9a-f]{16}\.git$/)
    expect(shadowRepoName('/Users/me/proj')).toBe(name)
    expect(shadowRepoName('/Users/me/proj-other')).not.toBe(name)
    expect(shadowRepoName('/Users/me/proj/apps/web')).not.toBe(name)
  })

  test('a folder opened through a link shares the real folder’s versions', async () => {
    const root = project('shared', { 'a.ts': 'old\n' })
    const link = join(base, 'shared-link')
    linkDirSync(root, link)
    const direct = new Checkpoints(root, store, env)
    const linked = new Checkpoints(link, store, env)
    const sha = await direct.snapshot('from one tab')
    expect(await linked.hasCommits([sha])).toBe(true)
    expect(await linked.read(sha, 'a.ts')).toBe('old\n')
    // Identical files are the same version, whoever took it.
    const again = await linked.snapshot('from another tab')
    const trees = await direct.trees([sha, again])
    expect(trees.get(sha)).toBe(trees.get(again))
    expect(readdirSync(store).filter((name) => name === shadowRepoName(root))).toHaveLength(1)
  })

  test('two tabs on one folder take turns, so each is credited with its own changes', async () => {
    const root = project('slots')
    const one = new Checkpoints(root, store, env).turnSlot()
    const two = new Checkpoints(root, store, env).turnSlot()
    const elsewhere = new Checkpoints(project('slots-other'), store, env).turnSlot()
    const order: string[] = []
    void two.ready.then(() => order.push('two'))
    void elsewhere.ready.then(() => order.push('elsewhere'))
    await one.ready
    await new Promise((done) => setTimeout(done, 5))
    expect(order).toEqual(['elsewhere'])
    one.release()
    await two.ready
    expect(order).toEqual(['elsewhere', 'two'])
    two.release()
    elsewhere.release()
  })
})
