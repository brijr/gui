import {
  afterAll,
  beforeAll,
  describe,
  expect,
  mock,
  setDefaultTimeout,
  spyOn,
  test,
} from 'bun:test'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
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
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Readable } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { execFileSync, spawnProcess } from '../src/main/process'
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

// For this file's tests and hooks, not those of others. Most start many git processes, which a
// busy Windows runner takes over the usual 5 s for, as GitHub's Macs have for the first `xcrun`.
setDefaultTimeout(30_000)

// Checkpoints asks `developerTools` whether git can run, and that reads the login shell's
// environment through Electron (shell-env.ts). Here the environment is this process's.
const actualShellEnv = { ...(await import('../src/main/shell-env')) }
mock.module('../src/main/shell-env', () => ({
  ...actualShellEnv,
  getShellEnv: async () => ({ PATH: process.env.PATH }),
  addToPath: async () => {},
}))
const { Checkpoints, holdCheckout, shadowRepoName } = await import('../src/main/checkpoints')
const { developerTools } = await import('../src/main/developer-tools')
/** False on a Mac without Apple's developer tools, where running git would offer to install them. */
const gitRuns = await developerTools.gitAvailable()

type Checkpoints = InstanceType<typeof Checkpoints>
type LeftAlone = Awaited<ReturnType<Checkpoints['restore']>>[number]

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
})

afterAll(() => {
  mock.module('../src/main/shell-env', () => actualShellEnv)
  rmSync(base, { recursive: true, force: true })
})

/** A file's text, or null when it isn't there (or is a folder). */
type Text = string | null

function put(root: string, file: string, text: Text) {
  const path = join(root, file)
  if (text === null) return rmSync(path, { force: true })
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}

const get = (root: string, file: string): Text =>
  existsSync(join(root, file)) && !statSync(join(root, file)).isDirectory()
    ? readFileSync(join(root, file), 'utf8')
    : null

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
    ...['commit', '--allow-empty', '-qm', 'mine'],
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

/** Whether taking a file's permissions away keeps this process from it: not on Windows, nor for root. */
const CAN_CHMOD = process.platform !== 'win32' && process.getuid?.() !== 0
/** Whether `lock` below works. */
const CAN_LOCK = CAN_CHMOD || process.platform === 'win32'

/**
 * Keeps everyone from reading the file at `path` until the function it returns is called: on
 * Windows as a database does, by holding it open for itself alone, elsewhere by its permissions.
 */
async function lock(path: string): Promise<() => Promise<void>> {
  if (process.platform !== 'win32') {
    chmodSync(path, 0)
    return async () => chmodSync(path, 0o644)
  }
  const script =
    "$f = [IO.File]::Open($env:LOCKED, 'Open', 'ReadWrite', 'None'); 'held'; [void][Console]::In.ReadLine(); $f.Close()"
  const holder = spawnProcess('powershell.exe', ['-NoProfile', '-Command', script], {
    env: { ...process.env, LOCKED: path },
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  const closed = once(holder, 'close')
  await Promise.race([once(holder.stdout as Readable, 'data'), closed])
  return async () => {
    holder.stdin?.end('\n')
    await closed
  }
}

/** Git's environment with a git that runs `script` and fails on its first `times` calls of `add`. */
function failingGit(name: string, script: string, times: number): NodeJS.ProcessEnv {
  const bin = join(base, `git-${name}`)
  mkdirSync(bin)
  const real = execFileSync('/bin/sh', ['-c', 'command -v git'], { env, encoding: 'utf8' }).trim()
  const count = `$(ls "${bin}" | grep -c '^add-')`
  const body = `case " $* " in *" add "*) if [ ${count} -lt ${times} ]; then
: > "${bin}/add-$$"; ${script}; exit 128; fi;; esac
exec "${real}" "$@"`
  writeFileSync(join(bin, 'git'), `#!/bin/sh\n${body}\n`, { mode: 0o755 })
  return { ...env, PATH: `${bin}:${env.PATH}` }
}

/** Long enough for a file's time and a checkpoint's (whole seconds) to be told apart. */
const aWhile = (ms = 1100) => new Promise((resolve) => setTimeout(resolve, ms))

/** What `texts` has for the files in `files`. */
const only = (texts: Record<string, string> = {}, files: Record<string, string>) =>
  Object.fromEntries(Object.entries(texts).filter(([file]) => file in files))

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

const names = (alone: LeftAlone[]) => [...new Set(alone.map((each) => each.name))].sort()

/**
 * Undo of `turns` (a turn and every later one), as `restoreTurn` does it. `warned` is what
 * the "Overwrite changes made outside Gui?" prompt would list; `alone` is what the turn's
 * notice then names ("Undo left my-app alone. …"), and `why` the reasons it gives; `redo` is
 * the way back, and resolves to what it left alone in turn.
 */
async function undo(points: Checkpoints, turns: Turn[]) {
  const current = await points.snapshot('before restoring')
  const paths = [...new Set(turns.flatMap((each) => each.paths))]
  const how = { since: turns.at(-1)?.after, undo: turns }
  const { edited: warned } = await points.changes(turns[0].before, paths, how)
  const alone = await points.restore(turns[0].before, paths, how)
  const kept = alone.flatMap((each) => (each.why === 'repository' ? [] : each.files))
  const redo = async () => {
    await points.snapshot('before redo')
    const back = { since: turns[0].before, redo: turns }
    const changed = paths.filter((path) => !kept.includes(path))
    return names(await points.restore(current, changed, back))
  }
  return { warned, alone: names(alone), why: [...new Set(alone.map((each) => each.why))], redo }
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

  // Each file goes back to how it was before the first of the undone turns that changed it, as
  // it does when they are undone one at a time.
  test('what the user did between the turns stays, also to files a later turn changed', async () => {
    const root = project('turns-between', { 'a.ts': 'start\n', 'b.ts': 'start\n' })
    const points = new Checkpoints(root, store, env)
    const first = await turn(points, root, { 'a.ts': 'first\n' })
    put(root, 'b.ts', 'mine\n')
    put(root, 'new.ts', 'mine\n')
    const second = await turn(points, root, { 'b.ts': 'second\n', 'new.ts': 'second\n' })

    const undone = await undo(points, [first, second])
    expect(undone.alone).toEqual([])
    const all = ['a.ts', 'b.ts', 'new.ts']
    expect(state(root, all)).toEqual({ 'a.ts': 'start\n', 'b.ts': 'mine\n', 'new.ts': 'mine\n' })
    expect(await undone.redo()).toEqual([])
    const redone = { 'a.ts': 'first\n', 'b.ts': 'second\n', 'new.ts': 'second\n' }
    expect(state(root, all)).toEqual(redone)
  })

  // Which changes count is in tests/fast/chat-undo. These are about finding them.
  describe('the warning lists what the user did between them that Undo would take', () => {
    test('between any two of very many turns', async () => {
      const root = project('between-many', { 'a.ts': 'start\n', 'b.ts': 'start\n' })
      const points = new Checkpoints(root, store, env)
      const first = await turn(points, root, { 'a.ts': 'first\n', 'b.ts': 'first\n' })
      put(root, 'a.ts', 'mine\n')
      put(root, 'c.ts', 'generated\n')
      // Between each of these turns and the next, something generates the file again: always the
      // same two versions, so one turn is recorded and stands for all of them.
      const again = await turn(points, root, { 'c.ts': 'agent\n' })
      put(root, 'b.ts', 'mine\n')
      const last = await turn(points, root, { 'c.ts': 'last\n' })
      const undone = await undo(points, [first, ...Array(60).fill(again), last])
      expect(undone.warned).toEqual(['a.ts', 'b.ts'])
      expect(state(root, ['a.ts', 'b.ts', 'c.ts'])).toEqual({
        'a.ts': 'start\n',
        'b.ts': 'start\n',
        'c.ts': 'generated\n',
      })
    })

    test('also to a file too large to record for a while, unless it’s as the turn left it', async () => {
      for (const [name, last, warned] of [
        ['compacted', 'compacted\n', ['big.db']],
        ['back', 'agent\n', []],
      ] as const) {
        const root = project(`between-large-${name}`, { 'a.ts': 'old\n', 'big.db': 'old\n' })
        const points = new Checkpoints(root, store, env)
        const first = await turn(points, root, { 'big.db': 'agent\n' })
        truncateSync(join(root, 'big.db'), MAX_CHECKPOINT_FILE_BYTES + 1)
        const second = await turn(points, root, { 'a.ts': 'agent\n' })
        const third = await turn(points, root, { 'big.db': last })
        const undone = await undo(points, [first, second, third])
        expect(undone.warned).toEqual([...warned])
        expect(get(root, 'big.db')).toBe('old\n')
      }
    })

    test('not what it puts back: the first turn’s version can’t say how the file was', async () => {
      const start = { '.gitignore': 'data/\n', 'data/a.txt': 'old\n' }
      const root = project('between-unignored', start)
      const points = new Checkpoints(root, store, env)
      const first = await turn(points, root, { '.gitignore': '' })
      expect(first.paths).toEqual(['.gitignore', 'data/a.txt'])
      put(root, 'data/a.txt', 'mine\n')
      const second = await turn(points, root, { 'data/a.txt': 'second\n' })
      const undone = await undo(points, [first, second])
      expect(undone.warned).toEqual([])
      expect(state(root, Object.keys(start))).toEqual({ ...start, 'data/a.txt': 'mine\n' })
    })
  })
})

// The user's own git settings hold in the store too (their global ignore rules, their filters). These
// would stop git from recording files, or from seeing that they changed.
describe.skipIf(!gitRuns)("the user's git settings", () => {
  const SETTINGS = [
    // Git refuses a file whose line endings don't come back as they are.
    { name: 'safecrlf', value: 'true', attributes: '* text=auto\n' },
    { name: 'safecrlf', value: 'true', attributes: '* text=auto eol=crlf\n' },
    // Git takes a file it has recorded to be unchanged from then on.
    { name: 'ignoreStat', value: 'true', attributes: '' },
  ]
  for (const [i, { name, value, attributes }] of SETTINGS.entries()) {
    test(`with core.${name}=${value} and "${attributes.trim()}", a turn is seen and undone`, async () => {
      const settings = join(base, `settings-${i}`)
      writeFileSync(settings, `[core]\n\t${name} = ${value}\n`)
      const files = {
        'windows.txt': 'a\r\nb\r\n',
        'unix.txt': 'a\nb\n',
        'src/app.ts': 'old\n',
        ...(attributes && { '.gitattributes': attributes }),
      }
      const root = project(`settings-project-${i}`, files)
      const points = new Checkpoints(root, store, { ...env, GIT_CONFIG_GLOBAL: settings })
      const text = (file: string) => get(root, file)?.replaceAll('\r\n', '\n')
      for (const agent of ['new\n', 'newer\n']) {
        const ran = await turn(points, root, { 'src/app.ts': agent, 'windows.txt': 'c\r\n' })
        expect(ran.paths).toEqual(['src/app.ts', 'windows.txt'])
        expect(await undo(points, [ran])).toMatchObject({ warned: [], alone: [] })
        expect([text('src/app.ts'), text('windows.txt')]).toEqual(['old\n', 'a\nb\n'])
        expect(get(root, 'unix.txt')).toBe(files['unix.txt'])
      }
    })
  }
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
      await expect(points.changes(sha, [path])).rejects.toThrow(error)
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
      await expect(points.changes(version, ['src/app.ts'])).rejects.toThrow(invalid)
      await expect(points.hasCommits([sha, version])).rejects.toThrow(invalid)
      await expect(points.trees([version])).rejects.toThrow(invalid)
    })

    test('a version that was never saved is reported missing, and restores nothing', async () => {
      const unknown = 'f'.repeat(40)
      expect(await points.hasCommits([sha])).toBe(true)
      expect(await points.hasCommits([sha, unknown])).toBe(false)
      await expect(points.restore(unknown, ['src/app.ts'])).rejects.toThrow(/git cat-file failed/)
      expect(get(root, 'src/app.ts')).toBe('x\n')
    })
  })
})

describe.skipIf(!gitRuns)('undo never writes outside the project', () => {
  test('a file the turn added is left alone behind a link that replaced its folder', async () => {
    const root = project('link-remove', { 'keep.ts': 'x\n' })
    const outside = project('link-remove-outside', { 'new.ts': 'theirs\n' })
    const points = new Checkpoints(root, store, env)
    const ran = await turn(points, root, { 'gen/new.ts': 'agent\n' })
    rmSync(join(root, 'gen'), { recursive: true })
    linkDirSync(outside, join(root, 'gen'))
    expect((await undo(points, [ran])).alone).toEqual(['gen'])
    expect(lstatSync(join(root, 'gen')).isSymbolicLink()).toBe(true)
    expect(get(outside, 'new.ts')).toBe('theirs\n')
  })

  test('a file the turn added is left alone behind an in-project link that replaced its folder', async () => {
    const root = project('link-remove-in-project', { 'b/x.ts': 'keep\n' })
    const points = new Checkpoints(root, store, env)
    const ran = await turn(points, root, { 'a/x.ts': 'agent\n' })
    rmSync(join(root, 'a'), { recursive: true })
    linkDirSync(join(root, 'b'), join(root, 'a'))
    expect((await undo(points, [ran])).alone).toEqual(['a'])
    expect(lstatSync(join(root, 'a')).isSymbolicLink()).toBe(true)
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

  test('a file the turn changed is not restored through one, or in its place', async () => {
    const root = project('link-restore', { 'pages/index.html': 'old\n' })
    const outside = project('link-restore-outside', { 'index.html': 'theirs\n' })
    const points = new Checkpoints(root, store, env)
    const ran = await turn(points, root, { 'pages/index.html': 'agent\n' })
    rmSync(join(root, 'pages'), { recursive: true })
    linkDirSync(outside, join(root, 'pages'))
    expect((await undo(points, [ran])).alone).toEqual(['pages'])
    expect(get(outside, 'index.html')).toBe('theirs\n')
    expect(lstatSync(join(root, 'pages')).isSymbolicLink()).toBe(true)
  })

  test('a nested link along a restored path stays, and so does its target', async () => {
    const root = project('link-restore-nested', { 'a/b/index.html': 'old\n' })
    const outside = project('link-restore-nested-outside', { 'index.html': 'theirs\n' })
    const points = new Checkpoints(root, store, env)
    const ran = await turn(points, root, { 'a/b/index.html': 'agent\n' })
    rmSync(join(root, 'a/b'), { recursive: true })
    linkDirSync(outside, join(root, 'a/b'))
    expect((await undo(points, [ran])).alone).toEqual(['a/b'])
    expect(get(outside, 'index.html')).toBe('theirs\n')
    expect(lstatSync(join(root, 'a/b')).isSymbolicLink()).toBe(true)
  })

  test('one stays for a file only some of the turns’ checkpoints can speak for, too', async () => {
    const root = project('link-half-known', { '.gitignore': '*.db\n', 'data/x.db': 'old\n' })
    const points = new Checkpoints(root, store, env)
    const first = await turn(points, root, { '.gitignore': '' })
    const second = await turn(points, root, { 'data/x.db': 'agent\n' })
    renameSync(join(root, 'data'), join(root, 'moved'))
    linkDirSync(join(root, 'moved'), join(root, 'data'))
    expect((await undo(points, [first, second])).alone).toContain('data')
    expect(lstatSync(join(root, 'data')).isSymbolicLink()).toBe(true)
    expect(get(root, 'moved/x.db')).toBe('agent\n')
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

  // The turn "deleted" it by that alone. The undo finds it as it was, and the redo has to leave it.
  test('a recorded file that another tab’s undo had ignored again during the turn', async () => {
    const files = { 'src/app.ts': 'old\n', 'dev.db': 'data\n', '.gitignore': '*.db\n' }
    const root = project('left-out-again', files)
    const points = new Checkpoints(root, store, env)
    const other = await turn(points, root, () => put(root, '.gitignore', ''))
    expect(other.paths).toEqual(['.gitignore', 'dev.db'])
    const before = await points.snapshot('before turn')
    await undo(points, [other])
    put(root, 'src/app.ts', 'agent\n')
    const after = await points.snapshot('after turn')
    const paths = (await points.diff(before, after)).map((change) => change.path)
    expect(paths).toEqual(['.gitignore', 'dev.db', 'src/app.ts'])
    const undone = { before, after, paths }
    await undo(points, [undone])
    expect([get(root, 'src/app.ts'), get(root, 'dev.db')]).toEqual(['old\n', 'data\n'])
    await points.snapshot('before redo')
    const left = await points.restore(after, paths, { since: before, redo: [undone] })
    expect(left).toEqual([{ name: 'dev.db', why: 'ignored', files: ['dev.db'] }])
    expect([get(root, 'src/app.ts'), get(root, 'dev.db')]).toEqual(['agent\n', 'data\n'])
  })
})

describe.skipIf(!gitRuns)('many new or changed files', () => {
  // Making a file is slow on Windows, and git makes one for everything it records: 25 s before
  // the first message in a project of 5,000 files. So the contents go into one pack first.
  // What is recorded must be just what `git add` alone records.
  const MANY = 150
  const many = (text: (i: number) => string) =>
    Object.fromEntries(Array.from({ length: MANY }, (_, i) => [`src/d${i % 9}/f${i}.ts`, text(i)]))
  const lines = (i: number, end = '\n') => `export const a${i} = ${i}${end}`.repeat(3)

  /** How many objects the shadow repo of `root` has in files of their own and in packs. */
  function stored(root: string) {
    const out = git(root, `--git-dir=${join(store, shadowRepoName(root))}`, 'count-objects', '-v')
    const count = (name: string) => Number(new RegExp(`^${name}: (\\d+)`, 'm').exec(out)?.[1])
    return { alone: count('count'), packed: count('in-pack'), packs: count('packs') }
  }

  /** The tree `git add` alone makes of `root`, in a repository of its own. */
  function plainTree(root: string, gitEnv = env) {
    const dir = mkdtempSync(join(base, 'plain-'))
    const run = (...args: string[]) =>
      execFileSync(
        'git',
        [`--git-dir=${dir}`, `--work-tree=${root}`, '-c', 'core.autocrlf=false', ...args],
        { cwd: root, env: gitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
      ).trim()
    run('init', '--quiet')
    run('add', '-A')
    return run('write-tree')
  }

  // Shouts what it is given: what a filter was there to take out must not be stored either.
  const FILTER = {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'filter.shout.clean',
    GIT_CONFIG_VALUE_0: 'tr a-z A-Z',
  }
  const ATTRIBUTES: Record<string, string> = {
    none: '',
    'text=auto': '* text=auto\n',
    'every kind': [
      '* text=auto eol=lf',
      '*.txt text eol=crlf',
      '*.raw -text',
      '*.id ident',
      '*.loud filter=shout',
      '*.wide working-tree-encoding=UTF-16LE',
      '',
    ].join('\n'),
  }

  for (const [kind, attributes] of Object.entries(ATTRIBUTES)) {
    for (const format of ['sha1', 'sha256']) {
      test(`the first snapshot is the one git makes alone (attributes: ${kind}; ${format})`, async () => {
        const root = project(`many-${kind.replace(/\W/g, '-')}-${format}`, {
          ...many((i) => lines(i, i % 2 ? '\r\n' : '\n')),
          'empty.ts': '',
          'one.ts': 'x',
          'mixed.ts': 'a\r\nb\nc\r\n',
          'lone.ts': 'a\r\nb\rc\r\n',
          'zero.bin': 'a\r\n\0b\r\n',
          'control.bin': `${'\x01'.repeat(50)}\r\n`,
          'windows.txt': 'a\r\nb\r\n',
          'as-is.raw': 'a\r\nb\r\n',
          'name.id': '$Id: 0123 $\n',
          'quiet.loud': 'hush\r\n',
          'wide.wide': 'a\0\r\0\n\0',
          'ünïcödé/日本語 “x”.ts': 'é\r\n',
          'a [b] #1 !.ts': 'x\n',
          'run.sh': '#!/bin/sh\n',
          'big.txt': 'line\r\n'.repeat(60_000),
          ...(attributes && { '.gitattributes': attributes }),
        })
        writeFileSync(join(root, 'latin.ts'), Buffer.from([0xe9, 0xff, 0x0d, 0x0a, 0x80, 0x0a]))
        writeFileSync(join(root, 'limit.bin'), '')
        truncateSync(join(root, 'limit.bin'), MAX_CHECKPOINT_FILE_BYTES)
        chmodSync(join(root, 'run.sh'), 0o755)
        if (CAN_SYMLINK_FILES) symlinkSync('src/d1/f1.ts', join(root, 'link.ts'))
        const gitEnv = { ...env, ...FILTER, GIT_DEFAULT_HASH: format }
        const points = new Checkpoints(root, store, gitEnv)
        const sha = await points.snapshot('first')
        expect((await points.trees([sha])).get(sha)).toBe(plainTree(root, gitEnv))
        const { alone, packed, packs } = stored(root)
        expect(packs).toBe(1)
        expect(packed).toBeGreaterThanOrEqual(MANY)
        expect(alone).toBeLessThan(40)
      }, 20_000)
    }
  }

  test('later ones too, and an ordinary turn makes no pack', async () => {
    const attributes = '* text=auto eol=lf\n'
    const root = project('many-later', { '.gitattributes': attributes, 'a.ts': 'old\n' })
    const points = new Checkpoints(root, store, env)
    const first = await turn(points, root, { 'a.ts': 'new\n', 'b.ts': 'new\n' })
    expect(stored(root).packs).toBe(0)
    // An agent that formats the whole project, say.
    const second = await turn(
      points,
      root,
      many((i) => lines(i, '\r\n')),
    )
    expect(stored(root)).toMatchObject({ packs: 1, packed: MANY })
    const third = await turn(
      points,
      root,
      many((i) => lines(i + 1)),
    )
    expect(stored(root).packs).toBe(2)
    expect((await points.trees([third.after])).get(third.after)).toBe(plainTree(root))
    await undo(points, [third])
    expect((await points.trees([second.after])).get(second.after)).toBe(plainTree(root))
    await undo(points, [first, second])
    expect(state(root, ['a.ts', 'b.ts', 'src/d1/f1.ts'])).toEqual({
      'a.ts': 'old\n',
      'b.ts': null,
      'src/d1/f1.ts': null,
    })
  }, 20_000)

  test('what a filter takes out is never stored', async () => {
    const root = project('many-filtered', {
      ...many((i) => `hush ${i}\n`),
      '.gitattributes': 'src/d1/* filter=shout\n',
    })
    const points = new Checkpoints(root, store, { ...env, ...FILTER })
    const sha = await points.snapshot('first')
    expect(await points.read(sha, 'src/d1/f1.ts')).toBe('HUSH 1\n')
    expect(stored(root).packs).toBe(1)
    const objects = git(
      root,
      `--git-dir=${join(store, shadowRepoName(root))}`,
      ...['cat-file', '--batch-all-objects', '--batch-check=%(objectname)'],
    ).split('\n')
    expect(objects).toContain(git(root, 'hash-object', '--no-filters', 'src/d2/f2.ts'))
    expect(objects).not.toContain(git(root, 'hash-object', '--no-filters', 'src/d1/f1.ts'))
  }, 20_000)

  test.skipIf(!CAN_LOCK)(
    'one Gui can’t read is left out, and the others are still in one pack',
    async () => {
      const root = project('many-unread', { ...many(lines), 'db/dev.sqlite': 'mine\n' })
      const unlock = await lock(join(root, 'db/dev.sqlite'))
      const points = new Checkpoints(root, store, env)
      try {
        const sha = await points.snapshot('first')
        expect(recorded(root, sha)).toEqual(Object.keys(many(lines)).sort())
        expect(stored(root)).toMatchObject({ packs: 1, packed: MANY })
      } finally {
        await unlock()
      }
    },
    20_000,
  )

  test.skipIf(process.platform === 'win32')(
    'when storing them in one pack fails, they are recorded as before, and nothing is left behind',
    async () => {
      const root = project('many-failing', many(lines))
      const dir = join(store, shadowRepoName(root))
      const bin = join(base, 'git-no-import')
      mkdirSync(bin)
      const real = execFileSync('/bin/sh', ['-c', 'command -v git'], { env, encoding: 'utf8' })
      // As when the disk fills up: part of a pack, git's report, and most of the input unread.
      writeFileSync(
        join(bin, 'git'),
        `#!/bin/sh
case " $* " in *" fast-import "*)
: > "${bin}/tried"; : > "${dir}/objects/pack/tmp_pack_abc"; : > "${dir}/fast_import_crash_1"; exit 128;; esac
exec "${real.trim()}" "$@"\n`,
        { mode: 0o755 },
      )
      const points = new Checkpoints(root, store, { ...env, PATH: `${bin}:${env.PATH}` })
      const sha = await points.snapshot('first')
      expect(existsSync(join(bin, 'tried'))).toBe(true)
      expect((await points.trees([sha])).get(sha)).toBe(plainTree(root))
      expect(stored(root)).toMatchObject({ packs: 0, packed: 0 })
      expect(readdirSync(join(dir, 'objects/pack'))).toEqual([])
      expect(existsSync(join(dir, 'fast_import_crash_1'))).toBe(false)
    },
    20_000,
  )

  test.skipIf(process.platform === 'win32')(
    'a pack whose git was killed before it let go of it can be cleaned up',
    async () => {
      const root = project('many-killed', many(lines))
      const packs = join(store, shadowRepoName(root), 'objects/pack')
      const bin = join(base, 'git-killed')
      mkdirSync(bin)
      const real = execFileSync('/bin/sh', ['-c', 'command -v git'], { env, encoding: 'utf8' })
      // At `checkpoint` git finishes the pack, and it lets go of it only when it ends.
      writeFileSync(
        join(bin, 'git'),
        `#!/bin/sh
case " $* " in *" fast-import "*) ;; *) exec "${real.trim()}" "$@";; esac
{ cat; printf 'checkpoint\n\nblob\ndata 1\nx\n'
  for i in $(seq 200); do ls "${packs}"/*.keep >"${bin}/kept" 2>/dev/null && break; sleep 0.05; done
  kill -9 "$(cat "${bin}/pid")"
} | sh -c 'echo $$ >"$0"; exec "$@"' "${bin}/pid" "${real.trim()}" "$@"\n`,
        { mode: 0o755 },
      )
      const points = new Checkpoints(root, store, { ...env, PATH: `${bin}:${env.PATH}` })
      const sha = await points.snapshot('first')
      expect(get(bin, 'kept')).toContain('.keep')
      expect(readdirSync(packs).filter((name) => /\.keep$|^tmp_pack_/.test(name))).toEqual([])
      // What it had finished is still of use.
      expect((await points.trees([sha])).get(sha)).toBe(plainTree(root))
      expect(stored(root)).toMatchObject({ packs: 1, packed: MANY })
    },
  )

  test('the weekly prune lets go of such packs, and of no others', async () => {
    const root = project('many-kept', { 'a.ts': 'old\n' })
    await new Checkpoints(root, store, env).snapshot('first')
    const packs = join(store, shadowRepoName(root), 'objects/pack')
    const mark = (name: string, by: string, daysOld: number) => {
      const at = new Date(Date.now() - daysOld * 24 * 60 * 60 * 1000)
      writeFileSync(join(packs, `pack-${name}.keep`), by)
      utimesSync(join(packs, `pack-${name}.keep`), at, at)
    }
    mark('left', 'fast-import', 2)
    mark('now', 'fast-import', 0)
    mark('other', 'mine', 2)
    const points = new Checkpoints(root, store, env, { referenced: async () => new Set() })
    await points.init()
    const pruned = join(store, `${shadowRepoName(root)}.pruned`)
    for (let i = 0; i < 400 && !existsSync(pruned); i++) await sleep(25)
    expect(existsSync(pruned)).toBe(true)
    const kept = readdirSync(packs).filter((name) => name.endsWith('.keep'))
    expect(kept.sort()).toEqual(['pack-now.keep', 'pack-other.keep'])
  })
})

// Starting a process takes Windows 25 to 50 ms, and a snapshot runs before every message.
describe.skipIf(!gitRuns)('how many git processes it takes', () => {
  test('a snapshot, undoing three turns, and redoing them', async () => {
    const root = project('processes', { 'src/app.ts': 'old\n', 'src/b.ts': 'old\n' })
    const trace = join(base, 'processes-trace')
    mkdirSync(trace)
    const points = new Checkpoints(root, store, { ...env, GIT_TRACE2_EVENT: trace })
    // Git writes a file for each process.
    let seen = 0
    const started = () => {
      const since = readdirSync(trace).length - seen
      seen += since
      return since
    }
    const turns = [
      await turn(points, root, { 'src/app.ts': 'one\n', 'src/new/a.ts': 'one\n' }),
      await turn(points, root, { 'src/b.ts': 'two\n', 'src/new/a.ts': 'two\n' }),
      await turn(points, root, { 'src/app.ts': 'three\n', 'src/new/a.ts': null }),
    ]
    // A file written as a snapshot begins costs one more, to see whether it's in it.
    await aWhile(50)
    started()
    const current = await points.snapshot('nothing changed')
    expect(started()).toBe(6)
    const paths = [...new Set(turns.flatMap((each) => each.paths))]
    const since = turns[2].after
    const changes = await points.changes(turns[0].before, paths, { since, undo: turns })
    expect(changes).toEqual({ all: ['src/app.ts', 'src/b.ts'], edited: [] })
    // One to read the versions, and one to see that git still has what the files get.
    expect(started()).toBe(2)
    // The files come from two versions, by way of the index.
    expect(await points.restore(turns[0].before, paths, { since, undo: turns })).toEqual([])
    expect(started()).toBe(3)
    expect(state(root, paths)).toEqual({
      'src/app.ts': 'old\n',
      'src/b.ts': 'old\n',
      'src/new/a.ts': null,
    })
    await aWhile(50)
    await points.snapshot('before redo')
    started()
    await points.restore(current, paths, { since: turns[0].before, redo: turns })
    expect(started()).toBe(3)
    expect(get(root, 'src/app.ts')).toBe('three\n')

    // Changes of the user's between two of them take one more to find, and one to follow.
    put(root, 'src/app.ts', 'mine\n')
    turns.push(await turn(points, root, { 'src/b.ts': 'four\n' }))
    await aWhile(50)
    await points.snapshot('before restoring')
    started()
    const how = { since: turns[3].after, undo: turns }
    const { edited } = await points.changes(turns[0].before, paths, how)
    expect(edited).toEqual(['src/app.ts'])
    expect(started()).toBe(4)
  })
})

describe.skipIf(!gitRuns || process.platform === 'win32')(
  'a turn that only makes a file executable',
  () => {
    // On a drive with a clock that is ahead, every file looks as new as this one.
    test.each([false, true])(
      'is undone, also when the file looks newer than the snapshot: %p',
      async (newer) => {
        const root = project(`executable-${newer}`, { 'run.sh': 'x\n' })
        const points = new Checkpoints(root, store, env)
        const ran = await turn(points, root, () => chmodSync(join(root, 'run.sh'), 0o755))
        expect(ran.paths).toEqual(['run.sh'])
        await aWhile(50)
        await points.snapshot('before restoring')
        if (newer) chmodSync(join(root, 'run.sh'), 0o755)
        const how = { since: ran.after, undo: [ran] }
        expect(await points.restore(ran.before, ran.paths, how)).toEqual([])
        expect(statSync(join(root, 'run.sh')).mode & 0o111).toBe(0)
      },
    )
  },
)

test.skipIf(!gitRuns)(
  'with a file lost from the saved versions, Undo touches nothing',
  async () => {
    const root = project('lost-object', { 'a.ts': 'old\n', 'b.ts': 'old b\n' })
    const points = new Checkpoints(root, store, env)
    const ran = await turn(points, root, {
      'a.ts': 'agent\n',
      'b.ts': 'agent\n',
      'c.ts': 'agent\n',
    })
    const shadow = join(store, shadowRepoName(root))
    const lost = git(root, `--git-dir=${shadow}`, 'rev-parse', `${ran.before}:b.ts`)
    const object = join(shadow, 'objects', lost.slice(0, 2), lost.slice(2))
    // Git writes them read-only, which on Windows keeps them from being deleted.
    chmodSync(object, 0o644)
    rmSync(object)
    await points.snapshot('before restoring')
    const how = { since: ran.after, undo: [ran] }
    await expect(points.changes(ran.before, ran.paths, how)).rejects.toThrow(/is damaged$/)
    await expect(points.restore(ran.before, ran.paths, how)).rejects.toThrow(/is damaged$/)
    expect(state(root, ran.paths)).toEqual({
      'a.ts': 'agent\n',
      'b.ts': 'agent\n',
      'c.ts': 'agent\n',
    })
  },
)

describe.skipIf(!gitRuns)('undoing many turns in a folder of very many files', () => {
  test('reads the versions a few at a time', async () => {
    const root = project('big-folder', { 'icons/app.svg': 'old\n' })
    const long =
      'an-icon-with-a-name-as-long-as-those-of-the-icon-sets-that-come-with-one-file-each'
    for (let i = 0; i < 3000; i++) put(root, `icons/${long}-${i}.svg`, '')
    const points = new Checkpoints(root, store, env)
    const ran = await turn(points, root, { 'icons/app.svg': 'agent\n', 'icons/new.svg': 'agent\n' })
    // As many versions as after a long chat, all with the files as they were before the turn.
    const shadow = `--git-dir=${join(store, shadowRepoName(root))}`
    const commits = Array.from({ length: 60 }, (_, i) => {
      const start = `commit refs/gui/many\ncommitter gui <gui@localhost> ${1e9 + i} +0000\ndata 0\n`
      return i === 0 ? `${start}from ${ran.before}\n` : start
    })
    execFileSync('git', [shadow, 'fast-import', '--quiet'], {
      cwd: root,
      env,
      input: commits.join('\n'),
    })
    const versions = git(root, shadow, 'rev-list', '--max-count=60', 'refs/gui/many').split('\n')
    const undone = versions.map((before) => ({ ...ran, before }))
    expect((await undo(points, undone)).alone).toEqual([])
    expect(state(root, ran.paths)).toEqual({ 'icons/app.svg': 'old\n', 'icons/new.svg': null })
  })
})

describe.skipIf(!gitRuns)('files Gui can’t read', () => {
  // Another user's file, or on Windows a database its program holds open. Git stops at the
  // first one, which used to cost the whole project its undo point, on every turn. They are
  // left out like a file over the size limit: never recorded, and never touched by Undo or Redo.

  test.skipIf(!CAN_LOCK)(
    'a new one is left out, and the rest of the project is recorded and undone',
    async () => {
      const root = project('unread-new', { 'src/app.ts': 'old\n', 'db/dev.sqlite': 'mine\n' })
      const unlock = await lock(join(root, 'db/dev.sqlite'))
      const points = new Checkpoints(root, store, env)
      try {
        const ran = await turn(points, root, { 'src/app.ts': 'agent\n', 'src/new.ts': 'agent\n' })
        expect(recorded(root, ran.after)).toEqual(['src/app.ts', 'src/new.ts'])
        const undone = await undo(points, [ran])
        // Not the turn's, so there's nothing to say about it.
        expect(undone.alone).toEqual([])
        expect(state(root, ['src/app.ts', 'src/new.ts'])).toEqual({
          'src/app.ts': 'old\n',
          'src/new.ts': null,
        })
        expect(await undone.redo()).toEqual([])
        expect(get(root, 'src/app.ts')).toBe('agent\n')
      } finally {
        await unlock()
      }
      expect(get(root, 'db/dev.sqlite')).toBe('mine\n')
      // Readable again, it's recorded like any other file.
      expect(recorded(root, await points.snapshot('later'))).toContain('db/dev.sqlite')
    },
  )

  test.skipIf(!CAN_LOCK)(
    'one that can’t be read when the turn ends: Undo says it left it',
    async () => {
      const start = { 'a.ts': 'old\n', 'dev.db': 'old\n', 'same.db': 'old\n', video: 'old\n' }
      const root = project('unread-at-end', start)
      const points = new Checkpoints(root, store, env)
      const unlock: (() => Promise<void>)[] = []
      const before = await points.snapshot('before turn')
      for (const file of ['a.ts', 'dev.db', 'video']) put(root, file, 'agent\n')
      truncateSync(join(root, 'video'), MAX_CHECKPOINT_FILE_BYTES + 1)
      let after = ''
      try {
        for (const file of ['dev.db', 'same.db']) unlock.push(await lock(join(root, file)))
        after = await points.snapshot('after turn')
      } finally {
        for (const each of unlock) await each()
      }
      const paths = (await points.diff(before, after)).map((change) => change.path)
      expect(paths).toEqual(['a.ts'])
      // Also when it's the only thing the turn did. `same.db` is as it was, so there's nothing to say.
      for (const asked of [[], paths]) {
        const undone = await undo(points, [{ before, after, paths: asked }])
        expect(undone.alone).toEqual(['dev.db', 'video'])
        expect(undone.why).toEqual(['unrecorded'])
      }
      expect(state(root, ['a.ts', 'dev.db', 'same.db'])).toEqual({
        'a.ts': 'old\n',
        'dev.db': 'agent\n',
        'same.db': 'old\n',
      })
    },
  )

  test.skipIf(!CAN_LOCK)('several at once, beside files that may hold secrets', async () => {
    const files = {
      'src/app.ts': 'old\n',
      'a.db': '1',
      'b [x].db': '2',
      '.env': 'K=1',
      'c/d.db': '3',
    }
    const root = project('unread-several', files)
    const points = new Checkpoints(root, store, env)
    const unlocks = []
    for (const file of ['a.db', 'b [x].db', 'c/d.db']) unlocks.push(await lock(join(root, file)))
    try {
      expect(recorded(root, await points.snapshot('now'))).toEqual(['src/app.ts'])
    } finally {
      for (const unlock of unlocks) await unlock()
    }
  })

  test.skipIf(!CAN_LOCK).each([
    ['as the turn left it', 'agent\n'],
    ['with newer contents', 'mine\n'],
  ])('one recorded earlier stays as it is (%s), and the chat says so', async (_, now) => {
    const files = { 'src/app.ts': 'old\n', 'dev.sqlite': 'old\n' }
    const root = project(`unread-since-${now.trim()}`, files)
    const points = new Checkpoints(root, store, env)
    const ran = await turn(points, root, { 'src/app.ts': 'agent\n', 'dev.sqlite': 'agent\n' })
    expect(ran.paths).toEqual(['dev.sqlite', 'src/app.ts'])
    if (now !== get(root, 'dev.sqlite')) put(root, 'dev.sqlite', now)
    const unlock = await lock(join(root, 'dev.sqlite'))
    let undone: Awaited<ReturnType<typeof undo>>
    try {
      undone = await undo(points, [ran])
      expect(undone.warned).toEqual([])
      expect(undone.alone).toEqual(['dev.sqlite'])
      expect(undone.why).toEqual(['unrecorded'])
      expect(get(root, 'src/app.ts')).toBe('old\n')
    } finally {
      await unlock()
    }
    expect(get(root, 'dev.sqlite')).toBe(now)
    // Undo didn't change it, so Redo doesn't either.
    expect(await undone.redo()).toEqual([])
    expect(state(root, ['src/app.ts', 'dev.sqlite'])).toEqual({
      'src/app.ts': 'agent\n',
      'dev.sqlite': now,
    })
  })

  // Recorded for the first time after the turn, so it looks like a file the turn made.
  test.skipIf(!CAN_LOCK)(
    'one that can be read again after the turn is not deleted by Undo',
    async () => {
      const root = project('unread-before', { 'src/app.ts': 'old\n', 'db/dev.sqlite': 'mine\n' })
      const points = new Checkpoints(root, store, env)
      const unlock = await lock(join(root, 'db/dev.sqlite'))
      const before = await points.snapshot('before turn').finally(unlock)
      put(root, 'src/app.ts', 'agent\n')
      put(root, 'db/new.ts', 'agent\n')
      const after = await points.snapshot('after turn')
      const ran = { before, after, paths: ['db/dev.sqlite', 'db/new.ts', 'src/app.ts'] }
      expect((await points.diff(before, after)).map((change) => change.path)).toEqual(ran.paths)

      const undone = await undo(points, [ran])
      expect(undone.alone).toEqual(['db/dev.sqlite'])
      expect(state(root, ran.paths)).toEqual({
        'db/dev.sqlite': 'mine\n',
        'db/new.ts': null,
        'src/app.ts': 'old\n',
      })
      expect(await undone.redo()).toEqual([])
      expect(state(root, ran.paths)).toEqual({
        'db/dev.sqlite': 'mine\n',
        'db/new.ts': 'agent\n',
        'src/app.ts': 'agent\n',
      })
    },
  )

  // The same for a large file that the turn, or its own program, made small enough to record.
  test('nor is a file that was too large before the turn', async () => {
    const root = project('large-before', { 'src/app.ts': 'old\n', 'big.db': '' })
    truncateSync(join(root, 'big.db'), MAX_CHECKPOINT_FILE_BYTES + 1)
    const points = new Checkpoints(root, store, env)
    const ran = await turn(points, root, { 'src/app.ts': 'agent\n', 'big.db': 'compacted\n' })
    const undone = await undo(points, [ran])
    expect(undone.alone).toEqual(['big.db'])
    expect(state(root, ['src/app.ts', 'big.db'])).toEqual({
      'src/app.ts': 'old\n',
      'big.db': 'compacted\n',
    })
  })

  test('nor is a large file recorded where a folder with its own repository was', async () => {
    const root = project('large-for-repository', { 'src/app.ts': 'old\n', 'lib/x.ts': 'old\n' })
    ownRepo(join(root, 'lib'))
    const points = new Checkpoints(root, store, env)
    const ran = await turn(points, root, () => {
      put(root, 'src/app.ts', 'agent\n')
      rmSync(join(root, 'lib'), { recursive: true })
      put(root, 'lib', '')
      truncateSync(join(root, 'lib'), MAX_CHECKPOINT_FILE_BYTES + 1)
    })
    expect(ran.paths).toEqual(['src/app.ts'])
    await undo(points, [ran])
    expect(lstatSync(join(root, 'lib')).size).toBe(MAX_CHECKPOINT_FILE_BYTES + 1)
  })

  test('and one the turn changed that outgrew the limit since is not overwritten', async () => {
    const root = project('large-since', { 'src/app.ts': 'old\n', 'big.db': 'old\n' })
    const points = new Checkpoints(root, store, env)
    const ran = await turn(points, root, { 'src/app.ts': 'agent\n', 'big.db': 'agent\n' })
    truncateSync(join(root, 'big.db'), MAX_CHECKPOINT_FILE_BYTES + 1)
    const undone = await undo(points, [ran])
    expect(undone.alone).toEqual(['big.db'])
    expect(get(root, 'src/app.ts')).toBe('old\n')
    expect(lstatSync(join(root, 'big.db')).size).toBe(MAX_CHECKPOINT_FILE_BYTES + 1)
  })

  // By the time git gets to a file, it may be locked, let go, or gone.
  test.skipIf(process.platform === 'win32')(
    'a file that goes, or is let go, while git runs doesn’t cost the undo point',
    async () => {
      const root = project('unread-race', { 'src/app.ts': 'old\n', 'gone.tmp': 'x\n' })
      const points = new Checkpoints(root, store, failingGit('race', 'rm -f gone.tmp', 1))
      expect(recorded(root, await points.snapshot('now'))).toEqual(['src/app.ts'])
    },
  )

  test.skipIf(!CAN_LOCK)('git’s own failures are still reported', async () => {
    const root = project('unread-broken', { 'src/app.ts': 'old\n', 'dev.sqlite': 'mine\n' })
    const points = new Checkpoints(root, store, env)
    await points.snapshot('first')
    // Not a file a killed git left, which Gui removes: one that can't be.
    const indexLock = join(store, shadowRepoName(root), 'index.lock')
    mkdirSync(indexLock)
    put(root, 'src/app.ts', 'new\n')
    await expect(points.snapshot('second')).rejects.toThrow(/index\.lock/)
    const unlock = await lock(join(root, 'dev.sqlite'))
    try {
      await expect(points.snapshot('third')).rejects.toThrow(/index\.lock/)
    } finally {
      await unlock()
    }
    rmdirSync(indexLock)
    expect(recorded(root, await points.snapshot('fourth'))).toEqual(['dev.sqlite', 'src/app.ts'])
  })

  test('a git killed as it made the store costs the project no undo point', async () => {
    const lockedStore = (name: string, locks: string[]) => {
      const root = project(name, { 'src/app.ts': 'old\n' })
      const gitDir = join(store, shadowRepoName(root))
      mkdirSync(gitDir, { recursive: true })
      for (const lock of locks) writeFileSync(join(gitDir, lock), '')
      return { root, gitDir }
    }
    for (const locks of [['config.lock'], ['HEAD.lock'], ['HEAD.lock', 'config.lock']]) {
      const { root } = lockedStore(`killed-init-${locks.length}-${locks[0]}`, locks)
      const points = new Checkpoints(root, store, env)
      expect(recorded(root, await points.snapshot('now'))).toEqual(['src/app.ts'])
    }
    // Later, as it was being set up: made, but without all of its settings.
    const { root, gitDir } = lockedStore('killed-config', [])
    await new Checkpoints(root, store, env).snapshot('now')
    writeFileSync(join(gitDir, 'config'), '[core]\n\tbare = true\n')
    writeFileSync(join(gitDir, 'config.lock'), '')
    put(root, 'src/app.ts', 'new\n')
    const again = new Checkpoints(root, store, env)
    expect(recorded(root, await again.snapshot('later'))).toEqual(['src/app.ts'])
  })

  test.skipIf(process.platform === 'win32')('a full disk is reported as one', async () => {
    const root = project('unread-full', { 'src/app.ts': 'old\n' })
    const full = 'echo "fatal: write error: No space left on device" >&2'
    const points = new Checkpoints(root, store, failingGit('full', full, 99))
    await expect(points.snapshot('now')).rejects.toThrow(/No space left on device/)
  })

  // Permissions, which Windows doesn't have in this form (and which don't stop root).
  describe.skipIf(!CAN_CHMOD)('by its permissions', () => {
    for (const mode of [0o000, 0o111, 0o444]) {
      test(`a folder (${mode.toString(8).padStart(3, '0')}), new or recorded`, async () => {
        const files = { 'src/app.ts': 'old\n', 'pg/16/base': 'mine\n', 'pg/sub/x': 'mine\n' }
        const root = project(`unread-folder-${mode}`, { ...files, 'was/in.ts': 'mine\n' })
        const points = new Checkpoints(root, store, env)
        renameSync(join(root, 'pg'), join(base, `pg-${mode}`))
        await points.snapshot('without it')
        renameSync(join(base, `pg-${mode}`), join(root, 'pg'))
        const folders = ['pg', 'was'].map((dir) => join(root, dir))
        for (const dir of folders) chmodSync(dir, mode)
        let before = ''
        try {
          before = await points.snapshot('before turn')
          expect(recorded(root, before)).toEqual(['src/app.ts', 'was/in.ts'])
        } finally {
          for (const dir of folders) chmodSync(dir, 0o755)
        }
        // Open again by the end of the turn: still not the turn's, and Undo keeps all of it.
        put(root, 'src/app.ts', 'agent\n')
        const after = await points.snapshot('after turn')
        const paths = (await points.diff(before, after)).map((change) => change.path)
        expect(paths).toEqual(['pg/16/base', 'pg/sub/x', 'src/app.ts'])
        const undone = await undo(points, [{ before, after, paths }])
        expect(undone.alone).toEqual(['pg'])
        expect(state(root, Object.keys(files))).toEqual(files)
      })
    }

    // Without its rules, git would record what the project ignores.
    for (const file of ['.gitignore', 'pkg/.gitignore', 'pkg/own/.gitignore']) {
      test(`${file}: no version at all, rather than one with ignored files`, async () => {
        const start = { '.gitignore': 'data/\n', 'data/a': 'mine\n', 'src/app.ts': 'old\n' }
        // The last is ignored itself: git only warns about it.
        const pkg = { 'pkg/.gitignore': 'tmp\nown/.gitignore\n', 'pkg/tmp': 'mine\n' }
        const own = { 'pkg/own/.gitignore': 'x\n', 'pkg/own/x': 'mine\n' }
        const root = project(`unread-rules-${file.length}`, { ...start, ...pkg, ...own })
        const points = new Checkpoints(root, store, env)
        const kept = recorded(root, await points.snapshot('first'))
        expect(kept).toEqual(['.gitignore', 'pkg/.gitignore', 'src/app.ts'])
        put(root, 'src/app.ts', 'new\n')
        chmodSync(join(root, file), 0)
        try {
          await expect(points.snapshot('second')).rejects.toThrow(/^git add failed: /)
        } finally {
          chmodSync(join(root, file), 0o644)
        }
        expect(recorded(root, await points.snapshot('third'))).toEqual(kept)
      })
    }

    test('a pipe where a recorded file was', async () => {
      const root = project('unread-pipe', { 'src/app.ts': 'old\n', queue: 'x\n' })
      const points = new Checkpoints(root, store, env)
      const ran = await turn(points, root, () => {
        put(root, 'src/app.ts', 'agent\n')
        rmSync(join(root, 'queue'))
        execFileSync('mkfifo', [join(root, 'queue')])
      })
      expect(ran.paths).toEqual(['src/app.ts'])
      await undo(points, [ran])
      expect(get(root, 'src/app.ts')).toBe('old\n')
      expect(lstatSync(join(root, 'queue')).isFIFO()).toBe(true)
    })

    test('a repository of its own: its link stays', async () => {
      const root = project('unread-repository', { 'src/app.ts': 'old\n', 'lib/x.ts': 'mine\n' })
      ownRepo(join(root, 'lib'))
      const points = new Checkpoints(root, store, env)
      const first = await points.snapshot('first')
      chmodSync(join(root, 'lib'), 0)
      try {
        put(root, 'src/app.ts', 'new\n')
        const second = await points.snapshot('second')
        expect(recorded(root, second)).toEqual(['lib', 'src/app.ts'])
        expect((await points.diff(first, second)).map((each) => each.path)).toEqual(['src/app.ts'])
      } finally {
        chmodSync(join(root, 'lib'), 0o755)
      }
    })
  })
})

describe.skipIf(!gitRuns)('a file and a folder in each other’s place', () => {
  // A turn turns conf into conf/index.ts (or back). Undoing it takes the whole folder away, so
  // it's only done when all that's in the folder is the turn's own work, as the turn left it.

  test('Undo puts the file back when nothing was added, and Redo the folder', async () => {
    const root = project('swap-clean', { conf: 'old\n', 'src/app.ts': 'old\n' })
    const points = new Checkpoints(root, store, env)
    const files = ['conf', 'conf/index.ts', 'conf/more/a.ts', 'src/app.ts']
    const ran = await turn(points, root, () => {
      rmSync(join(root, 'conf'))
      for (const file of files.slice(1)) put(root, file, 'agent\n')
    })
    mkdirSync(join(root, 'conf/empty'))
    // Finder and Explorer leave these when the user has a look.
    for (const file of ['.DS_Store', 'more/Thumbs.db', 'more/desktop.ini']) {
      put(root, `conf/${file}`, 'x')
    }
    const undone = await undo(points, [ran])
    expect(undone.alone).toEqual([])
    expect(state(root, ['conf', 'src/app.ts'])).toEqual({ conf: 'old\n', 'src/app.ts': 'old\n' })
    expect(await undone.redo()).toEqual([])
    for (const file of files.slice(1)) expect(get(root, file)).toBe('agent\n')
  })

  // One turn that makes a folder of each of these files, and what the user then does in it.
  const changes: Record<string, (root: string, folder: string) => void> = {
    'a file': (root, folder) => put(root, `${folder}/mine.ts`, 'mine\n'),
    'a file further in': (root, folder) => put(root, `${folder}/a/b.ts`, 'mine\n'),
    'a file with secrets, which no version holds': (root, folder) =>
      put(root, `${folder}/.env`, 'KEY=1\n'),
    'a file the project ignores': (root, folder) => put(root, `${folder}/x.tmp`, 'mine\n'),
    'an edit': (root, folder) => put(root, `${folder}/index.ts`, 'mine\n'),
    'a folder link': (root, folder) => linkDirSync(join(root, 'src'), join(root, folder, 'link')),
  }
  test('Undo leaves each folder alone that has something of the user’s in it', async () => {
    const all = Object.keys(changes)
    const start = Object.fromEntries(
      [...all, 'nothing', 'src/app.ts'].map((file) => [file, 'old\n']),
    )
    const root = project('swap-added', { ...start, '.gitignore': '*.tmp\n' })
    const points = new Checkpoints(root, store, env)
    const ran = await turn(points, root, () => {
      for (const folder of [...all, 'nothing']) {
        rmSync(join(root, folder))
        put(root, `${folder}/index.ts`, 'agent\n')
        put(root, `${folder}/other.ts`, 'agent\n')
      }
      put(root, 'src/app.ts', 'agent\n')
    })
    for (const folder of all) changes[folder](root, folder)
    const prints = () =>
      Object.fromEntries(all.map((folder) => [folder, fingerprint(join(root, folder))]))
    const left = prints()
    const undone = await undo(points, [ran])
    expect(undone.alone).toEqual([...all].sort())
    expect(undone.why).toEqual(['added'])
    expect(undone.warned).toEqual([])
    expect(prints()).toEqual(left)
    expect(state(root, ['nothing', 'src/app.ts'])).toEqual({
      nothing: 'old\n',
      'src/app.ts': 'old\n',
    })
    await undone.redo()
    expect(prints()).toEqual(left)
    expect(state(root, ['nothing/index.ts', 'src/app.ts'])).toEqual({
      'nothing/index.ts': 'agent\n',
      'src/app.ts': 'agent\n',
    })
  })

  test('Redo leaves a folder alone that the user added a file to', async () => {
    const root = project('swap-redo', { 'conf/index.ts': 'old\n', 'src/app.ts': 'old\n' })
    const points = new Checkpoints(root, store, env)
    const ran = await turn(points, root, () => {
      rmSync(join(root, 'conf'), { recursive: true })
      put(root, 'conf', 'agent\n')
      put(root, 'src/app.ts', 'agent\n')
    })
    const undone = await undo(points, [ran])
    expect(undone.alone).toEqual([])
    expect(get(root, 'conf/index.ts')).toBe('old\n')
    put(root, 'conf/mine.ts', 'mine\n')
    expect(await undone.redo()).toEqual(['conf'])
    expect(state(root, ['conf/index.ts', 'conf/mine.ts', 'src/app.ts'])).toEqual({
      'conf/index.ts': 'old\n',
      'conf/mine.ts': 'mine\n',
      'src/app.ts': 'agent\n',
    })
  })

  test('a file of the user’s where a folder of the turn’s was deleted stays', async () => {
    const root = project('swap-file', { 'conf/index.ts': 'old\n', 'src/app.ts': 'old\n' })
    const points = new Checkpoints(root, store, env)
    const ran = await turn(points, root, () => {
      rmSync(join(root, 'conf'), { recursive: true })
      put(root, 'src/app.ts', 'agent\n')
    })
    put(root, 'conf', 'mine\n')
    const undone = await undo(points, [ran])
    expect(undone.alone).toEqual(['conf'])
    expect(state(root, ['conf', 'src/app.ts'])).toEqual({ conf: 'mine\n', 'src/app.ts': 'old\n' })
  })

  test('a file of the turn’s that the user made a folder of doesn’t stop Undo', async () => {
    const root = project('swap-user', { 'src/app.ts': 'old\n' })
    const points = new Checkpoints(root, store, env)
    const ran = await turn(points, root, { conf: 'agent\n', 'src/app.ts': 'agent\n' })
    rmSync(join(root, 'conf'))
    put(root, 'conf/mine.ts', 'mine\n')
    expect((await undo(points, [ran])).alone).toEqual([])
    expect(state(root, ['conf/mine.ts', 'src/app.ts'])).toEqual({
      'conf/mine.ts': 'mine\n',
      'src/app.ts': 'old\n',
    })
  })

  // Each goes back to how it was before the first turn that changed it, and there isn't room
  // for both: the user's own is the later one.
  test('of a file and a folder the user put there between two turns, Undo restores the folder', async () => {
    const root = project('swap-between', { conf: 'old\n', 'src/app.ts': 'old\n' })
    const points = new Checkpoints(root, store, env)
    const one = await turn(points, root, { conf: null, 'src/app.ts': 'agent\n' })
    put(root, 'conf/mine.ts', 'mine\n')
    const two = await turn(points, root, () => rmSync(join(root, 'conf'), { recursive: true }))
    const undone = await undo(points, [one, two])
    expect(undone.alone).toEqual(['conf'])
    expect(undone.why).toEqual(['added'])
    expect(state(root, ['conf/mine.ts', 'src/app.ts'])).toEqual({
      'conf/mine.ts': 'mine\n',
      'src/app.ts': 'old\n',
    })
    expect(await undone.redo()).toEqual([])
    expect(existsSync(join(root, 'conf'))).toBe(false)
    expect(get(root, 'src/app.ts')).toBe('agent\n')
  })
})

describe.skipIf(!gitRuns)('a turn that makes git stop ignoring files', () => {
  // Right after such a turn, every file in the folder is recorded for the first time, as if the
  // turn had made it. Undo used to delete them all.
  const mine = { 'data/mine.txt': 'mine\n', 'data/sub/deep.bin': 'mine\n' }

  interface Row {
    name: string
    why: string
    start: Record<string, string>
    turn: Record<string, Text> | ((root: string) => void)
    /** What Undo says it left alone */
    alone: string[]
    /** Files of the turn's own, which go */
    gone?: string[]
    /** Files in the way of nothing, which Undo leaves with the turn's edits in them */
    kept?: Record<string, string>
  }
  const rows: Row[] = [
    {
      name: 'line',
      why: 'its line is taken out of .gitignore',
      start: { '.gitignore': 'data/\n*.log\n', ...mine },
      turn: { '.gitignore': '*.log\n' },
      alone: ['data'],
    },
    {
      name: 'gone',
      why: '.gitignore is deleted',
      start: { '.gitignore': '/data\n', ...mine },
      turn: { '.gitignore': null },
      alone: ['data'],
    },
    {
      name: 'renamed',
      why: '.gitignore is renamed',
      start: { '.gitignore': 'data\n', ...mine },
      turn: (root) => renameSync(join(root, '.gitignore'), join(root, 'gitignore.txt')),
      alone: ['data'],
      gone: ['gitignore.txt'],
    },
    {
      name: 'folder',
      why: '.gitignore becomes a folder',
      start: { '.gitignore': 'data/\n', ...mine },
      turn: (root) => {
        rmSync(join(root, '.gitignore'))
        put(root, '.gitignore/readme', 'agent\n')
      },
      alone: ['data'],
      gone: ['.gitignore/readme'],
    },
    {
      name: 'nested',
      why: 'the rule is in a folder further down',
      start: { 'pkg/a/.gitignore': 'cache\n', 'pkg/a/cache/x': 'mine\n', 'pkg/b/y.ts': 'old\n' },
      turn: { 'pkg/a/.gitignore': '', 'pkg/b/new.ts': 'agent\n' },
      alone: ['pkg/a/cache'],
      gone: ['pkg/b/new.ts'],
    },
    {
      name: 'negated',
      why: 'a rule brings back some of what another leaves out',
      start: { '.gitignore': '*.txt\n!keep.txt\n', 'a.txt': 'mine\n', 'keep.txt': 'old\n' },
      turn: { '.gitignore': '*.txt\n!keep.txt\n!a.txt\n!notes/new.txt\n', 'keep.txt': 'agent\n' },
      alone: ['a.txt'],
    },
    {
      name: 'file',
      why: 'only one file of a folder was ignored',
      start: { '.gitignore': 'src/local.ts\n', 'src/local.ts': 'mine\n', 'src/app.ts': 'old\n' },
      turn: { '.gitignore': '', 'src/new.ts': 'agent\n' },
      alone: ['src/local.ts'],
      gone: ['src/new.ts'],
    },
    {
      name: 'builtin',
      why: 'Gui itself leaves the folder out, and .gitignore brings it back',
      start: { 'dist/site.html': 'mine\n', 'src/app.ts': 'old\n' },
      turn: { '.gitignore': '!dist/\n' },
      alone: ['dist'],
      gone: ['.gitignore'],
    },
    {
      name: 'edited',
      why: 'and then edits and adds files in it',
      start: { '.gitignore': 'data/\n', ...mine },
      turn: { '.gitignore': '', 'data/mine.txt': 'agent\n', 'data/new.txt': 'agent\n' },
      alone: ['data'],
      kept: { 'data/mine.txt': 'agent\n', 'data/new.txt': 'agent\n' },
    },
    {
      name: 'names',
      why: 'names with a colon, brackets, spaces and accents',
      start: { '.gitignore': 'od[d] é/\n:x\n', 'odd é/[a] b.txt': 'mine\n', ':x': 'mine\n' },
      turn: { '.gitignore': '' },
      alone: [':x', 'odd é'],
    },
  ]
  // Windows takes no colon in a file name.
  const possible = rows.filter((row) => process.platform !== 'win32' || row.name !== 'names')

  test.each(possible)('Undo keeps the files: $why', async (row) => {
    const start: Record<string, string> = { ...row.start, 'app.ts': 'old\n' }
    const root = project(`unignore-${row.name}`, start)
    const points = new Checkpoints(root, store, env)
    const ran = await turn(points, root, () => {
      put(root, 'app.ts', 'agent\n')
      if (typeof row.turn === 'function') row.turn(root)
      else for (const [file, text] of Object.entries(row.turn)) put(root, file, text)
    })
    const all = [...new Set([...Object.keys(start), ...ran.paths])]
    const before = state(root, all)

    const undone = await undo(points, [ran])
    expect(undone.alone).toEqual(row.alone)
    expect(undone.why).toEqual(['unrecorded'])
    expect(undone.warned).toEqual([])
    expect(state(root, Object.keys(start))).toEqual({ ...start, ...only(row.kept, start) })
    expect(state(root, Object.keys(row.kept ?? {}))).toEqual(row.kept ?? {})
    for (const file of row.gone ?? []) expect(get(root, file)).toBeNull()
    // Ignored again, so no longer recorded.
    const now = await points.snapshot('after undo')
    const ignored = all.filter((file) =>
      row.alone.some((name) => `${file}/`.startsWith(`${name}/`)),
    )
    expect(ignored.length).toBeGreaterThan(0)
    expect(recorded(root, now).filter((file) => ignored.includes(file))).toEqual([])

    expect(await undone.redo()).toEqual([])
    expect(state(root, all)).toEqual(before)
    // And once more, now that it's been undone and redone.
    expect((await undo(points, [ran])).alone).toEqual(row.alone)
    expect(state(root, Object.keys(start))).toEqual({ ...start, ...only(row.kept, start) })
  })

  test('what the user writes there after the undo, Redo leaves', async () => {
    const root = project('unignore-after', { '.gitignore': 'data/\n', ...mine })
    const points = new Checkpoints(root, store, env)
    const ran = await turn(points, root, { '.gitignore': '' })
    const undone = await undo(points, [ran])
    put(root, 'data/mine.txt', 'newer\n')
    expect(await undone.redo()).toEqual([])
    expect(state(root, ['.gitignore', ...Object.keys(mine)])).toEqual({
      ...mine,
      '.gitignore': '',
      'data/mine.txt': 'newer\n',
    })
  })

  describe('and a later turn works on them', () => {
    const files = ['.gitignore', 'data/gone.txt', 'data/mine.txt', 'data/new.txt', 'data/same.txt']
    const start = {
      '.gitignore': 'data/\n',
      'data/gone.txt': 'mine\n',
      'data/mine.txt': 'mine\n',
      'data/same.txt': 'mine\n',
    }
    const run = async (name: string) => {
      const root = project(name, start)
      const points = new Checkpoints(root, store, env)
      const first = await turn(points, root, { '.gitignore': '' })
      const second = await turn(points, root, {
        'data/gone.txt': null,
        'data/mine.txt': 'agent\n',
        'data/new.txt': 'agent\n',
      })
      return { root, points, first, second }
    }
    const undoneBoth = { ...start, 'data/new.txt': null }
    const redone = {
      '.gitignore': '',
      'data/gone.txt': null,
      'data/mine.txt': 'agent\n',
      'data/new.txt': 'agent\n',
      'data/same.txt': 'mine\n',
    }

    test('undoing both puts back what the later turn changed, and keeps the rest', async () => {
      const { root, points, first, second } = await run('unignore-both')
      const undone = await undo(points, [first, second])
      expect(undone.alone).toEqual(['data'])
      expect(state(root, files)).toEqual(undoneBoth)
      expect(await undone.redo()).toEqual([])
      expect(state(root, files)).toEqual(redone)
    })

    test('Redo names a file that Undo put back and the user then changed', async () => {
      const { root, points, first, second } = await run('unignore-both-edited')
      const undone = await undo(points, [first, second])
      put(root, 'data/mine.txt', 'newer\n')
      expect(await undone.redo()).toEqual(['data/mine.txt'])
      expect(state(root, files)).toEqual({ ...redone, 'data/mine.txt': 'newer\n' })
    })

    test('Redo doesn’t ask about a file as Undo put it back', async () => {
      const root = project('unignore-both-own', { ...start, '.gitignore': '.gitignore\ndata/\n' })
      const points = new Checkpoints(root, store, env)
      const first = await turn(points, root, { '.gitignore': null })
      const second = await turn(points, root, { 'data/mine.txt': 'agent\n' })
      // No version has the ignore file, so it stays deleted, and git still sees the folder.
      const undone = await undo(points, [first, second])
      expect(state(root, files)).toEqual({ ...start, '.gitignore': null, 'data/new.txt': null })
      const current = await points.snapshot('before redo')
      const how = { since: first.before, redo: [first, second] }
      const changes = await points.changes(second.after, ['data/mine.txt'], how)
      expect(changes).toEqual({ all: ['data/mine.txt'], edited: [] })
      expect(recorded(root, current)).toContain('data/mine.txt')
      expect(await undone.redo()).toEqual([])
      expect(get(root, 'data/mine.txt')).toBe('agent\n')
    })

    test('the same, one at a time', async () => {
      const { root, points, first, second } = await run('unignore-each')
      const later = await undo(points, [second])
      expect(later.alone).toEqual([])
      expect(state(root, files)).toEqual({ ...undoneBoth, '.gitignore': '' })
      const earlier = await undo(points, [first])
      expect(earlier.alone).toEqual(['data'])
      expect(state(root, files)).toEqual(undoneBoth)
      expect(await earlier.redo()).toEqual([])
      expect(await later.redo()).toEqual([])
      expect(state(root, files)).toEqual(redone)
    })
  })

  // An ignore file that leaves itself out too (Python's .venv has one) isn't recorded.
  test('also when the ignore file ignored itself', async () => {
    const venv = {
      '.venv/bin/run': 'mine\n',
      '.venv/lib/a.py': 'mine\n',
      '.venv/lib/b.py': 'mine\n',
    }
    const root = project('unignore-self', { 'app.ts': 'old\n', '.venv/.gitignore': '*\n', ...venv })
    const points = new Checkpoints(root, store, env)
    const ran = await turn(points, root, {
      'app.ts': 'agent\n',
      'src/new.ts': 'agent\n',
      '.venv/.gitignore': null,
      '.venv/lib/b.py': 'agent\n',
    })
    expect(ran.paths).toContain('.venv/lib/b.py')
    const undone = await undo(points, [ran])
    expect(undone.alone).toEqual(['.venv/bin', '.venv/lib'])
    expect(state(root, ['app.ts', 'src/new.ts', ...Object.keys(venv)])).toEqual({
      'app.ts': 'old\n',
      'src/new.ts': null,
      ...venv,
      '.venv/lib/b.py': 'agent\n',
    })
    expect(await undone.redo()).toEqual([])
    expect(get(root, 'app.ts')).toBe('agent\n')
  })

  // The version before the turn says what was ignored then, and these weren't there.
  test('Undo takes back what the turn itself made there, and Redo is exact', async () => {
    const start = {
      '.gitignore': '.env*\nlib/\npublic\n.vscode/*\n',
      '.vscode/mine.json': 'mine\n',
      'src/app.ts': 'old\n',
    }
    const root = project('unignore-own', start)
    const kit = project('unignore-own-kit', { 'button.tsx': 'x\n' })
    await aWhile()
    const points = new Checkpoints(root, store, env)
    const ran = await turn(points, root, () => {
      put(root, '.gitignore', '.env*\n!.env.example\nlib/\n!src/lib/\n')
      put(root, '.env.example', 'KEY=\n')
      put(root, '.vscode/settings.json', '{}\n')
      for (const file of ['src/lib/a.ts', 'public/logo.svg', 'src/app.ts']) {
        put(root, file, 'agent\n')
      }
      // Older than the version before the turn, but not from this project.
      renameSync(kit, join(root, 'src/kit'))
    })
    const made = ran.paths.filter((path) => !(path in start))
    expect(made).toEqual([
      ...['.env.example', '.vscode/settings.json', 'public/logo.svg', 'src/kit/button.tsx'],
      'src/lib/a.ts',
    ])
    const after = state(root, ran.paths)
    const undone = await undo(points, [ran])
    expect(undone.alone).toEqual(['.vscode/mine.json'])
    expect(state(root, Object.keys(start))).toEqual(start)
    for (const file of made) expect(get(root, file)).toBeNull()
    expect(await undone.redo()).toEqual([])
    expect(state(root, ran.paths)).toEqual(after)
  })

  /** What the message of version `sha` says. */
  const message = (root: string, sha: string) =>
    git(root, `--git-dir=${join(store, shadowRepoName(root))}`, 'log', '-1', '--format=%B', sha)

  test('a version has the names of ignored files, not of secret ones', async () => {
    const files = { '.gitignore': 'data/\n*.tmp\n.env*\n*.pem\n', '.env.local': 'K=1\n' }
    const more = { 'data/a/b.txt': 'mine\n', 'x.tmp': 'mine\n', 'key.pem': 'mine\n' }
    // A folder of that name is as likely Python's: nothing says its files are secret.
    const root = project('ignored-names', { ...files, ...more, '.env/lib/a.py': 'mine\n' })
    const said = message(root, await new Checkpoints(root, store, env).snapshot('now'))
    expect(said).toBe('now\n\ngui-left-out: {"paths":[],"ignored":[".env","data","x.tmp"]}')
  })

  test('in a project with very many ignored files, it goes by their kinds', async () => {
    const root = project('ignored-many', { '.gitignore': '*.js\nstore/*\n', 'src/a.ts': 'old\n' })
    const long = 'a-long-name-as-build-tools-and-caches-like-to-make-them'
    for (let i = 0; i < 400; i++) {
      put(root, `src/m${i % 10}/${long}-${i}.js`, 'mine\n')
      put(root, `store/${long}-${i}`, 'mine\n')
    }
    const points = new Checkpoints(root, store, env)
    const one = await turn(points, root, {
      'src/a.ts': 'agent\n',
      'src/m1/new.ts': 'agent\n',
      'new': 'agent\n',
    })
    const kinds = Array.from({ length: 10 }, (_, i) => `src/m${i}/*.js`)
    expect(message(root, one.before)).toEndWith(
      `gui-left-out: ${JSON.stringify({ paths: [], ignored: [...kinds, 'store'] })}`,
    )
    // Files of other kinds are the turn's as ever.
    const first = await undo(points, [one])
    expect(first.alone).toEqual([])
    expect(state(root, one.paths)).toEqual({
      new: null,
      'src/a.ts': 'old\n',
      'src/m1/new.ts': null,
    })
    // Of these kinds, there's no telling which it found and which it made.
    const two = await turn(points, root, { '.gitignore': '', 'src/m1/new.js': 'agent\n' })
    expect(two.paths.length).toBe(802)
    const second = await undo(points, [two])
    expect(second.alone).toHaveLength(402)
    expect(second.alone).toContain('src/m1/new.js')
    expect(second.alone).toContain('store')
    expect(get(root, '.gitignore')).toBe('*.js\nstore/*\n')
    expect(get(root, `store/${long}-7`)).toBe('mine\n')
  })

  test('and an ordinary turn’s files of those kinds still go', async () => {
    // One folder's rules aren't recorded, as they ignore themselves.
    const root = project('ignored-kinds', {
      '.gitignore': 'src/m[!3]/a-*.js\n',
      'src/m3/.gitignore': '.gitignore\n*.js\n',
      'src/a.ts': 'old\n',
    })
    const long = 'a-long-name-as-build-tools-and-caches-like-to-make-them'
    for (let i = 0; i < 800; i++) put(root, `src/m${i % 10}/${long}-${i}.js`, 'mine\n')
    await aWhile()
    const points = new Checkpoints(root, store, env)
    const ran = await turn(points, root, { 'src/m1/new.js': 'agent\n', 'src/m3/.gitignore': null })
    expect(message(root, ran.before)).toContain('"src/m1/*.js"')
    expect(ran.paths).toHaveLength(81)
    // Those the turn did bring to light are older than it.
    const undone = await undo(points, [ran])
    expect(undone.alone).toEqual(['src/m3'])
    expect(get(root, 'src/m1/new.js')).toBeNull()
    expect(get(root, `src/m3/${long}-3.js`)).toBe('mine\n')
    expect(await undone.redo()).toEqual([])
    expect(get(root, 'src/m1/new.js')).toBe('agent\n')
  })

  /** `ran` as an older Gui recorded it: the version before it doesn't say what was ignored. */
  const byOlderGui = (root: string, ran: Turn) => {
    const shadow = `--git-dir=${join(store, shadowRepoName(root))}`
    const date = git(root, shadow, 'log', '-1', '--format=%cI', ran.before)
    const as = ['-c', 'user.name=gui', '-c', 'user.email=gui@localhost']
    const sha = execFileSync(
      'git',
      [shadow, ...as, 'commit-tree', `${ran.before}^{tree}`, '-m', 'before turn'],
      { cwd: root, env: { ...env, GIT_COMMITTER_DATE: date }, encoding: 'utf8' },
    ).trim()
    return { ...ran, before: sha }
  }

  test('a version an older Gui saved doesn’t say: Undo leaves what it can’t be sure of', async () => {
    const start = { '.gitignore': 'data/\n', 'src/a.ts': 'old\n', ...mine }
    const root = project('unignore-older', { ...start, 'own/.gitignore': '*\n', 'own/x': 'mine\n' })
    await aWhile()
    const points = new Checkpoints(root, store, env)
    // With the ignore files as they were, a new file is the turn's, and one that hasn't
    // changed since before it isn't.
    const one = await turn(points, root, { 'own/.gitignore': null, 'src/new.ts': 'agent\n' })
    expect((await undo(points, [byOlderGui(root, one)])).alone).toEqual(['own'])
    expect(state(root, ['own/x', 'src/new.ts'])).toEqual({ 'own/x': 'mine\n', 'src/new.ts': null })
    const two = await turn(points, root, {
      '.gitignore': '',
      'data/mine.txt': 'agent\n',
      'src/a.ts': 'agent\n',
      'src/new.ts': 'agent\n',
    })
    expect((await undo(points, [byOlderGui(root, two)])).alone).toEqual([
      ...Object.keys(mine).sort(),
      'src/new.ts',
    ])
    expect(state(root, Object.keys(start))).toEqual({ ...start, 'data/mine.txt': 'agent\n' })
  })

  test('and takes back a new project whose ignore file its turn made', async () => {
    const root = project('unignore-scaffold', { 'notes.md': 'mine\n' })
    const points = new Checkpoints(root, store, env)
    const made = ['.gitignore', 'index.html', 'package.json', 'src/main.ts']
    const ran = await turn(points, root, Object.fromEntries(made.map((file) => [file, 'agent\n'])))
    expect(ran.paths).toEqual(made)
    const undone = await undo(points, [byOlderGui(root, ran)])
    expect(undone.alone).toEqual([])
    expect(state(root, ['notes.md', ...made])).toEqual({
      'notes.md': 'mine\n',
      ...Object.fromEntries(made.map((file) => [file, null])),
    })
  })

  test('and when the turn moves the ignored folder to where git sees it', async () => {
    const root = project('unignore-moved', {
      '.gitignore': 'drafts/\n',
      'drafts/a.png': 'mine\n',
      'lib/x.ts': 'old\n',
    })
    await aWhile()
    const points = new Checkpoints(root, store, env)
    const ran = await turn(points, root, () => {
      mkdirSync(join(root, 'public'))
      renameSync(join(root, 'drafts'), join(root, 'public/images'))
      // A folder git does record, moved in the same way, goes back.
      renameSync(join(root, 'lib'), join(root, 'public/lib'))
      put(root, 'public/index.html', 'agent\n')
    })
    const undone = await undo(points, [ran])
    expect(undone.alone).toEqual(['public/images'])
    const files = ['lib/x.ts', 'public/images/a.png', 'public/index.html', 'public/lib/x.ts']
    expect(state(root, files)).toEqual({
      'lib/x.ts': 'old\n',
      'public/images/a.png': 'mine\n',
      'public/index.html': null,
      'public/lib/x.ts': null,
    })
  })

  test('or only part of it', async () => {
    const files = { 'tmp/icons/a.svg': 'mine\n', 'tmp/other.txt': 'mine\n' }
    const root = project('unignore-moved-part', { '.gitignore': 'tmp/\n', ...files })
    await aWhile()
    const points = new Checkpoints(root, store, env)
    const ran = await turn(points, root, () => {
      put(root, 'public/index.html', 'agent\n')
      renameSync(join(root, 'tmp/icons'), join(root, 'public/icons'))
    })
    expect(ran.paths).toEqual(['public/icons/a.svg', 'public/index.html'])
    expect((await undo(points, [ran])).alone).toEqual(['public/icons'])
    expect(state(root, ran.paths)).toEqual({
      'public/icons/a.svg': 'mine\n',
      'public/index.html': null,
    })
  })

  // Gui's versions don't go by the project's own `.git/info/exclude`: what it names is
  // recorded before the turn as after it, so Undo knows those files.
  test('a rule in .git/info/exclude: the files go back to how they were', async () => {
    const root = project('unignore-exclude', { 'app.ts': 'old\n' })
    ownRepo(root)
    mkdirSync(join(root, '.git/info'), { recursive: true })
    writeFileSync(join(root, '.git/info/exclude'), 'data/\n')
    for (const [file, text] of Object.entries(mine)) put(root, file, text)
    const points = new Checkpoints(root, store, env)
    const ran = await turn(points, root, () => {
      writeFileSync(join(root, '.git/info/exclude'), '')
      put(root, 'data/mine.txt', 'agent\n')
      put(root, 'app.ts', 'agent\n')
    })
    expect((await undo(points, [ran])).alone).toEqual([])
    expect(state(root, ['app.ts', ...Object.keys(mine)])).toEqual({ 'app.ts': 'old\n', ...mine })
  })
})

describe.skipIf(!gitRuns)('a project that is a folder in a repository', () => {
  // Git doesn't read the ignore files above the project for the shadow repo, so versions have
  // what those ignore: a local database, uploads. Undo and Redo ask the repository, and leave
  // what is there of such files. Taking files off is all this may do to them.

  /** A repository with the project `web` in it, all committed but for what `rules` ignore. */
  function inRepo(name: string, rules: string, files: Record<string, string>) {
    const repo = project(`above-${name}`, { '.gitignore': rules })
    const root = join(repo, 'web')
    for (const [file, text] of Object.entries({ 'package.json': '{}\n', ...files })) {
      put(root, file, text)
    }
    ownRepo(repo)
    return { repo, root }
  }
  const data = { 'src/a.ts': 'old\n', 'local.db': 'one\n', 'uploads/1.jpg': '1\n' }
  /** What the agent does, and meanwhile the user in the running app. */
  const both = {
    'src/a.ts': 'agent\n',
    'src/new.ts': 'agent\n',
    'local.db': 'two\n',
    'uploads/2.jpg': '2\n',
  }
  const ALL = [...Object.keys(both), 'uploads/1.jpg']
  /** Gui without this: what the released version does. */
  const released = (points: Checkpoints) =>
    Object.assign(points, { theirs: async () => new Map<string, string>() })

  const places: [name: string, rules: string][] = [
    ['by name', '*.html\n*.db\nuploads/\n'],
    ['by place', '/web/local.db\r\n/w*/uploads\r\n'],
  ]
  test.each(places)('Undo and Redo leave what its rules ignore: %s', async (name, rules) => {
    const { repo, root } = inRepo(name, rules, data)
    const before = fingerprint(join(repo, '.git'))
    const points = new Checkpoints(root, store, env)
    const ran = await turn(points, root, both)
    const undone = await undo(points, [ran])
    expect(undone).toMatchObject({ warned: [], alone: ['local.db', 'uploads'], why: ['ignored'] })
    const left = { 'local.db': 'two\n', 'uploads/1.jpg': '1\n', 'uploads/2.jpg': '2\n' }
    expect(state(root, ALL)).toEqual({ ...left, 'src/a.ts': 'old\n', 'src/new.ts': null })
    put(root, 'local.db', 'three\n')
    expect(await undone.redo()).toEqual([])
    expect(state(root, ALL)).toEqual({ ...both, ...left, 'local.db': 'three\n' })
    expect(fingerprint(join(repo, '.git'))).toBe(before)
  })

  test('Redo leaves them too when it was the released version that undid them', async () => {
    const { root } = inRepo('redo', '*.db\nuploads/\n', data)
    const old = released(new Checkpoints(root, store, env))
    const ran = await turn(old, root, both)
    await undo(old, [ran])
    const there = { 'local.db': 'mine\n', 'uploads/1.jpg': 'mine\n' }
    for (const [file, text] of Object.entries(there)) put(root, file, text)
    const points = new Checkpoints(root, store, env)
    await points.snapshot('before redo')
    const how = { since: ran.before, redo: [ran] }
    expect(names(await points.restore(ran.after, ran.paths, how))).toEqual(['local.db'])
    // One that is gone comes back: nothing is lost by it.
    expect(state(root, ALL)).toEqual({ ...both, ...there })
  })

  test('one the turn deleted comes back, but not what goes with a database that stays', async () => {
    const files = { ...data, 'local.db-wal': 'one\n', 'gone.db': 'one\n', 'gone.db-wal': 'one\n' }
    // As most have it: the rule isn't for what SQLite keeps beside the database.
    const { repo, root } = inRepo('deleted', '*.db\nuploads/\n', files)
    git(repo, 'rm', '-q', '--cached', 'web/local.db-wal')
    const points = new Checkpoints(root, store, env)
    const ran = await turn(points, root, {
      'local.db': 'two\n',
      'local.db-wal': null,
      'gone.db': null,
      'gone.db-wal': null,
      'uploads/1.jpg': null,
    })
    expect((await undo(points, [ran])).alone).toEqual(['local.db', 'local.db-wal'])
    expect(state(root, Object.keys(files))).toEqual({
      ...files,
      'local.db': 'two\n',
      'local.db-wal': null,
    })
  })

  test('only its ignore files count, not a file it tracks, nor other rules', async () => {
    const files = {
      'seed/a.db': 'old\n',
      'keep.db': 'old\n',
      'CLAUDE.md': 'old\n',
      'mine.txt': 'old\n',
      'own.txt': 'old\n',
    }
    const { repo, root } = inRepo('scope', '*.db\n!keep.db\n', files)
    git(repo, 'add', '-f', 'web/seed/a.db')
    // Git has no answer for what it tracks, whatever the rules.
    const untracked = ['keep.db', 'CLAUDE.md', 'mine.txt', 'own.txt'].map((file) => `web/${file}`)
    git(repo, 'rm', '-q', '--cached', ...untracked)
    put(repo, '.git/info/exclude', 'CLAUDE.md\nnotes/\n')
    // The user's own rules for all repositories, in a file that is above the project too.
    put(base, '.gitignore', 'mine.txt\n')
    git(repo, 'config', 'core.excludesFile', join(base, '.gitignore'))
    // Names that mean something to git; Windows has none with a colon.
    const odd = ['[id]/a.db', ...(process.platform === 'win32' ? [] : [':a.db'])]
    const change = {
      ...Object.fromEntries([...Object.keys(files), ...odd].map((file) => [file, 'new\n'])),
      'notes/a.md': 'new\n',
      '.gitignore': 'own.txt\n',
    }
    const points = new Checkpoints(root, store, env)
    const ran = await turn(points, root, change)
    expect((await undo(points, [ran])).alone.sort()).toEqual(odd.sort())
    rmSync(join(base, '.gitignore'))
    const left = Object.fromEntries(odd.map((file) => [file, 'new\n']))
    const after = { ...files, ...left, 'notes/a.md': null, '.gitignore': null }
    expect(state(root, Object.keys(change))).toEqual(after)
  })

  const foreign: [name: string, rules: string, tracked: string[]][] = [
    ['all', '*\n!.zshrc\n', []],
    ['folder', '/web\n', []],
    ['some', '*\n!*/\n!*.md\n', []],
    ['forced', '*\n', ['web/package.json']],
  ]
  test.each(foreign)(
    'one that ignores the project itself isn’t asked further: %s',
    async (name, rules, tracked) => {
      const { repo, root } = inRepo(`foreign-${name}`, rules, { 'src/a.ts': 'old\n' })
      if (tracked.length > 0) git(repo, 'add', '-f', ...tracked)
      const points = new Checkpoints(root, store, env)
      const ran = await turn(points, root, { 'src/a.ts': 'agent\n', 'src/new.ts': 'agent\n' })
      expect((await undo(points, [ran])).alone).toEqual([])
      expect(state(root, ran.paths)).toEqual({ 'src/a.ts': 'old\n', 'src/new.ts': null })
    },
  )

  test('nothing is asked for a project that is its repository’s top, or in none', async () => {
    for (const name of ['top', 'none']) {
      const root = project(`above-${name}`, { 'CLAUDE.md': 'old\n', 'x.db': 'old\n' })
      if (name === 'top') {
        git(root, 'init', '--quiet')
        put(root, '.git/info/exclude', '*.db\nCLAUDE.md\n')
      }
      const points = new Checkpoints(root, store, env)
      const asked = spyOn(points as unknown as { checkIgnore(): Promise<string> }, 'checkIgnore')
      const ran = await turn(points, root, { 'CLAUDE.md': 'agent\n', 'x.db': 'agent\n' })
      expect((await undo(points, [ran])).alone).toEqual([])
      expect(state(root, ran.paths)).toEqual({ 'CLAUDE.md': 'old\n', 'x.db': 'old\n' })
      expect(asked).not.toHaveBeenCalled()
    }
  })

  test('a file behind a link, which git won’t speak of, doesn’t keep it from the others', async () => {
    const { root } = inRepo('link', '*.db\n', { ...data, 'dir/f.ts': 'old\n', 'dir/g.ts': 'old\n' })
    const points = new Checkpoints(root, store, env)
    const ran = await turn(points, root, () => {
      put(root, 'local.db', 'two\n')
      rmSync(join(root, 'dir'), { recursive: true })
      mkdirSync(join(root, 'real'))
      put(root, 'real/f.ts', 'x\n')
      linkDirSync(join(root, 'real'), join(root, 'dir'))
    })
    expect((await undo(points, [ran])).alone).toContain('local.db')
    expect(get(root, 'local.db')).toBe('two\n')
    expect(get(root, 'dir/g.ts')).toBe('old\n')
  })

  test('a folder of theirs that is a link now stays one, and the rest is undone', async () => {
    const files = { ...data, 'uploads/x/2.jpg': 'old\n', 'uploads/y/3.jpg': 'old\n' }
    const { root } = inRepo('their-link', '*.db\nuploads/\n', files)
    const points = new Checkpoints(root, store, env)
    const ran = await turn(points, root, () => {
      put(root, 'src/a.ts', 'agent\n')
      put(root, 'real/2.jpg', 'new\n')
      for (const dir of ['x', 'y']) {
        rmSync(join(root, 'uploads', dir), { recursive: true })
        linkDirSync(join(root, 'real'), join(root, 'uploads', dir))
      }
    })
    const undone = await undo(points, [ran])
    expect(undone.alone).toEqual(['uploads'])
    expect(get(root, 'src/a.ts')).toBe('old\n')
    for (const dir of ['x', 'y']) {
      expect(lstatSync(join(root, 'uploads', dir)).isSymbolicLink()).toBe(true)
    }
    await undone.redo()
    expect(get(root, 'src/a.ts')).toBe('agent\n')
    // And one that was a link before the turn, with files in its place now.
    const back = await turn(points, root, () => {
      put(root, 'src/a.ts', 'again\n')
      rmSync(join(root, 'uploads/x'))
      put(root, 'uploads/x/2.jpg', 'newer\n')
    })
    await undo(points, [back])
    expect(state(root, ['src/a.ts', 'uploads/x/2.jpg'])).toEqual({
      'src/a.ts': 'agent\n',
      'uploads/x/2.jpg': 'newer\n',
    })
  })

  describe('without an answer', () => {
    type Asks = { checkIgnore(root: string, paths: string[]): Promise<string> }

    test('Undo works as in the released version, also when git hangs', async () => {
      const { root } = inRepo('silent', '*.db\nuploads/\n', data)
      const points = new Checkpoints(root, store, env)
      const ran = await turn(points, root, both)
      Object.assign(points, { checkIgnore: () => new Promise(() => {}) } satisfies Partial<Asks>)
      expect(await points.restore(ran.before, ran.paths, { undo: [ran] })).toEqual([])
      expect(state(root, ALL)).toEqual({ ...data, 'src/new.ts': null, 'uploads/2.jpg': null })
    })

    test('the one before the question to the user holds', async () => {
      const { root } = inRepo('once', '*.db\nuploads/\n', data)
      const points = new Checkpoints(root, store, env)
      const ran = await turn(points, root, both)
      put(root, 'local.db', 'mine\n')
      const now = await points.snapshot('before restoring')
      expect(now).not.toBe(ran.after)
      const how = { since: ran.after, undo: [ran] }
      const { all } = await points.changes(ran.before, ran.paths, how)
      expect(all).toEqual(['src/a.ts', 'src/new.ts'])
      Object.assign(points, { checkIgnore: () => Promise.reject(new Error('no')) })
      await points.restore(ran.before, ran.paths, how)
      expect(get(root, 'local.db')).toBe('mine\n')
    })

    test('but it doesn’t once the repository ignores none of them', async () => {
      const { repo, root } = inRepo('none-now', '*.db\nuploads/\n', data)
      const points = new Checkpoints(root, store, env)
      const ran = await turn(points, root, both)
      const how = { since: ran.after, undo: [ran] }
      expect((await points.changes(ran.before, ran.paths, how)).all).not.toContain('local.db')
      put(repo, '.gitignore', '')
      expect(await points.restore(ran.before, ran.paths, how)).toEqual([])
      expect(get(root, 'local.db')).toBe('one\n')
    })

    test.skipIf(process.platform === 'win32')(
      'from a repository of somebody else’s, and no program its settings name runs',
      async () => {
        const { repo, root } = inRepo('others', '*.db\nuploads/\n', data)
        const trap = join(base, 'above-trap')
        const run = `sh -c 'echo ran >> "${trap}"; cat'`
        for (const key of ['core.fsmonitor', 'core.pager', 'pager.check-ignore']) {
          git(repo, 'config', key, run)
        }
        const own = { ...env, GIT_TEST_ASSUME_DIFFERENT_OWNER: '1' }
        for (const [who, alone] of [
          [own, []],
          [env, ['local.db', 'uploads']],
        ] as const) {
          for (const [file, text] of Object.entries(data)) put(root, file, text)
          const points = new Checkpoints(root, store, who)
          const ran = await turn(points, root, { ...both, 'uploads/2.jpg': `${alone.length}\n` })
          expect((await undo(points, [ran])).alone).toEqual([...alone])
        }
        expect(existsSync(trap)).toBe(false)
      },
    )
  })

  test('in any session, nothing is lost that the released version keeps', async () => {
    // The same turns, quits, undos and redos in two copies of a project, one of them opened by
    // either version at random. A longer run of this found that Redo deleted a user's database.
    const own = ['src/a.ts', 'src/b.ts', 'c.css']
    const theirs = ['local.db', 'uploads/1.jpg', 'uploads/x/2.jpg']
    const files = [...own, ...theirs]
    let spared = 0
    const run = async (session: number) => {
      let seed = 7919 * (session + 1)
      const random = (n: number) => {
        seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff
        return (seed >> 8) % n
      }
      const start = Object.fromEntries(files.filter(() => random(3)).map((file) => [file, 'v0']))
      const roots = ['released', 'mixed'].map(
        (name) => inRepo(`${name}-${session}`, '*.db\nuploads/\n', start).root,
      )
      const edit = (who: string) => {
        const [file, text] = [files[random(files.length)], random(4) ? `${who}${random(9)}` : null]
        for (const root of roots) put(root, file, text)
      }
      const open = (mixed: boolean) =>
        roots.map((root, i) => {
          const points = new Checkpoints(root, store, env)
          return i === 1 && mixed ? points : released(points)
        })
      for (let round = 0; round < 2; round++) {
        let gui = open(random(3) > 0)
        const turns: Turn[][] = [[], []]
        for (let count = 1 + random(2); count > 0; count--) {
          const befores = await Promise.all(gui.map((points) => points.snapshot('before turn')))
          for (let edits = 1 + random(4); edits > 0; edits--) edit('agent')
          // Quit in the middle of the turn: what it changed is told by what is there now.
          if (random(3) === 0) gui = open(random(3) > 0)
          for (const [i, points] of gui.entries()) {
            const [before, after] = [befores[i], await points.snapshot('after turn')]
            const paths = (await points.diff(before, after)).map(({ path }) => path)
            turns[i].push({ before, after, paths })
          }
        }
        if (random(2)) edit('user')
        gui = open(random(4) > 0)
        const check = async <T>(act: (i: number) => Promise<T>) => {
          const was = state(roots[1], files)
          const did = [await act(0), await act(1)]
          const [kept, now] = roots.map((root) => state(root, files))
          for (const file of own) expect(now[file]).toBe(kept[file])
          for (const file of theirs) {
            expect([kept[file], was[file]]).toContain(now[file])
            if (kept[file] === was[file] || was[file] === null) expect(now[file]).toBe(kept[file])
            if (now[file] !== kept[file]) spared++
            put(roots[0], file, now[file])
          }
          return did
        }
        const undone = await check((i) => undo(gui[i], turns[i]))
        if (random(3)) await check((i) => undone[i].redo())
      }
    }
    // Starting git takes Windows about ten times as long.
    const sessions = process.platform === 'win32' ? 2 : 8
    await Promise.all(Array.from({ length: sessions }, (_, session) => run(session)))
    expect(spared).toBeGreaterThan(sessions / 2)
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
    },
  ]

  test.each(rows)('$why', async ({ name, start, turn: change, paths, folder }) => {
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

    // Undo has said so, and took nothing there that Redo could put back.
    expect(await undone.redo()).toEqual([])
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

  // The version before the first can't say what was there, and the one before the second has a link.
  test('one that got its first commit in a turn, and was deleted by the next', async () => {
    const root = project('nested-first-commit', { 'src/app.ts': 'old\n', 'my-app/x.ts': 'old\n' })
    git(join(root, 'my-app'), 'init', '--quiet')
    const points = new Checkpoints(root, store, env)
    const first = await turn(points, root, () => {
      put(root, 'src/app.ts', 'agent\n')
      commit(join(root, 'my-app'))
    })
    const second = await turn(points, root, () => rmSync(join(root, 'my-app'), { recursive: true }))
    expect((await undo(points, [first, second])).alone).toEqual(['my-app'])
    expect(get(root, 'src/app.ts')).toBe('old\n')
    expect(existsSync(join(root, 'my-app'))).toBe(false)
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

  // Still a gap where the open app isn't in the folder (for that, see "the app that's open" below).
  // A file changed in such a folder without a commit there changes nothing git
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

  // Each one's commit is read by itself, but the shadow index is written once for all of them:
  // rewriting it for each made a snapshot slower with every nested repository.
  test('many are recorded together, each as it now is', async () => {
    const names = ['a', 'b', 'c', 'd', 'e', 'f', 'g']
    if (process.platform !== 'win32') names.push('new\nline', 'tab\t"quoted", é')
    const root = project('nested-many', { 'src/app.ts': 'old\n' })
    const dir = (name: string) => join(root, 'pkgs', name)
    for (const name of names) {
      put(dir(name), 'x.ts', `${name}\n`)
      ownRepo(dir(name))
    }
    const trace = join(base, 'nested-many.trace')
    const points = new Checkpoints(root, store, { ...env, GIT_TRACE2_EVENT: trace })
    await points.snapshot('first')

    const last = names[names.length - 1]
    for (const name of ['b', last]) {
      put(dir(name), 'x.ts', 'more\n')
      commit(dir(name))
    }
    const head = (name: string) => git(dir(name), 'rev-parse', 'HEAD')
    const expected = new Map(names.map((name) => [`pkgs/${name}`, head(name)]))
    // One gone; one without its .git and one started over keep the link they had.
    rmSync(dir('c'), { recursive: true })
    expected.delete('pkgs/c')
    for (const name of ['d', 'e']) rmSync(join(dir(name), '.git'), { recursive: true })
    git(dir('e'), 'init', '--quiet')

    rmSync(trace)
    const sha = await points.snapshot('second')
    const started = readFileSync(trace, 'utf8')
      .split('\n')
      .filter((line) => line.includes('"event":"start"'))
      .map((line): string[] => JSON.parse(line).argv)
    const ran = (command: string) => started.filter((argv) => argv.includes(command)).length
    expect(ran('update-index')).toBe(1)
    expect(ran('rev-parse')).toBe(names.length - 2)

    const shadow = `--git-dir=${join(store, shadowRepoName(root))}`
    const listed = git(root, shadow, 'ls-tree', '-r', '-z', sha, 'pkgs/').split('\0')
    const found = listed.filter(Boolean).map((entry): [string, string] => {
      const [about, path] = entry.split(/\t(.*)/s)
      return [path, about.replace('160000 commit ', '')]
    })
    expect(new Map(found)).toEqual(expected)
  })

  test.skipIf(process.platform === 'win32')(
    'when git can not take them together, each is recorded by itself',
    async () => {
      const root = project('nested-apart', { 'src/app.ts': 'old\n' })
      const dirs = ['a', 'b', 'c'].map((name) => join(root, name))
      for (const dir of dirs) {
        put(dir, 'x.ts', `${dir}\n`)
        ownRepo(dir)
      }
      const real = execFileSync('sh', ['-c', 'command -v git'], { env, encoding: 'utf8' }).trim()
      put(
        base,
        'one-by-one/git',
        `#!/bin/sh\ncase "$*" in *--cacheinfo*--cacheinfo*) echo too long >&2; exit 1;; esac
        exec '${real}' "$@"\n`,
      )
      chmodSync(join(base, 'one-by-one/git'), 0o755)
      const path = `${join(base, 'one-by-one')}:${env.PATH}`
      const points = new Checkpoints(root, store, { ...env, PATH: path })
      await points.snapshot('first')
      for (const dir of dirs) {
        put(dir, 'x.ts', 'more\n')
        commit(dir)
      }
      const sha = await points.snapshot('second')
      const shadow = `--git-dir=${join(store, shadowRepoName(root))}`
      const heads = dirs.map((dir) => git(root, shadow, 'rev-parse', `${sha}:${dir.slice(-1)}`))
      expect(heads).toEqual(dirs.map((dir) => git(dir, 'rev-parse', 'HEAD')))
    },
  )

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

  // Git asks the remote for a commit that isn't there when the repository says it's a partial
  // clone, and the repository's config says how to reach it.
  test('one that lacks its commit starts nothing to get it, and undo still works', async () => {
    const root = project('nested-lacking', { 'src/app.ts': 'old\n' })
    nested(root)
    const points = new Checkpoints(root, store, env)
    await turn(points, root, { 'src/app.ts': 'first\n' })

    const lib = join(root, 'vendor/lib')
    const marker = join(base, 'nested-lacking-ran').replaceAll('\\', '/')
    const config = {
      'core.repositoryformatversion': '1',
      'extensions.partialClone': 'origin',
      'remote.origin.promisor': 'true',
      'remote.origin.url': 'ssh://nowhere.invalid/x',
      'core.sshCommand': `echo ran >> '${marker}'; false`,
      'protocol.allow': 'always',
    }
    for (const [key, value] of Object.entries(config)) git(lib, 'config', key, value)
    put(lib, `.git/${git(lib, 'symbolic-ref', 'HEAD')}`, `${'1'.repeat(40)}\n`)
    // Git alone does run it.
    expect(() => git(lib, 'rev-parse', '--verify', 'HEAD^{commit}')).toThrow()
    expect(existsSync(marker)).toBe(true)
    rmSync(marker)

    await new Checkpoints(root, join(base, 'nested-lacking-store'), env).storeEarly()
    const ran = await turn(points, root, { 'src/app.ts': 'agent\n' })
    await undo(points, [ran])
    expect(existsSync(marker)).toBe(false)
    expect(get(root, 'src/app.ts')).toBe('first\n')
  })

  // The user's own partial clones have every commit, and checkpoints read only files on disk.
  test('a clone without its older files, as the project or in it, is undone as any other', async () => {
    const source = project('partial-source', { 'a.ts': 'one\n', 'b.ts': 'b\n' })
    ownRepo(source)
    git(source, 'config', 'uploadpack.allowFilter', 'true')
    put(source, 'a.ts', 'two\n')
    commit(source)
    const url = pathToFileURL(source).href
    const root = join(base, 'partial')
    const clone = ['clone', '--quiet', '--filter=blob:none', url]
    git(base, ...clone, root)
    git(root, ...clone, 'vendor/lib')
    const lacks = (dir: string) => git(dir, 'rev-list', '--all', '--objects', '--missing=print')
    for (const dir of [root, join(root, 'vendor/lib')]) expect(lacks(dir)).toMatch(/^\?/m)
    // What it lacks can't be had any more: undo doesn't need it.
    renameSync(source, `${source}-gone`)

    const points = new Checkpoints(root, store, env)
    const ran = await turn(points, root, { 'a.ts': 'agent\n', 'b.ts': null, 'c.ts': 'agent\n' })
    expect(await undo(points, [ran])).toMatchObject({ alone: [] })
    expect(['a.ts', 'b.ts', 'c.ts'].map((file) => get(root, file))).toEqual(['two\n', 'b\n', null])
    expect(get(root, 'vendor/lib/a.ts')).toBe('two\n')
    const sha = await points.snapshot('after')
    const shadow = `--git-dir=${join(store, shadowRepoName(root))}`
    expect(git(root, shadow, 'rev-parse', `${sha}:vendor/lib`)).toBe(
      git(join(root, 'vendor/lib'), 'rev-parse', 'HEAD'),
    )
  })
})

describe.skipIf(!gitRuns)('the app that’s open, in a folder with a repository of its own', () => {
  // shop/ holds backend/ and frontend/, and create-next-app ran `git init` in frontend/. Gui has
  // frontend/ open, so what the agent changes there is listed and undone like anything else.
  const APP = 'frontend'
  const page = `${APP}/app/page.tsx`
  const start = { 'backend/main.py': 'old\n', [page]: 'old\n', [`${APP}/app/old.tsx`]: 'old\n' }
  const shop = (name: string, files: Record<string, string> = {}, repo = ownRepo) => {
    const root = project(`open-${name}`, { ...start, ...files })
    repo(join(root, APP))
    return root
  }
  const opened = (root: string, app: () => string | null = () => APP) =>
    new Checkpoints(root, store, env, { app })
  /** A turn as the chat runs it: `turn`, with the folder held. */
  const run = async (points: Checkpoints, root: string, changes: Parameters<typeof turn>[2]) => {
    const slot = points.turnSlot()
    await slot.ready
    try {
      return await turn(points, root, changes)
    } finally {
      slot.release()
    }
  }
  const work = {
    'backend/main.py': 'agent\n',
    [page]: 'agent\n',
    [`${APP}/app/new.tsx`]: 'agent\n',
    [`${APP}/app/old.tsx`]: null,
  }
  const files = Object.keys(work)
  const before = { ...start, [`${APP}/app/new.tsx`]: null }

  const kinds: [string, (dir: string) => void][] = [
    ['with a commit', ownRepo],
    ['without a commit', (dir) => git(dir, 'init', '--quiet')],
    [
      'whose .git is a file, as a submodule’s or a worktree’s',
      (dir) => {
        git(dir, 'init', '--quiet', `--separate-git-dir=${join(base, 'open-elsewhere.git')}`)
        commit(dir)
      },
    ],
  ]
  test.each(kinds)('one %s: listed, undone and redone, its .git untouched', async (kind, repo) => {
    const root = shop(`kind-${kinds.findIndex(([name]) => name === kind)}`, {}, repo)
    const marker = join(base, 'open-ran').replaceAll('\\', '/')
    const dir = join(root, APP)
    // Programs its own git would run.
    put(dir, '.gitattributes', '*.tsx filter=watch diff=watch\n')
    for (const key of ['filter.watch.clean', 'filter.watch.smudge', 'core.fsmonitor']) {
      git(dir, 'config', key, `echo ran >> '${marker}'; cat`)
    }
    git(dir, 'config', 'diff.watch.command', `echo ran >> '${marker}'`)
    const own = git(dir, 'rev-parse', '--absolute-git-dir')
    put(own, 'hooks/post-checkout', `#!/bin/sh\necho ran >> '${marker}'\n`)
    chmodSync(join(own, 'hooks/post-checkout'), 0o755)
    const was = [fingerprint(own), lstatSync(join(dir, '.git')).mtimeMs]

    const points = opened(root)
    const ran = await run(points, root, work)
    expect(ran.paths).toEqual([...files].sort())
    const undone = await undo(points, [ran])
    expect([undone.alone, undone.warned]).toEqual([[], []])
    expect(state(root, files)).toEqual(before)
    expect(await undone.redo()).toEqual([])
    expect(state(root, files)).toEqual(work)
    expect([fingerprint(own), lstatSync(join(dir, '.git')).mtimeMs]).toEqual(was)
    expect(existsSync(marker)).toBe(false)
  })

  test('leaves out what a snapshot always does, and what its own ignore file names', async () => {
    const never = [
      '.env',
      'node_modules/x/i.js',
      '.git/mine',
      'server.pem',
      'made/x.txt',
      'big.bin',
    ]
    const root = shop('never', { [`${APP}/.gitignore`]: 'made/\n' })
    for (const file of never) put(root, `${APP}/${file}`, 'mine\n')
    truncateSync(join(root, APP, 'big.bin'), MAX_CHECKPOINT_FILE_BYTES + 1)
    const points = opened(root)
    const ran = await run(points, root, work)
    expect(recorded(root, ran.before)).toEqual([...Object.keys(start), `${APP}/.gitignore`].sort())
    const own = fingerprint(join(root, APP, '.git'))
    await undo(points, [ran])
    for (const file of never) expect(existsSync(join(root, APP, file))).toBe(true)
    expect(fingerprint(join(root, APP, '.git'))).toBe(own)
  })

  test('one in a folder that had a repository too: what the folder ignores stays out', async () => {
    const root = shop('never-above', { [`${APP}/.gitignore`]: 'node_modules/\n' })
    await new Checkpoints(root, store, env).snapshot('as a link')
    rmSync(join(root, APP, '.git'), { recursive: true })
    for (const file of ['.env', 'node_modules/x/i.js']) put(root, `${APP}/${file}`, 'mine\n')
    git(join(root, APP, 'app'), 'init', '--quiet')
    const ran = await run(
      opened(root, () => `${APP}/app`),
      root,
      work,
    )
    expect(recorded(root, ran.before)).toEqual([...Object.keys(start), `${APP}/.gitignore`].sort())
    expect(ran.paths).toEqual([...files].sort())
  })

  test('the user’s own edits there are asked about, and stay in files no turn changed', async () => {
    const root = shop('mine')
    const points = opened(root)
    const ran = await run(points, root, { [page]: 'agent\n' })
    put(root, page, 'mine\n')
    put(root, `${APP}/app/old.tsx`, 'mine\n')
    const undone = await undo(points, [ran])
    expect(undone.warned).toEqual([page])
    expect(state(root, [page, `${APP}/app/old.tsx`])).toEqual({
      [page]: 'old\n',
      [`${APP}/app/old.tsx`]: 'mine\n',
    })
  })

  test('a turn that commits or changes branch there: the files go back, the repository stays', async () => {
    for (const branch of [false, true]) {
      const root = shop(`commit-${branch}`)
      const dir = join(root, APP)
      const points = opened(root)
      const ran = await run(points, root, () => {
        if (branch) git(dir, 'switch', '--quiet', '-c', 'theirs')
        for (const [file, text] of Object.entries(work)) put(root, file, text)
        commit(dir)
      })
      const own = fingerprint(join(dir, '.git'))
      expect(ran.paths).toEqual([...files].sort())
      const undone = await undo(points, [ran])
      expect(undone.alone).toEqual([])
      expect(state(root, files)).toEqual(before)
      expect(await undone.redo()).toEqual([])
      expect(state(root, files)).toEqual(work)
      expect(fingerprint(join(dir, '.git'))).toBe(own)
    }
  })

  test('a turn that deletes its .git, or all of it: the files go back, and Undo says what doesn’t', async () => {
    for (const all of [false, true]) {
      const root = shop(`deleted-${all}`)
      const points = opened(root)
      const ran = await run(points, root, () => {
        for (const [file, text] of Object.entries(work)) put(root, file, text)
        rmSync(join(root, APP, all ? '' : '.git'), { recursive: true })
      })
      const after = state(root, files)
      const undone = await undo(points, [ran])
      expect([undone.alone, undone.why]).toEqual([[APP], ['lost']])
      expect(state(root, files)).toEqual(before)
      expect(existsSync(join(root, APP, '.git'))).toBe(false)
      expect(await undone.redo()).toEqual([])
      expect(state(root, files)).toEqual(after)
    }
  })

  test('a turn that starts its repository over: the files go back, and Undo says what doesn’t', async () => {
    const again: [string, (dir: string) => void][] = [
      ['empty', (dir) => git(dir, 'init', '--quiet')],
      ['committed', ownRepo],
    ]
    for (const [name, repo] of again) {
      const root = shop(`over-${name}`)
      const points = opened(root)
      const ran = await run(points, root, () => {
        for (const [file, text] of Object.entries(work)) put(root, file, text)
        rmSync(join(root, APP, '.git'), { recursive: true })
        repo(join(root, APP))
      })
      const own = fingerprint(join(root, APP, '.git'))
      const undone = await undo(points, [ran])
      expect([undone.alone, undone.why]).toEqual([[APP], ['lost']])
      expect(state(root, files)).toEqual(before)
      expect(await undone.redo()).toEqual([])
      expect(state(root, files)).toEqual(work)
      expect(fingerprint(join(root, APP, '.git'))).toBe(own)
    }
  })

  test('a .git the user deleted after the turn is not news', async () => {
    for (const committed of [false, true]) {
      const root = shop(`user-deleted-${committed}`)
      const points = opened(root)
      const ran = await run(points, root, () => {
        for (const [file, text] of Object.entries(work)) put(root, file, text)
        if (committed) commit(join(root, APP))
      })
      rmSync(join(root, APP, '.git'), { recursive: true })
      const undone = await undo(points, [ran])
      expect(undone.alone).toEqual([])
      expect(state(root, files)).toEqual(before)
    }
  })

  test('a repository the user makes there between Undo and Redo does not stop Redo', async () => {
    const root = shop('redo')
    const points = opened(root)
    const ran = await run(points, root, () => {
      for (const [file, text] of Object.entries(work)) put(root, file, text)
      rmSync(join(root, APP, '.git'), { recursive: true })
    })
    const undone = await undo(points, [ran])
    ownRepo(join(root, APP))
    const own = fingerprint(join(root, APP, '.git'))
    expect(await undone.redo()).toEqual([])
    expect(state(root, files)).toEqual(work)
    expect(fingerprint(join(root, APP, '.git'))).toBe(own)
  })

  // As the chat of an older Gui may ask, which had it as a link.
  test('a Redo to a version that has it as a link touches nothing there', async () => {
    const root = shop('redo-link')
    const link = await new Checkpoints(root, store, env).snapshot('as a link')
    expect(recorded(root, link)).toEqual(['backend/main.py', APP])
    const points = opened(root)
    const ran = await run(points, root, work)
    const how = { since: ran.before, redo: [ran] }
    expect(await points.restore(link, ran.paths, how)).toEqual([])
    expect(state(root, files)).toEqual({ ...work, 'backend/main.py': 'old\n' })
  })

  test.skipIf(!CAN_SYMLINK_FILES)(
    'one the user moved, with a link left in its place, stays as it is',
    async () => {
      for (const above of [false, true]) {
        const at = above ? `apps/${APP}` : APP
        const root = project(`open-moved-${above}`, {
          'main.py': 'old\n',
          [`${at}/page.tsx`]: 'old\n',
        })
        ownRepo(join(root, at))
        const points = opened(root, () => at)
        const ran = await run(points, root, {
          'main.py': 'agent\n',
          [`${at}/page.tsx`]: 'agent\n',
          [`${at}/new.tsx`]: 'agent\n',
        })
        const [from, to] = above ? ['apps', 'packages'] : [APP, 'moved']
        renameSync(join(root, from), join(root, to))
        symlinkSync(to, join(root, from))
        const undone = await undo(points, [ran])
        expect([undone.alone, undone.why]).toEqual([[from], ['repository']])
        expect(lstatSync(join(root, from)).isSymbolicLink()).toBe(true)
        expect(state(root, ['main.py', `${at}/page.tsx`, `${at}/new.tsx`])).toEqual({
          'main.py': 'old\n',
          [`${at}/page.tsx`]: 'agent\n',
          [`${at}/new.tsx`]: 'agent\n',
        })
      }
    },
  )

  // As a link git looks at nothing in there, so these never cost the project its undo point.
  const stops: [string, boolean, (dir: string) => () => void][] = [
    [
      'an ignore file Gui can’t read',
      CAN_CHMOD,
      (dir) => {
        put(dir, '.gitignore', 'made/\n')
        chmodSync(join(dir, '.gitignore'), 0)
        return () => chmodSync(join(dir, '.gitignore'), 0o644)
      },
    ],
    [
      'a file that isn’t in the encoding it should be',
      true,
      (dir) => {
        put(dir, '.gitattributes', '*.txt working-tree-encoding=UTF-16LE-BOM\n')
        put(dir, 'wide.txt', 'a')
        return () => put(dir, '.gitattributes', '')
      },
    ],
  ]
  test.each(stops)('%s in it: recorded as a link, until it can be', async (what, can, stop) => {
    if (!can) return
    const logged = spyOn(console, 'error').mockImplementation(() => {})
    try {
      const root = shop(`stops-${stops.findIndex(([name]) => name === what)}`)
      const points = opened(root)
      // One recorded as files before, and one not.
      if (what.startsWith('a file')) await run(points, root, { 'backend/main.py': 'old\n' })
      const go = stop(join(root, APP))
      const ran = await run(points, root, work)
      expect(ran.paths).toEqual(['backend/main.py'])
      expect(recorded(root, ran.after)).toEqual(['backend/main.py', APP])
      expect((await undo(points, [ran])).alone).toEqual([])
      expect(get(root, 'backend/main.py')).toBe('old\n')
      expect(get(root, page)).toBe('agent\n')
      expect(logged).toHaveBeenCalled()
      go()
      const next = await run(points, root, { [page]: 'next\n' })
      expect(next.paths).toEqual([page])
      expect((await undo(points, [next])).alone).toEqual([])
      expect(get(root, page)).toBe('agent\n')
    } finally {
      logged.mockRestore()
    }
  })

  // A new file in the store for each takes Windows 5 to 10 ms.
  test('the first save after `storeEarly` stores its files in one pack', async () => {
    const many = Array.from({ length: 300 }, (_, i) => [`${APP}/src/${i}.ts`, `${i}\n`])
    const root = shop('early', Object.fromEntries(many))
    const points = opened(root)
    // Only what changed since `storeEarly` began counts as new.
    while (Date.now() - lstatSync(join(root, page)).ctimeMs < 50) await sleep(5)
    await points.storeEarly()
    const ran = await run(points, root, {})
    expect(recorded(root, ran.before)).toHaveLength(303)
    const dir = join(store, shadowRepoName(root))
    const loose = git(root, `--git-dir=${dir}`, 'count-objects').split(' ')[0]
    expect(Number(loose)).toBeLessThan(20)
  })

  test('a turn that makes the repository: the folder is left whole, and later turns are undone', async () => {
    const root = project('open-made', start)
    const points = opened(root)
    const first = await run(points, root, () => {
      put(root, page, 'first\n')
      ownRepo(join(root, APP))
    })
    const added = `${APP}/app/new.tsx`
    const second = await run(points, root, {
      [page]: 'second\n',
      [added]: 'second\n',
      'backend/main.py': 'agent\n',
    })
    const own = fingerprint(join(root, APP, '.git'))
    const latest = await undo(points, [second])
    expect(latest.alone).toEqual([])
    expect(state(root, [page, 'backend/main.py'])).toEqual({
      [page]: 'first\n',
      'backend/main.py': 'old\n',
    })
    expect(await latest.redo()).toEqual([])

    const both = await undo(points, [first, second])
    expect([both.alone, both.why]).toEqual([[APP], ['repository']])
    // Whole: not without the file only the second turn made.
    expect(state(root, [page, added, 'backend/main.py'])).toEqual({
      [page]: 'second\n',
      [added]: 'second\n',
      'backend/main.py': 'old\n',
    })
    expect(fingerprint(join(root, APP, '.git'))).toBe(own)
  })

  test('other repositories stay links: beside it, inside it, and one a file took the place of', async () => {
    const root = shop('others')
    for (const lib of ['vendor/lib', `${APP}/vendor/lib`]) {
      put(root, `${lib}/x.ts`, 'old\n')
      ownRepo(join(root, lib))
    }
    const points = opened(root)
    const ran = await run(points, root, () => {
      put(root, page, 'agent\n')
      for (const lib of ['vendor/lib', `${APP}/vendor/lib`]) {
        put(root, `${lib}/x.ts`, 'agent\n')
        commit(join(root, lib))
      }
    })
    expect(ran.paths).toEqual([page, `${APP}/vendor/lib`, 'vendor/lib'])
    const libs = () =>
      ['vendor/lib', `${APP}/vendor/lib`].map((lib) => fingerprint(join(root, lib)))
    const were = libs()
    const undone = await undo(points, [ran])
    expect(undone.alone).toEqual([`${APP}/vendor/lib`, 'vendor/lib'])
    expect(get(root, page)).toBe('old\n')
    expect(libs()).toEqual(were)
  })

  test('an app deeper in, with a repository of its own in the repository', async () => {
    const root = shop('deep', { [`${APP}/web/index.html`]: 'old\n' }, (dir) => {
      ownRepo(join(dir, 'web'))
      ownRepo(dir)
    })
    const points = opened(root, () => `${APP}/web`)
    const ran = await run(points, root, { [page]: 'agent\n', [`${APP}/web/index.html`]: 'agent\n' })
    expect(ran.paths).toEqual([page, `${APP}/web/index.html`])
    expect((await undo(points, [ran])).alone).toEqual([])
    expect(state(root, [page, `${APP}/web/index.html`])).toEqual({
      [page]: 'old\n',
      [`${APP}/web/index.html`]: 'old\n',
    })
  })

  // Its files all listed as new, with hundreds of lines, is what the turn would be credited with.
  test('an app picked during a turn counts from the next one, and one picked before stays', async () => {
    const root = shop('picked')
    let app: string | null = null
    const points = opened(root, () => app)
    const first = await run(points, root, () => {
      app = APP
      put(root, 'backend/main.py', 'first\n')
    })
    expect(first.paths).toEqual(['backend/main.py'])
    const second = await run(points, root, { [page]: 'second\n' })
    expect(second.paths).toEqual([page])
    app = 'backend'
    // Opened again, too.
    const again = opened(root, () => app)
    const third = await run(again, root, { [page]: 'third\n' })
    expect(third.paths).toEqual([page])
    expect((await undo(again, [second, third])).alone).toEqual([])
    expect(get(root, page)).toBe('old\n')
    // Before the first, only its commit was recorded.
    put(root, page, 'third\n')
    expect((await undo(again, [first, second, third])).alone).toEqual([APP])
    expect(state(root, [page, 'backend/main.py'])).toEqual({
      [page]: 'third\n',
      'backend/main.py': 'old\n',
    })
  })

  test('one with all its files deleted by a turn, after another app was picked', async () => {
    const root = shop('emptied')
    let app = APP
    const points = opened(root, () => app)
    await run(points, root, { 'backend/main.py': 'first\n' })
    app = 'backend'
    const ran = await run(points, root, () => rmSync(join(root, APP, 'app'), { recursive: true }))
    expect(ran.paths).toEqual([`${APP}/app/old.tsx`, page])
    const undone = await undo(points, [ran])
    expect(undone.alone).toEqual([])
    expect(state(root, files)).toEqual({ ...before, 'backend/main.py': 'first\n' })
  })

  // A Gui from before this recorded the folder as a link and says nothing of `opened`.
  test('versions an older Gui made, and one opened by it again, lose nothing', async () => {
    const root = shop('older')
    const older = () => new Checkpoints(root, store, env)
    const first = await turn(older(), root, { [page]: 'first\n', 'backend/main.py': 'first\n' })
    expect(first.paths).toEqual(['backend/main.py'])
    const second = await run(opened(root), root, { [page]: 'second\n' })
    const own = fingerprint(join(root, APP, '.git'))
    expect((await undo(opened(root), [first, second])).alone).toEqual([APP])
    expect(state(root, [page, 'backend/main.py'])).toEqual({
      [page]: 'second\n',
      'backend/main.py': 'old\n',
    })
    // A message cut short by the update has no list of its own: what differs counts.
    const points = opened(root)
    const paths = (await points.diff(first.before, second.before)).map((change) => change.path)
    expect(paths).toContain(page)
    const cut = { ...first, after: second.before, paths }
    expect((await undo(points, [cut])).alone).toEqual([APP])
    expect(get(root, page)).toBe('second\n')
    expect(fingerprint(join(root, APP, '.git'))).toBe(own)
  })

  test.skipIf(process.platform === 'win32')(
    'an undo that fails halfway has its way back',
    async () => {
      const root = shop('halfway')
      const ran = await run(opened(root), root, work)
      const current = await opened(root).snapshot('before restoring')
      const fake = failingGit('halfway', 'echo no >&2', 0)
      const bin = fake.PATH?.split(':')[0] ?? ''
      const text = readFileSync(join(bin, 'git'), 'utf8')
      writeFileSync(
        join(bin, 'git'),
        text.replace('exec ', 'case " $* " in *" checkout "*) exit 1;; esac\nexec '),
      )
      const how = { since: ran.after, undo: [ran] }
      const broken = new Checkpoints(root, store, fake)
      await expect(broken.restore(ran.before, ran.paths, how)).rejects.toThrow(
        'git checkout failed',
      )
      const points = opened(root)
      await points.snapshot('before redo')
      await points.restore(current, ran.paths, { since: ran.before, redo: [ran] })
      expect(state(root, files)).toEqual(work)
    },
  )

  test('one the project ignores stays out, as before', async () => {
    const root = shop('ignored', { '.gitignore': `${APP}/\n` })
    const points = opened(root)
    const ran = await run(points, root, work)
    expect(ran.paths).toEqual(['backend/main.py'])
    expect(recorded(root, ran.after)).toEqual(['.gitignore', 'backend/main.py'])
    const undone = await undo(points, [ran])
    expect(undone.alone).toEqual([])
    expect(get(root, page)).toBe('agent\n')
    expect(existsSync(join(store, shadowRepoName(root), 'gui-opened.json'))).toBe(false)

    // Nor does undoing a turn that stops ignoring it take its files along.
    const seen = await run(points, root, { '.gitignore': '' })
    const left = await undo(points, [seen])
    expect([left.alone, left.why]).toEqual([[APP], ['repository']])
    expect(state(root, [page, '.gitignore'])).toEqual({
      [page]: 'agent\n',
      '.gitignore': `${APP}/\n`,
    })
  })

  test.skipIf(!CAN_SYMLINK_FILES)('one behind a link is not opened', async () => {
    const elsewhere = project('open-elsewhere', { 'x.ts': 'old\n' })
    ownRepo(elsewhere)
    const root = project('open-linked', start)
    rmSync(join(root, APP), { recursive: true })
    symlinkSync(elsewhere, join(root, APP))
    const ran = await run(opened(root), root, { 'backend/main.py': 'agent\n' })
    expect(recorded(root, ran.after)).toEqual(['backend/main.py', APP])
    expect(existsSync(join(store, shadowRepoName(root), 'gui-opened.json'))).toBe(false)
  })

  test('any other project gets no more git, and the same versions', async () => {
    const root = project('open-plain', { ...start, 'apps/web/index.html': 'old\n' })
    const trace = join(base, 'open-plain.trace')
    const started = async (app: string | null) => {
      const points = new Checkpoints(
        root,
        join(base, `open-plain-${app}`),
        { ...env, GIT_TRACE2_EVENT: trace },
        { app: () => app },
      )
      const { after } = await run(points, root, {})
      const trees = await points.trees([after])
      const lines = readFileSync(trace, 'utf8').split('\n')
      rmSync(trace)
      return [lines.filter((line) => line.includes('"event":"start"')).length, trees.get(after)]
    }
    expect(await started('apps/web')).toEqual(await started(null))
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

  describe('after a gc that was killed left its locks', () => {
    const WEEK = 7 * 24 * 60 * 60 * 1000
    const NOBODY = '99999999 this-mac'
    const LOCKS = [
      ['packed-refs.lock'],
      ['packed-refs.lock', 'packed-refs.new'],
      [`${PREFIX}DROPPED.lock`],
      ['gc.pid.lock'],
      ['objects/info/commit-graph.lock'],
    ]

    /** A store with a version to drop and one to keep, and `locks` made `ago` ms ago. */
    async function stuck(name: string, locks: readonly string[], ago: number, gc: string | null) {
      const made = await aged(name)
      const needed = made.version('needed')
      const dropped = made.version('dropped')
      for (const sha of [needed, dropped]) made.run('update-ref', `${PREFIX}${sha}`, sha)
      const dir = join(store, shadowRepoName(made.root))
      const paths = locks.map((lock) => join(dir, lock.replace('DROPPED', dropped)))
      const left = (path: string, text: string) => {
        mkdirSync(dirname(path), { recursive: true })
        writeFileSync(path, text)
        utimesSync(path, new Date(Date.now() - ago), new Date(Date.now() - ago))
      }
      for (const path of paths) left(path, '')
      if (gc !== null) left(join(dir, 'gc.pid'), gc)
      return { ...made, needed, paths, kept: () => paths.filter((path) => existsSync(path)) }
    }

    const cases = LOCKS.map((locks) => [locks, 'its process is over', NOBODY] as const)
    for (const [locks, who, gc] of [
      ...cases,
      [['packed-refs.lock'], 'a power cut emptied gc.pid', ''],
      [['packed-refs.lock'], 'there is no gc.pid', null],
    ] as const) {
      test(`${locks.join(' and ')}: the next prune works (${who})`, async () => {
        const id = `stuck-${`${locks.at(-1)} ${who}`.replace(/[^a-z]+/gi, '-')}`
        const { root, needed, refs, kept } = await stuck(id, locks, WEEK, gc)
        expect(await prune(root, [needed])).toBeNull()
        expect(refs()).toEqual([`${PREFIX}${needed} ${needed}`])
        expect(kept()).toEqual([])
      })
    }

    for (const [who, ago, gc] of [
      ['from half a day ago', WEEK / 14, NOBODY],
      ['whose gc is still there', WEEK, `${process.pid} this-mac`],
    ] as const) {
      test(`locks ${who} stay`, async () => {
        const id = `held-${who.replaceAll(' ', '-')}`
        const { root, needed, refs, paths, kept } = await stuck(id, LOCKS.flat(), ago, gc)
        const before = refs()
        expect(await prune(root, [needed])).toContain('git update-ref failed')
        expect(kept()).toEqual(paths)
        expect(refs()).toEqual(before)
      })
    }

    test('one that a git lets go of as the computer wakes, and another takes, stays', async () => {
      const { root, needed, paths, kept } = await stuck('woken', ['packed-refs.lock'], WEEK, null)
      const pruned = prune(root, [needed])
      await sleep(400)
      rmSync(paths[0])
      writeFileSync(paths[0], 'theirs')
      expect(await pruned).toContain('git update-ref failed')
      expect(kept()).toEqual(paths)
    })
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

/**
 * Checkpoints whose git is a script in front of the real one: `script` runs first, with the
 * call's arguments, `$real` and the shadow index's `$lock`.
 */
function scripted(name: string, root: string, script: string) {
  const bin = join(base, `${name}-bin`)
  const lock = join(store, shadowRepoName(root), 'index.lock')
  const real = execFileSync('sh', ['-c', 'command -v git'], { env, encoding: 'utf8' }).trim()
  put(
    bin,
    'git',
    `#!/bin/sh\nreal='${real}' lock='${lock}' here='${bin}'\n${script}\nexec "$real" "$@"\n`,
  )
  chmodSync(join(bin, 'git'), 0o755)
  return { bin, lock, points: new Checkpoints(root, store, { ...env, PATH: `${bin}:${env.PATH}` }) }
}

describe.skipIf(!gitRuns)('after git was killed in the middle of its work', () => {
  const lockOf = (root: string) => join(store, shadowRepoName(root), 'index.lock')

  test('the lock it left stops no snapshot, undo or redo, and only Gui’s own goes', async () => {
    const root = project('killed', { 'a.ts': 'old\n', 'gone.ts': 'here\n', 'lib/x.ts': 'x\n' })
    ownRepo(join(root, 'lib'))
    ownRepo(root)
    const own = [join(root, '.git/index.lock'), join(root, 'lib/.git/index.lock')]
    for (const lock of own) writeFileSync(lock, 'theirs')
    const points = new Checkpoints(root, store, env)
    const before = await points.snapshot('before')

    put(root, 'a.ts', 'new\n')
    put(root, 'gone.ts', null)
    put(root, 'added.ts', 'added\n')
    writeFileSync(lockOf(root), 'half an index')
    const after = await points.snapshot('after')
    const paths = (await points.diff(before, after)).map((change) => change.path).sort()
    expect(paths).toEqual(['a.ts', 'added.ts', 'gone.ts'])

    writeFileSync(lockOf(root), 'half an index')
    expect(await points.restore(before, paths)).toEqual([])
    expect(state(root, paths)).toEqual({ 'a.ts': 'old\n', 'added.ts': null, 'gone.ts': 'here\n' })
    writeFileSync(lockOf(root), 'half an index')
    expect(await points.restore(after, paths)).toEqual([])
    expect(state(root, paths)).toEqual({ 'a.ts': 'new\n', 'added.ts': 'added\n', 'gone.ts': null })

    expect(existsSync(lockOf(root))).toBe(false)
    expect(own.map((lock) => readFileSync(lock, 'utf8'))).toEqual(['theirs', 'theirs'])
  })

  // The scripts are for a Unix shell.
  describe.skipIf(process.platform === 'win32')('and another git', () => {
    test('the snapshot it was killed in is still taken', async () => {
      const root = project('killed-once', { 'a.ts': 'old\n' })
      const { points, lock } = scripted(
        'killed-once',
        root,
        `case "$*" in *" add "*) [ -e "$here/done" ] || { : > "$here/done"; : > "$lock"; kill -9 $$; };; esac`,
      )
      const sha = await points.snapshot('before')
      expect(await points.read(sha, 'a.ts')).toBe('old\n')
      expect(existsSync(lock)).toBe(false)
    })

    test('that the killed one had started keeps its lock until it is done', async () => {
      const root = project('wrapper', { 'a.ts': 'old\n' })
      // As Git for Windows does it: `git` starts the real git, and only the first is killed.
      const { points, bin } = scripted(
        'wrapper',
        root,
        `case "$*" in *" add "*)
          if [ ! -e "$here/started" ]; then
            : > "$here/started"
            { : > "$lock"; sleep 0.4; [ -e "$lock" ] && echo held >> "$here/log"; } &
            kill -9 $$
          fi
          echo add >> "$here/log";; esac`,
      )
      const sha = await points.snapshot('before')
      expect(await points.read(sha, 'a.ts')).toBe('old\n')
      // Nothing touched the lock, or the index, while the first was at work.
      expect(get(bin, 'log')?.split('\n')[0]).toBe('held')
    })

    // As when the weekly `gc` beside it removes the folder git is about to write to.
    test('a snapshot whose tree or commit can’t be stored at first is still taken', async () => {
      const root = project('stored', { 'a.ts': 'old\n' })
      const { points, bin } = scripted(
        'stored',
        root,
        `for each in write-tree commit-tree; do case " $* " in *" $each "*)
          echo "$each" >> "$here/log"
          if [ "$(grep -c "$each" "$here/log")" -lt 3 ] || [ -e "$here/full" ]; then
            echo 'error: unable to create temporary file: Invalid argument' >&2; exit 128
          fi;; esac; done`,
      )
      const sha = await points.snapshot('the message')
      expect(await points.read(sha, 'a.ts')).toBe('old\n')
      const dir = `--git-dir=${join(store, shadowRepoName(root))}`
      expect(git(root, dir, 'log', '-1', '--format=%s', sha)).toBe('the message')
      expect(git(root, dir, 'for-each-ref', '--format=%(objectname)')).toBe(sha)
      // One that lasts is reported, not tried forever.
      writeFileSync(join(bin, 'full'), '')
      writeFileSync(join(bin, 'log'), '')
      await expect(points.snapshot('later')).rejects.toThrow('git write-tree failed: error: unable')
      expect(get(bin, 'log')?.trim().split('\n')).toHaveLength(3)
    })

    test('that Gui itself ended may still be at work: its lock stays', async () => {
      const root = project('ended', { 'a.ts': 'old\n' })
      const { points, lock, bin } = scripted(
        'ended',
        root,
        `case "$*" in *" add "*) if [ ! -e "$here/started" ]; then
          : > "$here/started"; : > "$lock"; exec head -c 70000000 /dev/zero >&2
        fi;; esac`,
      )
      await expect(points.snapshot('before')).rejects.toThrow('index.lock')
      expect(existsSync(join(bin, 'started'))).toBe(true)
      expect(existsSync(lock)).toBe(true)
      // Opening the project again clears it, as ever.
      expect(await new Checkpoints(root, store, env).snapshot('reopened')).toMatch(/^[0-9a-f]{40}$/)
    })
  })
})

describe.skipIf(!gitRuns)('atomic canvas manifest temps', () => {
  test('snapshots ignore canvas.json.*.tmp so undo/redo never treats them as external edits', async () => {
    const root = project('canvas-tmp', { 'canvas.json': '{"version":1,"frames":[]}\n' })
    const points = new Checkpoints(root, store, env)
    const before = await points.snapshot('before')
    put(root, 'canvas.json.d47beebf0446.tmp', '{"version":1,"frames":[{"id":"one"}]}\n')
    const after = await points.snapshot('after')
    expect(recorded(root, after)).toEqual(['canvas.json'])
    expect(await points.diff(before, after)).toEqual([])
  })
})

describe.skipIf(!gitRuns)('what is stored while the first message is typed', () => {
  const files = (count: number) =>
    Object.fromEntries(Array.from({ length: count }, (_, i) => [`src/f${i}.ts`, `file ${i}\n`]))
  const gitDir = (root: string) => join(store, shadowRepoName(root))
  const inStore = (root: string, ...args: string[]) =>
    git(root, `--git-dir=${gitDir(root)}`, ...args)
  /** Every object the store has, whether or not anything refers to it: its type and contents. */
  const objects = (root: string) =>
    inStore(root, 'cat-file', '--batch-all-objects', '--batch-check=%(objecttype) %(objectname)')
      .split('\n')
      .filter(Boolean)
      .map((line) => line.split(' '))
      .map(([type, sha]) => ({ type, text: inStore(root, 'cat-file', '-p', sha) }))
  const loose = (root: string) => Number(inStore(root, 'count-objects').split(' ')[0])
  const early = (root: string) => new Checkpoints(root, store, env).storeEarly()

  /** The first snapshot says the same as one in a store where nothing was done early. */
  async function sameAsWithout(points: Checkpoints, root: string) {
    const without = join(base, 'without-early')
    const said = async (some: Checkpoints, dir: string) => {
      const sha = await some.snapshot('first')
      const at = `--git-dir=${join(dir, shadowRepoName(root))}`
      return git(root, at, 'log', '-1', '--format=%T %B', sha)
    }
    const expected = await said(new Checkpoints(root, without, env), without)
    expect(await said(points, store)).toBe(expected)
  }

  const COUNT = `for each in init config ls-files status check-attr fast-import add write-tree commit-tree update-ref for-each-ref gc; do
    case " $* " in *" $each "*) echo "$each" >> "$here/calls"; break;; esac; done`
  /** What git was asked to do, a word for each call, since the last time. */
  const calls = (bin: string) => {
    const log = (get(bin, 'calls') ?? '').split('\n').filter(Boolean)
    rmSync(join(bin, 'calls'), { force: true })
    return log
  }

  test('is contents alone: no index, no version, nothing a snapshot leaves out', async () => {
    const root = project('early', { ...files(3), '.gitignore': 'mine.txt\nprivate/\n' })
    put(root, 'mine.txt', 'ignored-text')
    put(root, 'private/a.txt', 'ignored-text')
    for (const name of ['.env', 'src/.env.local', 'key.pem', 'sub/id_rsa'])
      put(root, name, 'secret-text')
    put(root, 'src/big.txt', 'large-text')
    truncateSync(join(root, 'src/big.txt'), MAX_CHECKPOINT_FILE_BYTES + 1)
    ownRepo(project('early/own', { 'x.ts': 'nested-text' }))
    ownRepo(root)
    git(project('early/no-commit', { 'y.ts': 'nested-text' }), 'init', '--quiet')
    const before = fingerprint(root)
    const points = new Checkpoints(root, store, env)
    await points.storeEarly()
    expect(fingerprint(root)).toBe(before)
    expect(existsSync(join(gitDir(root), 'index'))).toBe(false)
    expect(inStore(root, 'for-each-ref')).toBe('')
    expect(readdirSync(join(gitDir(root), 'refs/heads'))).toEqual([])
    const all = objects(root)
    expect(all.some(({ text }) => text === 'file 1')).toBe(true)
    // Their names are in no folder's list either.
    const left =
      /(ignored|secret|large|nested)-text|mine\.txt|private|\.env|key\.pem|id_rsa|big\.txt/
    expect(
      all.filter(({ type, text }) => text !== 'mine.txt\nprivate/' && left.test(`${type} ${text}`)),
    ).toEqual([])
    await sameAsWithout(points, root)
  })

  test('is what git records, lists of folders and all', async () => {
    const root = project('early-same', {
      ...files(3),
      'deep/er/empty.ts': '',
      "deep/it's ü.ts": 'q\n',
    })
    if (process.platform !== 'win32') {
      put(root, 'deep/a "b"\\c.ts', 'q\n')
      put(root, 'deep/new\nline', 'n\n')
      put(root, 'deep/run.sh', '#!/bin/sh\n')
      chmodSync(join(root, 'deep/run.sh'), 0o755)
    }
    put(root, '.gitattributes', '* text=auto\n')
    put(root, 'deep/dos.txt', 'one\r\ntwo\r\n')
    const points = new Checkpoints(root, store, env)
    await points.storeEarly()
    expect(loose(root)).toBe(0)
    const sha = await points.snapshot('first')
    // The commit alone: `add` and `write-tree` had nothing to write.
    expect(loose(root)).toBe(1)
    expect(await points.read(sha, 'deep/dos.txt')).toBe('one\ntwo\n')
  })

  test('decides nothing: whatever changes before the message is recorded as it is then', async () => {
    const root = project('early-since', { ...files(5), 'lib/a.md': 'a\r\n', 'lib/b.md': 'b\n' })
    put(root, 'lib/.gitignore', 'b.md\n')
    ownRepo(join(root, 'lib'))
    const points = new Checkpoints(root, store, env)
    await points.storeEarly()
    put(root, 'src/f0.ts', 'edited\n')
    put(root, 'src/f1.ts', null)
    renameSync(join(root, 'src/f2.ts'), join(root, 'moved.ts'))
    truncateSync(join(root, 'src/f3.ts'), MAX_CHECKPOINT_FILE_BYTES + 1)
    put(root, '.gitignore', 'f4.ts\n')
    put(root, '.gitattributes', '* text=auto\n')
    put(root, 'lib/.gitignore', null)
    rmSync(join(root, 'lib/.git'), { recursive: true })
    ownRepo(join(root, 'src'))
    await sameAsWithout(points, root)
  })

  test.skipIf(process.platform === 'win32')('leaves its own snapshot little to do', async () => {
    const root = project('early-calls', files(3))
    const { points, bin } = scripted('early-calls', root, COUNT)
    await points.storeEarly()
    const first = ['init', ...Array(5).fill('config'), 'status', 'check-attr', 'fast-import']
    expect(calls(bin)).toEqual(first)
    const rest = ['ls-files', 'status', 'add', 'write-tree', 'commit-tree', 'update-ref']
    // Sent before it's over, a message has its turn after.
    const many = project('early-queue', files(120))
    const queued = scripted('early-queue', many, COUNT)
    void queued.points.storeEarly()
    await queued.points.snapshot('first')
    expect(calls(queued.bin)).toEqual([...first, ...rest])
    // Unless many files change meanwhile, here just after they were read: those are packed again.
    const switched = project('early-switched', files(120))
    const again = scripted(
      'early-switched',
      switched,
      `${COUNT}; case " $* " in *" fast-import "*) cat > "$here/in"
        [ -e "$here/did" ] || for each in "${switched}"/src/*; do echo more >> "$each"; done
        : > "$here/did"; exec "$real" "$@" < "$here/in";; esac`,
    )
    await again.points.storeEarly()
    calls(again.bin)
    await again.points.snapshot('first')
    expect(calls(again.bin)).toContain('fast-import')
    // From then on many new files are packed as ever.
    for (let i = 0; i < 120; i++) put(many, `new/${i}`, `new ${i}\n`)
    await queued.points.snapshot('second')
    expect(calls(queued.bin)).toContain('fast-import')
  })

  test.skipIf(process.platform === 'win32')(
    'is stored once for many chats, and not in a project that has versions',
    async () => {
      const root = project('early-once', files(3))
      const { points, bin } = scripted('early-once', root, COUNT)
      const chat = () => new Checkpoints(root, store, { ...env, PATH: `${bin}:${env.PATH}` })
      await Promise.all(Array.from({ length: 10 }, () => chat().storeEarly()))
      expect(calls(bin).filter((each) => each === 'status')).toHaveLength(1)
      await points.snapshot('first')
      calls(bin)
      await Promise.all([points.storeEarly(), chat().storeEarly()])
      expect(calls(bin)).toEqual([])
    },
  )

  // What of git's input arrives before Gui is killed: a file's contents, the folders' names, all
  // but the last word.
  for (const [where, bytes] of [
    ['a file', '100'],
    ['the lists', '$(($(wc -c < "$here/in") - 60))'],
    ['the last word', '$(($(wc -c < "$here/in") - 5))'],
  ]) {
    test.skipIf(process.platform === 'win32')(
      `cut short at ${where}, it leaves no harm`,
      async () => {
        const root = project(`early-cut-${bytes.length}`, files(120))
        const { bin } = scripted(
          `early-cut-${bytes.length}`,
          root,
          `case " $* " in *" fast-import "*) cat > "$here/in"
          head -c ${bytes} "$here/in" | "$real" "$@"; exit 0;; esac`,
        )
        const cut = { ...env, PATH: `${bin}:${env.PATH}` }
        await new Checkpoints(root, store, cut).storeEarly()
        expect(inStore(root, 'for-each-ref')).toBe('')
        const crashes = () => readdirSync(gitDir(root)).filter((name) => name.includes('crash'))
        expect(crashes()).toHaveLength(1)
        const points = new Checkpoints(root, store, env, { referenced: async () => new Set() })
        await sameAsWithout(points, root)
        for (let i = 0; i < 400 && crashes().length > 0; i++) await sleep(25)
        expect(crashes()).toEqual([])
      },
    )
  }

  test.skipIf(process.platform === 'win32')(
    'when it fails nobody hears of it, and the snapshot stores them itself',
    async () => {
      const root = project('early-failing', files(120))
      const { points, bin } = scripted(
        'early-failing',
        root,
        `${COUNT}; case " $* " in *" fast-import "*) [ -e "$here/works" ] || exit 128;; esac`,
      )
      const said = spyOn(console, 'error').mockImplementation(() => {})
      await points.storeEarly()
      said.mockRestore()
      writeFileSync(join(bin, 'works'), '')
      calls(bin)
      await points.snapshot('first')
      expect(calls(bin)).toContain('fast-import')
      // Nor when there's no project any more.
      await early(join(base, 'early-nowhere'))
    },
  )

  test('cleared or tidied away before the message, it is not missed', async () => {
    const root = project('early-gone', files(120))
    const points = new Checkpoints(root, store, env)
    await points.storeEarly()
    inStore(root, 'gc', '--quiet', '--prune=now')
    expect(objects(root)).toEqual([])
    await sameAsWithout(points, root)
    const other = project('early-cleared', files(120))
    await early(other)
    rmSync(gitDir(other), { recursive: true })
    // It's packed again, not stored file by file.
    await new Checkpoints(other, store, env).snapshot('first')
    expect(loose(other)).toBeLessThan(10)
    // Cleared after it, the next message's files are stored early again.
    rmSync(gitDir(other), { recursive: true })
    await early(other)
    expect(objects(other).some(({ text }) => text === 'file 1')).toBe(true)
  })

  test('undo, redo and tidying up queued behind it do as ever', async () => {
    const root = project('early-undo', { ...files(3), 'a.ts': 'old\n' })
    const kept = new Set<string>()
    let asked = 0
    const referenced = async () => {
      asked++
      return kept
    }
    const points = new Checkpoints(root, store, env, { referenced })
    await points.storeEarly()
    await sleep(100)
    // Tidying up is left to the first snapshot.
    expect(asked).toBe(0)
    void points.storeEarly()
    const before = await points.snapshot('before')
    put(root, 'a.ts', 'new\n')
    const after = await points.snapshot('after')
    kept.add(before).add(after)
    void points.storeEarly()
    await points.restore(before, ['a.ts'], { since: after })
    expect(get(root, 'a.ts')).toBe('old\n')
    void points.storeEarly()
    await points.restore(after, ['a.ts'], { since: before })
    expect(get(root, 'a.ts')).toBe('new\n')
    const pruned = join(store, `${shadowRepoName(root)}.pruned`)
    for (let i = 0; i < 400 && !existsSync(pruned); i++) await sleep(25)
    // Only versions, each with what it was taken for: never the commit that listed the folders.
    const refs = inStore(root, 'for-each-ref', '--format=%(refname) %(subject)').split('\n')
    expect(refs).toContain(`refs/gui/checkpoints/${before} before`)
    expect(refs).toContain(`refs/gui/checkpoints/${after} after`)
    expect(refs.filter((ref) => !/^refs\/gui\/checkpoints\/\w+ \w/.test(ref))).toEqual([])
  })

  test('it does not start while a pull is at work, nor stop one from starting', async () => {
    const root = project('early-pull/app', files(3))
    const release = holdCheckout(join(base, 'early-pull'))
    await early(root)
    expect(existsSync(gitDir(root))).toBe(false)
    release?.()
    const storing = early(root)
    while (!existsSync(gitDir(root))) await sleep(1)
    const pull = holdCheckout(join(base, 'early-pull'))
    expect(pull).not.toBeNull()
    await storing
    pull?.()
    expect(objects(root).some(({ text }) => text === 'file 1')).toBe(true)
  })

  test.skipIf(process.platform === 'win32')(
    'takes nothing from a file that became another since it was listed',
    async () => {
      const root = project('early-swapped', { ...files(3), '.env': 'secret-text\n' })
      const { points } = scripted(
        'early-swapped',
        root,
        `case " $* " in *" check-attr "*)
          ln -sf ../.env src/f0.ts; dd if=/dev/zero of=src/f1.ts bs=1024 count=40 2>/dev/null;;
        esac`,
      )
      await points.storeEarly()
      const all = objects(root)
      expect(all.some(({ text }) => text === 'file 2')).toBe(true)
      expect(
        all.filter(({ text }) => /secret-text|f[01]\.ts/.test(text) || text.length > 9000),
      ).toEqual([])
      await sameAsWithout(points, root)
    },
  )
})
