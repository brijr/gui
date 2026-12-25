import { createHash } from 'node:crypto'
import { type Dirent, realpathSync, type Stats } from 'node:fs'
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  rm,
  rmdir,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path'
import { MAX_CHECKPOINT_FILE_BYTES } from '../shared/bounded'
import { IS_WINDOWS } from '../shared/platform'
import { developerTools } from './developer-tools'
import { findGit } from './executables'
import { endInput, execFile } from './process'
import { mayHoldSecrets } from './secret-files'

export interface FileChange {
  path: string // POSIX path relative to project root
  status: 'added' | 'modified' | 'deleted'
  additions: number
  deletions: number
}

interface Repo {
  root: string // realpath of the project root (git work tree)
  gitDir: string // shadow git dir
}

interface LineCounts {
  additions: number
  deletions: number
}

const EXCLUDES = [
  'node_modules/',
  '.git/',
  '.next/',
  '.turbo/',
  '.vercel/',
  '.svelte-kit/',
  '.nuxt/',
  '.output/',
  'dist/',
  'build/',
  'out/',
  'coverage/',
  '.cache/',
  '.parcel-cache/',
  '*.log',
  '.DS_Store',
  // Never copy secrets into the shadow repo, even if the project doesn't ignore them. A
  // project's own .gitignore outranks this file (`!.env` would bring it back), so snapshots
  // also leave out whatever `mayHoldSecrets` matches; these only save looking.
  '.env',
  '.env.*',
  '!.env.example',
  '*.pem',
  '*.key',
  '*.p12',
  '.ssh/',
  '.aws/',
  '.npmrc',
]

// Inherited vars that would point git at a repo other than the shadow one.
const STRIPPED_ENV = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
]

const MAX_BUFFER = 64 * 1024 * 1024
const PATH_CHUNK = 200
const SHA_RE = /^[0-9a-f]{4,64}$/i
/**
 * Bigger new or changed files aren't kept: a video or database rewritten every turn would
 * add its whole size to the store each time. Undo leaves them as they are.
 */
const MAX_FILE_BYTES = MAX_CHECKPOINT_FILE_BYTES
/** From this many new or changed files, a snapshot stores their contents in one pack (`pack`). */
const PACK_FROM_FILES = 100
/** Bigger files aren't: reading them twice would take longer than making a file for each. */
const PACK_FILE_BYTES = 32 * 1024
/** How often `add` is run again when nothing explains why it failed. */
const ADD_RETRIES = 2
/**
 * Starts the line of a checkpoint's message that names what the project had but the checkpoint
 * doesn't hold (`LeftOut`). Only there when something was left out.
 */
const LEFT_OUT = 'gui-left-out: '
/** How git lists a folder with a repository of its own: a link to its commit, not its files. */
const LINK = '160000 '
/** Each checkpoint is a commit of its own under this prefix, so one nothing needs can go. */
const KEEP_REF = 'refs/gui/checkpoints/'
/** How often a project's store is pruned, at most. */
const PRUNE_EVERY_MS = 7 * 24 * 60 * 60 * 1000
/** A checkpoint this new is kept even unreferenced: its chat may not have been saved yet. */
const PRUNE_GRACE_S = 24 * 60 * 60

/** Name of a project's shadow repo inside the checkpoint store, from its real path. */
export function shadowRepoName(realRoot: string) {
  return `${createHash('sha1').update(realRoot).digest('hex').slice(0, 16)}.git`
}

/**
 * Git calls queued per project, shared by every Checkpoints on it: two tabs on one folder
 * (a monorepo's apps, say) use the same shadow repo, and git can't run two commits at once.
 * Keyed by real path, so a folder opened through a symlink shares its queue too.
 */
const queues = new Map<string, Promise<unknown>>()
/** Per project, the turn that holds it and those waiting; see `turnSlot`. */
const turnSlots = new Map<string, Promise<void>>()

/** What a snapshot had to leave out, though git would record it. Files named like secrets aren't in it. */
interface LeftOut {
  /** Files and folders whose contents at that moment aren't known */
  paths: string[]
  /** Folders whose ignore rules couldn't be read, so files new in them weren't recorded */
  unlisted: string[]
}

/** A turn an undo takes back: the checkpoint from before it, and the files it changed. */
export interface UndoneTurn {
  before: string
  paths: string[]
}

/** What a restore knows besides the checkpoint it goes back to. */
export interface RestoreOptions {
  /** The checkpoint with the files as Gui last left them; what differs from it is the user's */
  since?: string
  /**
   * For an undo, the turns it takes back, oldest first. Each file goes back to how it was
   * before the first of them that changed it.
   */
  undo?: UndoneTurn[]
  /** For a redo, the turns whose undo it reverses, oldest first */
  redo?: UndoneTurn[]
}

/** Something a restore left as it was on disk, for the chat to say. */
export interface LeftAlone {
  /** The file, or the outermost folder left whole */
  name: string
  /**
   * `repository`: a folder with a git repository of its own (`nested`). `unrecorded`: no
   * checkpoint holds what is, or was, there. `added`: files put there since are in the way.
   */
  why: 'repository' | 'unrecorded' | 'added'
  /** Which of the files asked for that goes for */
  files: string[]
}

/** A file as a checkpoint or the index records it. */
interface Entry {
  mode: string
  blob: string
}

/** What stands where a file goes. */
type OnDisk =
  | { kind: 'nothing' | 'folder' | 'closed' | 'behind-link' }
  /**
   * Not this file, but `file`, which has to go first: one where a folder above this path would
   * be, or one whose name differs in case alone, on a disk that takes the two for the same.
   */
  | { kind: 'taken'; file: string }
  | { kind: 'file' | 'link'; info: Stats }

/** What a restore does with each file it was asked for; one that's in none is right already. */
interface Plan {
  /** Files to put back, each with the checkpoint to take it from */
  write: Map<string, string>
  remove: Set<string>
  left: Map<string, Omit<LeftAlone, 'files'>>
  /** Files to drop from the index: no longer the project's to record once this is done */
  forget: Set<string>
}

interface GitOptions {
  /** Run against the project's files (the default), the shadow repo alone, or other files */
  workTree?: boolean | string
  /** Paths are taken as written (the default); off for Gui's own pathspec magic */
  literal?: boolean
  /** Written to git's stdin */
  input?: string | AsyncIterable<Buffer>
  /** Another repository to read from instead of the shadow one: a nested one's `.git` */
  gitDir?: string
  /** Collects what git warned about in a call that went well */
  warnings?: string[]
}

export interface CheckpointOptions {
  /**
   * Every checkpoint the project's saved chats still refer to, for pruning the rest; null
   * when that can't be known (an unreadable chat), which skips pruning.
   */
  referenced?: () => Promise<Set<string> | null>
  /**
   * Folders (relative to the project) a restore never removes, even left empty: a canvas's
   * `frames/`, which undoing its first turn would otherwise take away with the turn's pages.
   */
  keepDirs?: string[]
}

export class Checkpoints {
  private readonly projectRoot: string
  private readonly key: string
  private readonly storeDir: string
  /** Git's environment; a project may open before the shell's is read (shell-env.ts). */
  private readonly env: Promise<NodeJS.ProcessEnv>
  private readonly options: CheckpointOptions
  private repo: Repo | null = null
  private gitBin: string | null = null

  constructor(
    projectRoot: string,
    storeDir: string,
    env: NodeJS.ProcessEnv | Promise<NodeJS.ProcessEnv> = process.env,
    options: CheckpointOptions = {},
  ) {
    this.projectRoot = resolve(projectRoot)
    this.key = realpathOr(this.projectRoot)
    this.storeDir = resolve(storeDir)
    this.env = Promise.resolve(env).then(gitEnv)
    this.options = options
  }

  init(): Promise<void> {
    return this.enqueue(async () => {
      await this.setup()
    })
  }

  snapshot(message: string): Promise<string> {
    return this.enqueue(async () => {
      const repo = await this.ready()
      // First, because `leftOut` can't list a project with a link behind a symlink.
      const links = await this.links(repo)
      const { secrets, large, small, noCommit, linkedDirs, closed, unlisted } =
        await this.leftOut(repo)
      const out = [...secrets, ...large, ...noCommit, ...linkedDirs, ...closed]
      const known = [...out, ...links.keys()]
      const unreadable = [...closed]
      // Not when some may be files the project ignores (see below).
      if (unlisted.length === 0) await this.pack(repo, small)
      if (!unlisted.includes('.')) {
        unreadable.push(...(await this.add(repo, ['-A'], ['.'], [...known, ...unlisted])))
      }
      // Without its ignore rules, a file that's new in such a folder may be one the project
      // ignores: only what is recorded already goes on.
      if (unlisted.length > 0) {
        unreadable.push(...(await this.add(repo, ['-u'], unlisted, [...known, ...unreadable])))
      }
      unreadable.push(...(await this.updateLinks(repo, links, linkedDirs, out)))
      // Kept by an older Gui, before the project stopped ignoring them, or behind a Windows
      // directory junction: drop them from the shadow index without touching the working tree.
      for (const batch of chunk([...secrets, ...linkedDirs])) {
        await this.git(repo, [
          'rm',
          '-f',
          '--cached',
          '-r',
          '--quiet',
          '--ignore-unmatch',
          '--',
          ...batch,
        ])
      }
      const tree = (await this.git(repo, ['write-tree'])).trim()
      const left: LeftOut = {
        paths: [...new Set([...large, ...noCommit, ...unreadable])],
        unlisted,
      }
      const note =
        left.paths.length + left.unlisted.length > 0
          ? `\n\n${LEFT_OUT}${JSON.stringify(left)}\n`
          : ''
      const commit = ['commit-tree', tree, '-F', '-']
      const sha = (await this.git(repo, commit, { input: `${message}${note}` })).trim()
      assertSha(sha)
      await this.git(repo, ['update-ref', `${KEEP_REF}${sha}`, sha], { workTree: false })
      return sha
    })
  }

  /**
   * Waits for any other tab's turn on this folder to end, so each turn's checkpoints hold only
   * its own changes: two agents writing at once would each be credited (and undone) with the
   * other's. `ready` settles when this turn may go on; call `release` when it's over, whether
   * it went on or not.
   */
  turnSlot(): { ready: Promise<void>; release: () => void } {
    const previous = turnSlots.get(this.key) ?? Promise.resolve()
    let release = () => {}
    const mine = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = previous.then(() => mine)
    turnSlots.set(this.key, tail)
    void tail.then(() => {
      if (turnSlots.get(this.key) === tail) turnSlots.delete(this.key)
    })
    return { ready: previous, release }
  }

  diff(from: string, to: string): Promise<FileChange[]> {
    return this.enqueue(async () => {
      assertSha(from)
      assertSha(to)
      const repo = await this.ready()
      const base = ['diff', '--no-renames', '--no-color', '--no-ext-diff', '--no-textconv', '-z']
      const [nameStatus, numstat] = await Promise.all([
        this.git(repo, [...base, '--name-status', from, to, '--']),
        this.git(repo, [...base, '--numstat', from, to, '--']),
      ])
      const counts = parseNumstat(numstat)
      return parseNameStatus(nameStatus).map(({ path, status }) => ({
        path,
        status,
        ...(counts.get(path) ?? { additions: 0, deletions: 0 }),
      }))
    })
  }

  /** Of `paths`, the ones whose contents differ between checkpoints `from` and `to`. */
  changedAmong(from: string, to: string, paths: string[]): Promise<string[]> {
    return this.enqueue(async () => {
      assertSha(from)
      assertSha(to)
      const repo = await this.ready()
      const files = new Set(paths.map((path) => toRepoPath(repo.root, path)))
      const changed: string[] = []
      for (const batch of chunk([...files])) {
        const args = ['diff', '--no-renames', '--name-only', '-z', from, to, '--', ...batch]
        changed.push(...splitNul(await this.git(repo, args)))
      }
      // For a path that is a folder in either, git lists what is in it.
      return changed.filter((file) => files.has(file))
    })
  }

  /**
   * Whether every sha is still a commit in the shadow repo; the user may have deleted
   * its folder. Callers check before acting on old checkpoints.
   */
  hasCommits(shas: string[]): Promise<boolean> {
    return this.enqueue(async () => {
      for (const sha of shas) assertSha(sha)
      try {
        const repo = await this.ready()
        for (const batch of chunk([...new Set(shas)])) {
          const revs = batch.map((sha) => `${sha}^{commit}`)
          await this.git(repo, ['rev-list', '--quiet', '--no-walk', ...revs, '--'], {
            workTree: false,
          })
        }
        return true
      } catch {
        return false
      }
    })
  }

  /** Each checkpoint's tree, so snapshots of identical files compare equal. */
  trees(shas: string[]): Promise<Map<string, string>> {
    return this.enqueue(async () => {
      for (const sha of shas) assertSha(sha)
      const repo = await this.ready()
      const trees = new Map<string, string>()
      for (const batch of chunk([...new Set(shas)])) {
        const revs = batch.map((sha) => `${sha}^{tree}`)
        const out = await this.git(repo, ['rev-parse', ...revs], { workTree: false })
        const lines = out.split('\n').filter(Boolean)
        batch.forEach((sha, index) => {
          const tree = lines[index]
          if (tree) trees.set(sha, tree)
        })
      }
      return trees
    })
  }

  /** A file's contents at checkpoint `sha`; null when it wasn't there. */
  read(sha: string, path: string): Promise<string | null> {
    return this.enqueue(async () => {
      assertSha(sha)
      const repo = await this.ready()
      const file = toRepoPath(repo.root, path)
      return this.git(repo, ['cat-file', 'blob', `${sha}:${file}`], { workTree: false }).catch(
        () => null,
      )
    })
  }

  /**
   * Puts `paths` back as checkpoint `sha` has them (for an undo, see `RestoreOptions.undo`),
   * all but what it would lose something by touching: see `plan`. Returns what it left alone,
   * for the caller to name.
   */
  restore(sha: string, paths: string[], options: RestoreOptions = {}): Promise<LeftAlone[]> {
    return this.enqueue(async () => {
      assertSha(sha)
      const repo = await this.ready()
      const { write, remove, left, forget } = await this.plan(repo, sha, paths, options)
      const keep = new Set((this.options.keepDirs ?? []).map((dir) => resolve(repo.root, dir)))

      // Delete first so a path that flipped between file and directory can be checked out.
      // Remove shallowest paths first so a link that is itself being removed goes before its children.
      const removals = [...remove].sort((a, b) => a.split('/').length - b.split('/').length)
      for (const file of removals) {
        await removeFile(repo.root, file, keep)
      }
      // Clear any symlink or Windows directory junction along each restored path before
      // `git checkout`, because Git for Windows follows NTFS junctions instead of unlinking them.
      for (const file of write.keys()) {
        await clearLinksAlongPath(repo.root, file)
      }
      for (const [source, files] of groupBy(write.keys(), (file) => write.get(file) ?? sha)) {
        for (const batch of chunk(files)) {
          await this.git(repo, ['checkout', source, '--', ...batch])
        }
      }
      for (const batch of chunk([...forget])) {
        await this.git(repo, ['update-index', '--force-remove', '--', ...batch])
      }
      const named = new Map<string, LeftAlone>()
      for (const [file, { name, why }] of left) {
        const each = named.get(`${why} ${name}`) ?? { name, why, files: [] }
        named.set(`${why} ${name}`, each)
        if (!write.has(file) && !remove.has(file)) each.files.push(file)
      }
      return [...named.values()].sort((a, b) => (a.name < b.name ? -1 : 1))
    })
  }

  /** Of `paths`, the ones `restore` with the same arguments wouldn't change. */
  leftAlone(sha: string, paths: string[], options: RestoreOptions = {}): Promise<string[]> {
    return this.enqueue(async () => {
      assertSha(sha)
      const repo = await this.ready()
      const { write, remove } = await this.plan(repo, sha, paths, options)
      return paths.filter((path) => {
        const file = toRepoPath(repo.root, path)
        return !write.has(file) && !remove.has(file)
      })
    })
  }

  /**
   * What putting `paths` back takes. Nothing is overwritten or deleted that no checkpoint
   * holds, so these stay as they are:
   *
   * - what is in a folder with a git repository of its own (`nested`);
   * - a file whose contents now aren't the last snapshot's: too large to record, unreadable,
   *   ignored, or changed a moment ago;
   * - a file the checkpoint can't speak for (`unknownAt`): it was there and wasn't recorded, so
   *   its absence from the checkpoint doesn't mean that the turn made it;
   * - a folder that stands where a file goes (or a file where a folder goes), when something in
   *   it isn't the turn's own work, left as the turn left it.
   *
   * The caller takes a snapshot first: the index is the project as it is now.
   */
  private async plan(
    repo: Repo,
    sha: string,
    paths: string[],
    { since, undo = [], redo = [] }: RestoreOptions,
  ): Promise<Plan> {
    const plan: Plan = { write: new Map(), remove: new Set(), left: new Map(), forget: new Set() }
    const { write, remove, left } = plan
    const leave = (file: string, name: string, why: LeftAlone['why']) => {
      write.delete(file)
      remove.delete(file)
      left.set(file, { name, why })
    }

    // The checkpoints that may say how each file should be, the first that can wins.
    const sources = new Map<string, string[]>()
    for (const path of paths) sources.set(toRepoPath(repo.root, path), [])
    for (const { before, paths: changed } of undo) {
      for (const path of changed) sources.get(toRepoPath(repo.root, path))?.push(before)
    }
    for (const from of sources.values()) if (from.length === 0) from.push(sha)
    for (const [source, files] of groupBy(
      sources.keys(),
      (file) => sources.get(file)?.[0] ?? sha,
    )) {
      assertSha(source)
      for (const [file, folder] of await this.nested(repo, [sha, source], files)) {
        leave(file, folder, 'repository')
      }
    }
    const files = [...sources.keys()].filter((file) => !left.has(file))
    if (files.length === 0) return plan

    const index = await this.entries(repo, null, files)
    const disk = new Map<string, OnDisk>()
    await inBatches(files, async (file) => {
      disk.set(file, await onDisk(repo.root, file, index.has(file)))
    })

    const wanted = new Map<string, { source: string; entry: Entry | null }>()
    const unknown = new Map<string, string>()
    const known = new Set<string>()
    for (let i = 0, open = files; open.length > 0; i++) {
      const next: string[] = []
      for (const [source, group] of groupBy(open, (file) => sources.get(file)?.[i] ?? sha)) {
        const entries = await this.entries(repo, source, group)
        const isLast = (file: string) => i + 1 >= (sources.get(file)?.length ?? 0)
        // Neither there now nor later: nothing to be unsure about.
        const matters = group.filter(
          (file) => entries.has(file) || !isLast(file) || disk.get(file)?.kind !== 'nothing',
        )
        const unsure = await this.unknownAt(repo, source, matters, entries, {
          index,
          disk,
          undoing: undo.length > 0,
        })
        for (const file of group) {
          if (entries.has(file)) known.add(file)
          const name = unsure.get(file)
          if (name === undefined) {
            wanted.set(file, { source, entry: entries.get(file) ?? null })
            continue
          }
          if (!unknown.has(file)) {
            unknown.set(file, name)
            if (undo.length > 0 && !entries.has(file)) plan.forget.add(file)
          }
          if (!isLast(file)) next.push(file)
        }
      }
      open = next
    }
    for (const [file, name] of unknown) {
      // Nothing to say about one that isn't there, unless a checkpoint knows that it was.
      if (disk.get(file)?.kind !== 'nothing' || known.has(file)) leave(file, name, 'unrecorded')
    }

    const modified = new Set<string>()
    for (const batch of chunk(files)) {
      const out = await this.git(repo, ['ls-files', '-z', '--modified', '--', ...batch])
      for (const file of splitNul(out)) modified.add(file)
    }
    const change = (file: string) => {
      const to = wanted.get(file)
      if (to?.entry) write.set(file, to.source)
      else remove.add(file)
    }
    const needs = new Map<string, string>()
    const folders: string[] = []
    const unrecorded: string[] = []
    await inBatches([...wanted], async ([file, { entry }]) => {
      const now = disk.get(file) ?? { kind: 'nothing' }
      if (now.kind === 'closed') leave(file, file, 'unrecorded')
      else if (now.kind === 'behind-link' || now.kind === 'link') change(file)
      else if (now.kind !== 'file') {
        if (!entry) return
        if (now.kind === 'folder') folders.push(file)
        if (now.kind === 'taken') needs.set(file, now.file)
        change(file)
      } else if (!index.has(file) || modified.has(file)) unrecorded.push(file)
      else if (sameEntry(index.get(file), entry)) return
      else if (IS_WINDOWS && (await inUse(join(repo.root, file)))) leave(file, file, 'unrecorded')
      else change(file)
    })

    // Not in the last snapshot as they are now: fine when they're right already, or when a
    // checkpoint of the turns has just that (an ignored file an undo put back, say).
    const asUndone = since ? [{ before: since, paths: files }] : []
    const hashes = new Map<string, string>()
    if (unrecorded.length > 0) {
      const small = unrecorded.filter((file) => {
        const now = disk.get(file)
        return now?.kind === 'file' && now.info.size <= MAX_FILE_BYTES
      })
      for (const [file, hash] of (await this.hashes(repo, small)) ?? []) hashes.set(file, hash)
      const versions = await this.versions(repo, unrecorded, [...undo, ...redo, ...asUndone])
      for (const file of unrecorded) {
        const hash = hashes.get(file)
        if (hash && hash === wanted.get(file)?.entry?.blob) continue
        if (hash && versions.has(`${hash} ${file}`)) change(file)
        else leave(file, file, 'unrecorded')
      }
    }

    // Between two of the turns, the user can have put a folder where the first had a file, or the
    // reverse. Only one of them can be there, and the later one is the user's.
    const order = undo.map(({ before }) => before)
    const turnOf = (file: string) => order.indexOf(write.get(file) ?? sha)
    for (const file of [...write.keys()]) {
      while (write.has(file)) {
        const above = within(file, write)
        if (above === null || above === file) break
        leave(turnOf(file) > turnOf(above) ? above : file, above, 'added')
      }
    }

    // A folder goes for a file only when all in it goes too, just as the turn (for a redo, the
    // undo) left it.
    const asLeft =
      folders.length > 0
        ? await this.versions(repo, [...remove], redo.length > 0 ? redo : asUndone)
        : new Set<string>()
    const going = (file: string) =>
      remove.has(file) && asLeft.has(`${hashes.get(file) ?? index.get(file)?.blob} ${file}`)
    for (const folder of folders) {
      if (await holdsOnly(repo.root, folder, going)) continue
      for (const file of [...write.keys(), ...remove]) {
        if (file === folder || file.startsWith(`${folder}/`)) leave(file, folder, 'added')
      }
    }
    for (const [file, inTheWay] of needs) {
      if (write.has(file) && !remove.has(inTheWay)) leave(file, inTheWay, 'added')
    }
    return plan
  }

  /**
   * The files among `files` that were in the project at checkpoint `sha` without it holding
   * them as they were, each with what to call it: the file, or the outermost folder it goes for.
   * Undoing a turn that made git stop ignoring a folder would otherwise delete all of it, since
   * the checkpoint before the turn knows nothing of the folder.
   *
   * The snapshot itself says what it left out (`LeftOut`). For an undo, that leaves the files
   * the project ignored then: the ones the checkpoint's own ignore files match, and, for rules
   * kept elsewhere (an ignore file that ignores itself, or the user's own), the ones that
   * haven't changed since before it was taken. Whether a turn made a file in an ignored folder
   * or found it there can't be told, so those count too.
   */
  private async unknownAt(
    repo: Repo,
    sha: string,
    files: string[],
    entries: Map<string, Entry>,
    now: { index: Map<string, Entry>; disk: Map<string, OnDisk>; undoing: boolean },
  ): Promise<Map<string, string>> {
    const unknown = new Map<string, string>()
    if (files.length === 0) return unknown
    const { left, at } = await this.about(repo, sha)
    const [paths, unlisted] = [new Set(left.paths), new Set(left.unlisted)]
    for (const file of files) {
      const name = within(file, paths)
      if (name) unknown.set(file, name)
      else if (!entries.has(file) && (unlisted.has('.') || within(file, unlisted))) {
        unknown.set(file, file)
      }
    }
    const absent = files.filter((file) => !entries.has(file) && !unknown.has(file))
    if (!now.undoing || absent.length === 0) return unknown
    for (const [file, name] of await this.ignoredAt(repo, sha, absent)) unknown.set(file, name)

    const older = absent.filter((file) => {
      const there = now.disk.get(file)
      return !unknown.has(file) && there?.kind === 'file' && there.info.ctimeMs < at
    })
    if (older.length === 0) return unknown
    // Moving a folder leaves its files' times as they were: those are the checkpoint's own.
    const tree = await this.entries(repo, sha, ['.'])
    const blobs = new Set([...tree.values()].map(({ blob }) => blob))
    const folders = new Set(ancestorDirs([...tree.keys()]))
    const names = new Set<string>()
    for (const file of older) {
      if (blobs.has(now.index.get(file)?.blob ?? '')) continue
      let name = file
      for (const folder of ancestorDirs([file])) {
        if (folders.has(folder)) break
        const info = await lstatOrNull(join(repo.root, folder))
        if (info && info.birthtimeMs < at) name = folder
      }
      names.add(name)
    }
    for (const file of absent) {
      const name = within(file, names)
      if (name && !unknown.has(file)) unknown.set(file, name)
    }
    return unknown
  }

  /** What checkpoint `sha` left out, and when it was taken (never later than it was, in ms). */
  private async about(repo: Repo, sha: string): Promise<{ left: LeftOut; at: number }> {
    const commit = await this.git(repo, ['cat-file', 'commit', sha], { workTree: false })
    const at = Number(/^committer .* (\d+) [+-]\d+$/m.exec(commit)?.[1] ?? 0) * 1000
    const note = commit.split('\n').findLast((line) => line.startsWith(LEFT_OUT))
    const left: LeftOut = note
      ? JSON.parse(note.slice(LEFT_OUT.length))
      : { paths: [], unlisted: [] }
    return { left, at }
  }

  /**
   * Which of `files` the project ignored at checkpoint `sha`, each with the outermost folder
   * that was (or itself). Git answers from ignore files on disk, so the checkpoint's are put in
   * an empty folder for it; Gui's own list and the user's apply as they do to a snapshot.
   */
  private async ignoredAt(repo: Repo, sha: string, files: string[]): Promise<Map<string, string>> {
    const folders = ancestorDirs(files)
    const places = new Set(['.gitignore', ...folders.map((folder) => `${folder}/.gitignore`)])
    const root = await mkdtemp(join(await realpath(tmpdir()), 'gui-ignored-'))
    try {
      const rules = new Map(
        [...(await this.entries(repo, sha, [...places]))].filter(
          ([file, { mode }]) => places.has(file) && mode.startsWith('100'),
        ),
      )
      for (const folder of folders) {
        // One of the files may be in a folder that was the ignore file then.
        if (!within(folder, rules)) await mkdir(join(root, folder), { recursive: true })
      }
      for (const [file, { blob }] of rules) {
        const text = await this.git(repo, ['cat-file', 'blob', blob], { workTree: false })
        await writeFile(join(root, file), text)
      }
      const args = ['check-ignore', '--no-index', '--verbose', '-z', '--stdin']
      // It takes no literal pathspecs; after "./", a name's own ":" isn't pathspec magic.
      const input = [...folders, ...files].map((path) => `./${path}`).join('\0')
      const options = { workTree: root, literal: false, input }
      const out = await this.git(repo, args, options).catch((error: Error) => {
        // How it says that none is.
        if (errorCode(error.cause) === '1') return ''
        throw error
      })
      // Four fields for each path a rule matches: the file and line it's on, the rule, the path.
      const fields = out.split('\0')
      const ignored = new Set<string>()
      for (let i = 0; i + 3 < fields.length; i += 4) {
        if (!fields[i + 2].startsWith('!')) ignored.add(fields[i + 3].slice(2))
      }
      return new Map(
        files.flatMap((file) => {
          const name = within(file, ignored)
          return name ? [[file, name]] : []
        }),
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }

  /** The versions of `files` that `turns` started from, as "blob path". */
  private async versions(repo: Repo, files: string[], turns: UndoneTurn[]): Promise<Set<string>> {
    const found = new Set<string>()
    for (const { before, paths } of turns) {
      const its = new Set(paths)
      const asked = files.filter((file) => its.has(file))
      for (const [file, { blob }] of await this.entries(repo, before, asked)) {
        found.add(`${blob} ${file}`)
      }
    }
    return found
  }

  /** The files among `files`, and in them, that checkpoint `sha` (null: the index) records. */
  private async entries(
    repo: Repo,
    sha: string | null,
    files: string[],
  ): Promise<Map<string, Entry>> {
    const found = new Map<string, Entry>()
    const command = sha ? ['ls-tree', '-r', '-z', sha] : ['ls-files', '--stage', '-z']
    for (const batch of chunk(files)) {
      for (const line of splitNul(await this.git(repo, [...command, '--', ...batch]))) {
        const tab = line.indexOf('\t')
        const fields = line.slice(0, tab).split(' ')
        // "mode type blob" from a tree, "mode blob stage" from the index.
        found.set(line.slice(tab + 1), { mode: fields[0], blob: fields[sha ? 2 : 1] })
      }
    }
    return found
  }

  /**
   * The paths among `files` that are in a folder with a git repository of its own, each with
   * that folder (the outermost). Git records such a folder as a link to its commit, never as
   * its files, so Gui has nothing to put back there and no business removing it: checking a
   * link out can delete a file standing in its place, and checking a file out over a
   * repository deletes the repository. A folder counts when a checkpoint in `shas` records it as
   * a link, when the last snapshot did (the index, where it stays a link even after its `.git`
   * is deleted), or when it holds a `.git` now, however it was recorded. A path that is itself
   * a folder now, with a repository somewhere in it, counts too: checking a file (or a
   * symlink) out there deletes the whole folder.
   */
  private async nested(repo: Repo, shas: string[], files: string[]): Promise<Map<string, string>> {
    // A path and each folder above it, outermost first: "a", "a/b", "a/b/c.ts".
    const upTo = (file: string) => {
      const chain = [file]
      while (posix.dirname(chain[0]) !== '.') chain.unshift(posix.dirname(chain[0]))
      return chain
    }
    const candidates = [...new Set(files.flatMap(upTo))]
    const repositories = new Set<string>()
    const index = (await this.git(repo, ['write-tree'])).trim()
    for (const batch of chunk(candidates)) {
      for (const tree of new Set([...shas, index])) {
        const out = await this.git(repo, ['ls-tree', '-z', tree, '--', ...batch])
        for (const entry of splitNul(out)) {
          if (entry.startsWith(LINK)) repositories.add(entry.slice(entry.indexOf('\t') + 1))
        }
      }
      const held = await Promise.all(
        batch.map((folder) =>
          lstat(join(repo.root, folder, '.git')).then(
            () => true,
            () => false,
          ),
        ),
      )
      batch.forEach((folder, i) => {
        if (held[i]) repositories.add(folder)
      })
    }
    const found = new Map<string, string>()
    for (const batch of chunk(files)) {
      const within = await Promise.all(batch.map((file) => repositoryIn(repo.root, file)))
      batch.forEach((file, i) => {
        const folder = upTo(file).find((each) => repositories.has(each)) ?? within[i]
        if (folder) found.set(file, folder)
      })
    }
    return found
  }

  /**
   * Stores the contents of `files` in the shadow repo as one pack, for the `add` that follows:
   * git doesn't write contents it already has. Otherwise `add` makes a new file for each, which
   * takes Windows 5 to 10 ms: half a minute or more for the first snapshot of 5,000 files.
   *
   * Nothing depends on this. `add` still reads every file and decides what is recorded, and a
   * file missing here, or stored here other than git records it, is one more that `add` writes.
   */
  private async pack(repo: Repo, files: string[]): Promise<void> {
    if (files.length < PACK_FROM_FILES) return
    try {
      // `-a` lists only the attributes a file has.
      const args = ['check-attr', '-z', '-a', '--stdin']
      const listed = (await this.git(repo, args, { input: files.join('\0') })).split('\0')
      const attributes = new Map<string, Map<string, string>>()
      for (let i = 0; i + 2 < listed.length; i += 3) {
        const its = attributes.get(listed[i]) ?? new Map<string, string>()
        attributes.set(listed[i], its.set(listed[i + 1], listed[i + 2]))
      }
      // Only git can say what these hold; a filter may be there to keep something out.
      const others = ['filter', 'ident', 'working-tree-encoding']
      const plain = files.filter((file) => !others.some((name) => attributes.get(file)?.has(name)))
      if (plain.length < PACK_FROM_FILES) return
      const settings = ['pack.compression=1', 'fastimport.unpackLimit=0']
      await this.git(
        repo,
        [...settings.flatMap((each) => ['-c', each]), 'fast-import', '--quiet', '--depth=0'],
        { workTree: false, input: blobs(repo.root, plain, attributes) },
      )
    } catch (error) {
      console.error('[gui] failed to store files in one pack', error)
      // What it wrote so far is of no use, and may be what filled the disk. A `gc` beside this
      // (`pruneIfDue`) that loses its unfinished pack here stops, and deletes nothing.
      const packs = join(repo.gitDir, 'objects', 'pack')
      for (const [dir, start] of [
        [packs, 'tmp_pack_'],
        [repo.gitDir, 'fast_import_crash_'],
      ]) {
        for (const name of await readdir(dir).catch(() => [])) {
          if (name.startsWith(start)) await rm(join(dir, name), { force: true }).catch(() => {})
        }
      }
    }
  }

  /**
   * Records `paths` as `git add` does with the options `how`, all but `excluded`, and returns
   * what it left out on top because it can't be read.
   *
   * Git stops at the first file it can't take in: one Gui may not read, or on Windows one
   * another program holds open (a database). That would cost the project its undo point, on
   * every turn, so those files are found and left out like a large one. Only once `add` has
   * failed, because looking takes a check of every changed file, and because no check made
   * beforehand would hold: a file can be locked, or gone, by the time git gets to it. When no
   * file explains it, `add` runs again (it may have been let go by now), and then git's own
   * failure (a full disk, a broken store) is what's reported.
   */
  private async add(
    repo: Repo,
    how: string[],
    paths: string[],
    excluded: string[],
  ): Promise<string[]> {
    const only = paths.map((path) => `:(literal)${path}`)
    const unreadable: string[] = []
    for (let retries = 0; ; ) {
      try {
        await this.git(repo, ['add', ...how, '--pathspec-from-file=-', '--pathspec-file-nul'], {
          literal: false,
          input: [...only, ...[...excluded, ...unreadable].flatMap(leaveOut)].join('\0'),
        })
        return unreadable
      } catch (error) {
        const found = await this.unreadable(repo, how, paths, [...excluded, ...unreadable])
        if (found.length === 0 && retries++ === ADD_RETRIES) throw error
        unreadable.push(...found)
      }
    }
  }

  /** What stops `add` (see there) among the files it would take in: those git can't read. */
  private async unreadable(
    repo: Repo,
    how: string[],
    paths: string[],
    excluded: string[],
  ): Promise<string[]> {
    const args = ['ls-files', '-z', '--others', '--modified']
    if (!how.includes('-f')) args.push('--exclude-standard')
    const skip = new Set(excluded)
    const changed = new Set(splitNul(await this.git(repo, [...args, '--', ...paths])))
    const files = [...changed].filter(
      (path) => !path.endsWith('/') && !mayHoldSecrets(path) && !isUnderAny(path, skip),
    )
    const found = new Set<string>()
    const readable: string[] = []
    await inBatches(files, async (path) => {
      const access = await accessTo(join(repo.root, path))
      if (access === 'closed') found.add(path)
      else if (access === 'file') readable.push(path)
      else if (access === 'unreachable') found.add(await reachableFolder(repo.root, path))
    })
    if (found.size > 0) return [...found]
    // Opening them went well, so ask git: it reads a file whole, through the project's filters.
    const read = await this.hashes(repo, readable)
    if (!read) return []
    const failed = readable.filter((path) => !read.has(path))
    const still = await Promise.all(failed.map((path) => accessTo(join(repo.root, path))))
    return failed.filter((_, i) => still[i] !== 'gone')
  }

  /**
   * The name git would record each file's contents under, without recording them. A file it
   * can't read has none; null when git can't do it for any.
   */
  private async hashes(repo: Repo, files: string[]): Promise<Map<string, string> | null> {
    const found = new Map<string, string>()
    const hash = async (batch: string[]): Promise<void> => {
      const out = await this.git(repo, ['hash-object', '--', ...batch]).catch(() => null)
      if (out !== null) {
        const names = out.split('\n')
        batch.forEach((file, i) => {
          found.set(file, names[i])
        })
      } else if (batch.length > 1) {
        const half = batch.length >> 1
        await hash(batch.slice(0, half))
        await hash(batch.slice(half))
      }
    }
    const works = await this.git(repo, ['hash-object', '--stdin'], { input: '' }).then(
      () => true,
      () => false,
    )
    if (!works) return null
    for (const batch of chunk(files)) await hash(batch)
    return found
  }

  /**
   * What snapshots leave out of what git would add: files that may hold secrets (named
   * anywhere in the project, tracked or not), new or changed files over the size limit,
   * folders holding a repository of their own that has no commit yet, and (on Windows)
   * directory junctions/symlinks that Git for Windows would otherwise walk into. Then what git
   * skips by itself, with a warning: folders it can't list (`closed`, with the ignore files it
   * can't read) and those whose ignore rules it therefore doesn't know (`unlisted`). Of the new
   * and changed files that are left, `small` has the ones to `pack`.
   */
  private async leftOut(repo: Repo): Promise<{
    secrets: string[]
    large: string[]
    small: string[]
    noCommit: string[]
    linkedDirs: string[]
    closed: string[]
    unlisted: string[]
  }> {
    const warnings: string[] = []
    const listed = (args: string[]) =>
      this.git(repo, ['ls-files', '-z', '--exclude-standard', ...args], { warnings }).then(splitNul)
    const [all, changed] = await Promise.all([
      listed(['--cached', '--others']),
      listed(['--others', '--modified']),
    ])
    // On POSIX, git records directory symlinks as 120000 link entries and never walks into
    // them. On Windows, Git for Windows can traverse NTFS junctions as regular directories,
    // which would both record external files and cause `restore` to remove a pre-existing
    // junction. Detect linked directories via `lstat` on Windows and exclude them.
    const linkedDirs = IS_WINDOWS ? await findLinkedDirs(repo.root, all) : []
    const linkedSet = new Set(linkedDirs)
    const secrets = [
      ...new Set(all.filter((path) => mayHoldSecrets(path) && !isUnderAny(path, linkedSet))),
    ]
    const large: string[] = []
    const small: string[] = []
    const candidates = [...new Set(changed)].filter(
      (path) => !mayHoldSecrets(path) && !isUnderAny(path, linkedSet),
    )
    for (let i = 0; i < candidates.length; i += 64) {
      const batch = candidates.slice(i, i + 64)
      const sizes = await Promise.all(
        batch.map((path) =>
          lstat(join(repo.root, path)).then(
            (info) => (info.isFile() ? info.size : 0),
            () => 0,
          ),
        ),
      )
      batch.forEach((path, j) => {
        if (sizes[j] > MAX_FILE_BYTES) large.push(path)
        else if (sizes[j] > 0 && sizes[j] <= PACK_FILE_BYTES) small.push(path)
      })
    }
    // Git lists a new folder with a repository of its own as one entry, "name/", and records
    // it as a pointer to that repository's commit. With no commit yet (a fresh `git init`)
    // there is nothing to point to, and adding it would fail the snapshot of the whole
    // project: git itself says which it can't add.
    const noCommit: string[] = []
    for (const path of candidates) {
      if (!path.endsWith('/')) continue
      const dir = path.slice(0, -1)
      const addable = await this.git(repo, ['add', '--dry-run', '--', dir]).then(
        () => true,
        () => false,
      )
      if (!addable) noCommit.push(dir)
    }
    const closed: string[] = []
    const unlisted: string[] = []
    if (warnings.length > 0) {
      closed.push(...(await closedFolders(repo.root)))
      const rules = all.filter((path) => posix.basename(path) === '.gitignore')
      await inBatches(rules, async (path) => {
        const access = await accessTo(join(repo.root, path))
        if (access !== 'closed') return
        closed.push(path)
        unlisted.push(posix.dirname(path))
      })
    }
    return { secrets, large, small, noCommit, linkedDirs, closed, unlisted }
  }

  /**
   * The folders the last snapshot recorded as a link to a repository of their own, each with
   * the commit it recorded. `add` would run `git status` inside each one to see whether it
   * changed, and that repository's own config can name a program status runs (a filter for its
   * files), so `updateLinks` records them instead.
   *
   * One with a symlink or a file where a folder above it was is dropped from the shadow index
   * here: `add` records what is there now, which leaves no place for it, and git stops at a
   * link it would reach through a symlink.
   */
  private async links(repo: Repo): Promise<Map<string, string>> {
    const links = new Map<string, string>()
    const replaced: string[] = []
    for (const entry of splitNul(await this.git(repo, ['ls-files', '-z', '--stage']))) {
      if (!entry.startsWith(LINK)) continue
      const link = entry.slice(entry.indexOf('\t') + 1)
      const above = await Promise.all(
        ancestorDirs([link]).map((dir) =>
          lstat(join(repo.root, dir)).then(
            (info) => info.isDirectory(),
            () => true,
          ),
        ),
      )
      if (above.includes(false)) replaced.push(link)
      else links.set(link, entry.split(' ')[1])
    }
    for (const batch of chunk(replaced)) {
      await this.git(repo, ['update-index', '--force-remove', '--', ...batch])
    }
    return links
  }

  /**
   * Records each of `links` as `add -A` would, without running git inside it: a link to the
   * commit its repository has checked out, read from its refs alone. A repository with no
   * commit yet keeps the link it had, as does one started over in git's other object format
   * (SHA-1 or SHA-256), whose commits the shadow repo can't name. A folder with no repository
   * any more (deleted, or replaced by files) has nothing in it for git to run, so `add` takes
   * it as usual: with `-f`, because the project may ignore it since, and git goes on recording
   * what it already has; all but `excluded`, and what it can't read, which it returns (`add`).
   */
  private async updateLinks(
    repo: Repo,
    links: Map<string, string>,
    linkedDirs: string[],
    excluded: string[],
  ): Promise<string[]> {
    const linkedSet = new Set(linkedDirs)
    const gone: string[] = []
    for (const [link, recorded] of links) {
      if (isUnderAny(link, linkedSet)) continue
      const gitDir = join(repo.root, link, '.git')
      // One in a folder Gui may not open is as good as there: its link stays.
      if ((await accessTo(gitDir)) === 'gone') {
        gone.push(link)
        continue
      }
      const head = await this.git(repo, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], {
        workTree: false,
        gitDir,
      }).then(
        (out) => out.trim(),
        () => '',
      )
      if (head.length !== recorded.length) continue
      await this.git(repo, ['update-index', '--add', '--cacheinfo', `160000,${head},${link}`])
    }
    return gone.length ? this.add(repo, ['-A', '-f'], gone, excluded) : []
  }

  /**
   * Now and then (a week apart, when the project opens), drops checkpoints none of its saved
   * chats refer to and the git objects only they kept, which would otherwise grow without end.
   */
  private async pruneIfDue() {
    const referenced = this.options.referenced
    if (!referenced) return
    const marker = join(this.storeDir, `${shadowRepoName(this.key)}.pruned`)
    const last = await stat(marker).then(
      (info) => info.mtimeMs,
      () => 0,
    )
    if (Date.now() - last < PRUNE_EVERY_MS) return
    const keep = await referenced()
    if (!keep) return
    const pruned = await this.enqueue(async () => {
      const repo = await this.ready()
      const refs = await this.git(
        repo,
        ['for-each-ref', '--format=%(objectname) %(committerdate:unix) %(refname)', KEEP_REF],
        { workTree: false },
      )
      const now = Date.now() / 1000
      const kept = new Set<string>()
      const updates: string[] = []
      for (const line of refs.split('\n').filter(Boolean)) {
        const [sha, at, ref] = line.split(' ')
        if (keep.has(sha) || now - Number(at) < PRUNE_GRACE_S) kept.add(sha)
        else updates.push(`delete ${ref}`)
      }
      // Checkpoints from before each had a ref of its own sat on one branch, which kept every
      // one of them: give those still needed a ref, then let the branch go.
      for (const sha of keep) {
        if (kept.has(sha) || !SHA_RE.test(sha)) continue
        const exists = await this.git(repo, ['cat-file', '-e', `${sha}^{commit}`], {
          workTree: false,
        }).then(
          () => true,
          () => false,
        )
        if (exists) updates.push(`create ${KEEP_REF}${sha} ${sha}`)
      }
      const branches = await this.git(
        repo,
        ['for-each-ref', '--format=%(refname)', 'refs/heads/'],
        {
          workTree: false,
        },
      )
      for (const ref of branches.split('\n').filter(Boolean)) updates.push(`delete ${ref}`)
      if (updates.length === 0) return repo
      await this.git(repo, ['update-ref', '--no-deref', '--stdin'], {
        workTree: false,
        input: `${updates.join('\n')}\n`,
      })
      return repo
    })
    // Outside the queue: it can take a while, and git lets snapshots go on beside it. The
    // grace period spares objects a snapshot is writing right now.
    await this.git(pruned, ['gc', '--quiet', '--prune=1.hour.ago'], { workTree: false })
    await writeFile(marker, '')
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const key = this.key
    const result = (queues.get(key) ?? Promise.resolve()).then(task, task)
    queues.set(key, result)
    const forget = () => {
      if (queues.get(key) === result) queues.delete(key)
    }
    result.then(forget, forget)
    return result
  }

  private async ready(): Promise<Repo> {
    return this.repo ?? this.setup()
  }

  private async setup(): Promise<Repo> {
    const root = await realpath(this.projectRoot)
    const repo: Repo = { root, gitDir: join(this.storeDir, shadowRepoName(root)) }

    await developerTools.requireGit()
    await mkdir(this.storeDir, { recursive: true })
    // Every git call on a project's shadow repo goes through one queue, so a lock left at
    // setup is from a git process that was killed mid-commit; it would block every later
    // snapshot.
    await rm(join(repo.gitDir, 'index.lock'), { force: true })
    const expectedExclude = `${EXCLUDES.join('\n')}\n`
    const [headOk, objectsOk, configText, excludeText] = await Promise.all([
      stat(join(repo.gitDir, 'HEAD')).then(
        (info) => info.isFile(),
        () => false,
      ),
      stat(join(repo.gitDir, 'objects')).then(
        (info) => info.isDirectory(),
        () => false,
      ),
      readFile(join(repo.gitDir, 'config'), 'utf8').catch(() => null),
      readFile(join(repo.gitDir, 'info', 'exclude'), 'utf8').catch(() => null),
    ])
    const initialized = headOk && objectsOk
    if (!initialized) await this.git(repo, ['init', '--quiet'], { workTree: false })
    const parsedConfig = initialized && configText !== null ? parseGitConfig(configText) : null
    const config: Array<[string, string]> = [
      ['core.quotepath', 'false'],
      ['core.untrackedCache', 'true'],
      ['core.fsmonitor', 'false'],
      // Nonexistent dir: keeps global/template hooks from firing on shadow commits.
      ['core.hooksPath', join(repo.gitDir, 'no-hooks')],
      // Pruning is Gui's: git's own would pack and prune in the middle of a snapshot.
      ['gc.auto', '0'],
    ]
    for (const [key, value] of config) {
      if (parsedConfig?.get(key.toLowerCase()) === value) continue
      await this.git(repo, ['config', key, value], { workTree: false })
    }
    if (excludeText !== expectedExclude) {
      await mkdir(join(repo.gitDir, 'info'), { recursive: true })
      await writeFile(join(repo.gitDir, 'info', 'exclude'), expectedExclude)
    }

    this.repo = repo
    // Queued behind whatever asked for the repo, so the turn that did isn't held up.
    void this.pruneIfDue().catch((error: unknown) => {
      console.error('[gui] failed to prune checkpoints', error)
    })
    return repo
  }

  private async git(
    repo: Repo,
    args: string[],
    { workTree = true, literal = true, input, gitDir = repo.gitDir, warnings }: GitOptions = {},
  ): Promise<string> {
    const argv = [`--git-dir=${gitDir}`]
    if (workTree) argv.push(`--work-tree=${workTree === true ? repo.root : workTree}`)
    if (literal) argv.push('--literal-pathspecs')
    argv.push(
      '-c',
      'user.name=gui',
      '-c',
      'user.email=gui@localhost',
      '-c',
      'core.autocrlf=false',
      '-c',
      'commit.gpgsign=false',
      // Set here as well as in the shadow repo's config, because settings given here also
      // reach any git that git itself starts: none runs a program a repository's config names
      // to watch files, and no hooks run. (Nothing here runs git inside a nested repository;
      // see `links`.)
      '-c',
      'core.fsmonitor=false',
      '-c',
      `core.hooksPath=${join(repo.gitDir, 'no-hooks')}`,
      ...args,
    )
    const env = await this.env
    this.gitBin ??= await findGit(env)
    const git = this.gitBin
    if (!git) throw new Error(`git ${args[0] ?? ''} failed: git was not found on PATH`)
    const options = { cwd: repo.root, env, maxBuffer: MAX_BUFFER }
    return new Promise((ok, fail) => {
      const child = execFile(
        git,
        argv,
        { ...options, encoding: 'utf8' },
        (error, stdout, stderr) => {
          if (!error) {
            if (stderr.trim()) warnings?.push(stderr)
            return ok(stdout)
          }
          const detail = stderr.trim() || error.message
          fail(new Error(`git ${args[0] ?? ''} failed: ${detail}`, { cause: error }))
        },
      )
      endInput(child, input)
    })
  }
}

function realpathOr(path: string) {
  try {
    return realpathSync.native(path)
  } catch {
    return path
  }
}

/**
 * Reads simple `[section]` / `key = value` entries from a shadow repo's `config` file so repeat
 * `setup()` skips spawning `git init` and `git config` when already configured. Any missing or
 * non-matching entry falls back to running `git config`.
 */
function parseGitConfig(text: string): Map<string, string> {
  const entries = new Map<string, string>()
  let section: string | null = null
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#') || line.startsWith(';')) continue
    if (line.startsWith('[')) {
      const match = /^\[([a-z0-9-]+)\]$/i.exec(line)
      section = match ? match[1].toLowerCase() : null
      continue
    }
    if (!section) continue
    const eq = line.indexOf('=')
    if (eq < 0) continue
    const key = line.slice(0, eq).trim().toLowerCase()
    if (!key) continue
    let value = line.slice(eq + 1).trim()
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      value = value.slice(1, -1)
    }
    value = value.replace(/\\(["\\])/g, '$1')
    entries.set(`${section}.${key}`, value)
  }
  return entries
}

function gitEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  // No optional locks: to see whether a nested repository changed, git runs `git status` in
  // it, which would otherwise rewrite that repository's own index.
  const out: NodeJS.ProcessEnv = { ...env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' }
  for (const key of Object.keys(out)) {
    const name = IS_WINDOWS ? key.toUpperCase() : key
    if (STRIPPED_ENV.includes(name)) delete out[key]
  }
  return out
}

function assertSha(sha: string): void {
  if (!SHA_RE.test(sha)) throw new Error(`Invalid version ID: ${sha}`)
}

// Normalizes a caller path to a POSIX repo path, rejecting anything outside the project or in .git.
function toRepoPath(root: string, path: string): string {
  if (!path || path.includes('\0') || isAbsolute(path)) throw new Error(`Invalid path: ${path}`)
  const rel = relative(root, resolve(root, path))
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`Path escapes project root: ${path}`)
  }
  const parts = rel.split(sep)
  if (parts.some((part) => part.toLowerCase() === '.git')) {
    throw new Error(`Refusing to touch .git path: ${path}`)
  }
  return parts.join('/')
}

function isInside(root: string, path: string): boolean {
  const rel = relative(root, path)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

function samePath(a: string, b: string): boolean {
  const left = resolve(a)
  const right = resolve(b)
  return IS_WINDOWS ? left.toLowerCase() === right.toLowerCase() : left === right
}

/** The outermost of `names` that is `path` or a folder it's in, or null. */
function within(path: string, names: { size: number; has(name: string): boolean }): string | null {
  if (names.size === 0) return null
  return [...ancestorDirs([path]).reverse(), path].find((each) => names.has(each)) ?? null
}

const sameEntry = (a: Entry | null | undefined, b: Entry | null | undefined) =>
  a?.mode === b?.mode && a?.blob === b?.blob

function groupBy<T, K>(items: Iterable<T>, keyOf: (item: T) => K): Map<K, T[]> {
  const groups = new Map<K, T[]>()
  for (const item of items) {
    const key = keyOf(item)
    const group = groups.get(key)
    if (group) group.push(item)
    else groups.set(key, [item])
  }
  return groups
}

function isUnderAny(path: string, dirs: ReadonlySet<string>): boolean {
  if (dirs.size === 0) return false
  let current = path.endsWith('/') ? path.slice(0, -1) : path
  while (current && current !== '.') {
    if (dirs.has(current)) return true
    current = posix.dirname(current)
  }
  return false
}

/**
 * The pathspecs that keep `add` away from `path` and all in it. A plain `:(exclude)` makes it
 * fail when the project ignores the folder `path` is in ("The following paths are ignored…")
 * or a symlink stands in that folder's place, even though it only names what to leave alone.
 * Git checks both by the text before a pattern's first wildcard, so these start with one: a
 * set that only the path's own first character is in (`[/v]endor/lib`; no name has a `/`).
 */
function leaveOut(path: string): string[] {
  // Backslashes would be shorter, but git takes them for slashes on Windows.
  const only = (char: string) => (char === ']' ? '[]]' : `[/${char === '\\' ? '\\\\' : char}]`)
  const first = String.fromCodePoint(path.codePointAt(0) ?? 0)
  // Git matches bytes: a character of several is that many sets.
  const start = only(first).repeat(Buffer.byteLength(first))
  const pattern = `:(exclude,glob)${start}${path.slice(first.length).replace(/[*?[\\]/g, only)}`
  return [pattern, `${pattern}/**`]
}

function ancestorDirs(paths: string[]): string[] {
  const dirs = new Set<string>()
  for (const path of paths) {
    let dir = path.endsWith('/') ? path.slice(0, -1) : posix.dirname(path)
    while (dir && dir !== '.') {
      if (dirs.has(dir)) break
      dirs.add(dir)
      dir = posix.dirname(dir)
    }
  }
  return [...dirs]
}

/** Runs `each` on every item, 64 at a time. */
async function inBatches<T>(items: T[], each: (item: T) => Promise<void>): Promise<void> {
  for (let i = 0; i < items.length; i += 64) await Promise.all(items.slice(i, i + 64).map(each))
}

/**
 * Whether Gui can get at what is at `path`: a `file` it can open, one that's `closed` to it (no
 * permission, or held open by another program), or something else that git records (`other`, a
 * folder or a link). A pipe or a socket counts as closed: git records neither, and opening one
 * would wait for someone at its other end. `unreachable` when a folder above it is closed.
 */
async function accessTo(
  path: string,
): Promise<'file' | 'other' | 'closed' | 'unreachable' | 'gone'> {
  const gone = (error: unknown) => hasCode(error, GONE)
  try {
    const info = await lstat(path)
    if (info.isDirectory() || info.isSymbolicLink()) return 'other'
    if (!info.isFile()) return 'closed'
  } catch (error) {
    return gone(error) ? 'gone' : 'unreachable'
  }
  try {
    await (await open(path, 'r')).close()
    return 'file'
  } catch (error) {
    return gone(error) ? 'gone' : 'closed'
  }
}

/** The contents of `files` as `git fast-import` reads them, a few at a time. */
async function* blobs(
  root: string,
  files: string[],
  attributes: Map<string, Map<string, string>>,
): AsyncGenerator<Buffer> {
  for (let i = 0; i < files.length; i += 64) {
    const parts = await Promise.all(
      files.slice(i, i + 64).map(async (file) => {
        const contents = await readFile(join(root, file)).catch(() => null)
        if (!contents) return []
        const its = attributes.get(file)
        const stored = asRecorded(contents, its?.get('text'), its?.get('eol'))
        return [Buffer.from(`blob\ndata ${stored.length}\n`), stored, Buffer.from('\n')]
      }),
    )
    yield Buffer.concat(parts.flat())
  }
}

/** A file's contents with line ends as git records them, by its `text` and `eol` attributes. */
function asRecorded(contents: Buffer, text?: string, eol?: string): Buffer {
  const auto = text === 'auto'
  if (text === 'unset' || !(auto || text === 'set' || eol)) return contents
  if (!contents.includes('\r\n')) return contents
  // One character a byte, so that nothing else changes.
  const chars = contents.toString('latin1')
  // For `auto`, git leaves alone what it takes for binary.
  if (auto && /\0|\r(?!\n)/.test(chars)) return contents
  return Buffer.from(chars.replaceAll('\r\n', '\n'), 'latin1')
}

/** The folder that keeps Gui from `path`: the first one above it that can be looked at. */
async function reachableFolder(root: string, path: string): Promise<string> {
  const above = posix.dirname(path)
  if (above === '.') return path
  return (await accessTo(join(root, above))) === 'unreachable'
    ? reachableFolder(root, above)
    : above
}

/** The folders under `dir` that can't be listed, outermost first. Links aren't followed. */
async function closedFolders(root: string, dir = ''): Promise<string[]> {
  let entries: Dirent[]
  try {
    entries = await readdir(join(root, dir), { withFileTypes: true })
  } catch (error) {
    return dir === '' || hasCode(error, GONE) ? [] : [dir]
  }
  const found: string[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === '.git' || entry.name === 'node_modules') continue
    found.push(...(await closedFolders(root, dir ? `${dir}/${entry.name}` : entry.name)))
  }
  return found
}

/**
 * Finds the outermost directory links (symlinks or Windows NTFS junctions) among the
 * directories containing `paths`. Checked shallowest-first so descendants of a discovered
 * link are skipped without extra `lstat` calls.
 */
async function findLinkedDirs(root: string, paths: string[]): Promise<string[]> {
  const byDepth = new Map<number, string[]>()
  for (const dir of ancestorDirs(paths)) {
    const depth = dir.split('/').length
    const bucket = byDepth.get(depth)
    if (bucket) bucket.push(dir)
    else byDepth.set(depth, [dir])
  }
  const linked: string[] = []
  const linkedSet = new Set<string>()
  for (const depth of [...byDepth.keys()].sort((a, b) => a - b)) {
    const candidates = (byDepth.get(depth) ?? []).filter((dir) => !isUnderAny(dir, linkedSet))
    for (let i = 0; i < candidates.length; i += 64) {
      const batch = candidates.slice(i, i + 64)
      const isLink = await Promise.all(
        batch.map((dir) =>
          lstat(join(root, dir)).then(
            (info) => info.isSymbolicLink(),
            () => false,
          ),
        ),
      )
      batch.forEach((dir, j) => {
        if (isLink[j]) {
          linked.push(dir)
          linkedSet.add(dir)
        }
      })
    }
  }
  return linked
}

async function assertExpectedRealPath(
  realRoot: string,
  target: string,
  parts: string[],
  file: string,
): Promise<void> {
  // This check catches Windows `\??\Volume{…}` mount points where `lstat().isSymbolicLink()` is
  // false. On POSIX, the `lstat` walk already catches every symlink, and case-only renames or NFD
  // Unicode names legitimately differ in spelling from what git recorded.
  if (!IS_WINDOWS) return
  const actual = await realpathOrNull(target)
  if (actual === null) return
  const expected = resolve(realRoot, ...parts)
  if (!samePath(actual, expected)) {
    throw new Error(`Path resolves outside expected directory: ${file}`)
  }
}

/**
 * Removes any symlink or Windows directory junction along `file` before `git checkout`, and
 * verifies the deepest existing ancestor resolves to its expected path under `root` (catching
 * Windows `\??\Volume{…}` mount points where `lstat().isSymbolicLink()` is false). Note: there
 * is an unavoidable TOCTOU gap between clearing links here and the subsequent `git checkout`.
 */
async function clearLinksAlongPath(root: string, file: string): Promise<void> {
  const realRoot = await realpath(root)
  const parts = file.split('/')
  let current = root
  let deepestExisting = root
  let deepestParts: string[] = []
  for (let i = 0; i < parts.length; i++) {
    current = join(current, parts[i])
    if (!isInside(root, current)) throw new Error(`Path escapes project root: ${file}`)
    const info = await lstatOrNull(current)
    if (!info) break
    if (info.isSymbolicLink()) {
      await assertExpectedRealPath(realRoot, deepestExisting, deepestParts, file)
      await removeLink(current)
      return
    }
    deepestExisting = current
    deepestParts = parts.slice(0, i + 1)
  }
  await assertExpectedRealPath(realRoot, deepestExisting, deepestParts, file)
}

/** What stands where `file` goes. `recorded`: the index has a file of just this name. */
async function onDisk(root: string, file: string, recorded: boolean): Promise<OnDisk> {
  for (const folder of ancestorDirs([file]).reverse()) {
    const info = await lstat(join(root, folder)).catch(errorCode)
    if (typeof info === 'string') return { kind: GONE.includes(info) ? 'nothing' : 'closed' }
    if (info.isSymbolicLink()) return { kind: 'behind-link' }
    if (!info.isDirectory()) return { kind: 'taken', file: folder }
  }
  const info = await lstat(join(root, file)).catch(errorCode)
  if (typeof info === 'string') return { kind: GONE.includes(info) ? 'nothing' : 'closed' }
  if (info.isSymbolicLink()) return { kind: 'link', info }
  if (!recorded) {
    const real = await realpath(join(root, file)).catch(() => null)
    const name = real === null ? file : relative(root, real).split(sep).join('/')
    if (name.normalize() !== file.normalize()) return { kind: 'taken', file: name }
  }
  if (info.isDirectory()) return { kind: 'folder' }
  return info.isFile() ? { kind: 'file', info } : { kind: 'closed' }
}

/** Whether everything in the folder `dir` passes `ok`; not when some of it can't be listed. */
async function holdsOnly(
  root: string,
  dir: string,
  ok: (file: string) => boolean,
): Promise<boolean> {
  const entries = await readdir(join(root, dir), { withFileTypes: true }).catch(() => null)
  if (!entries) return false
  for (const entry of entries) {
    const path = `${dir}/${entry.name}`
    if (entry.isDirectory()) {
      if (!(await holdsOnly(root, path, ok))) return false
    } else if (!ok(path) && !ok(path.normalize())) return false
  }
  return true
}

/** Whether another program holds `path` so that it can't be replaced (Windows). */
async function inUse(path: string): Promise<boolean> {
  try {
    await (await open(path, 'r+')).close()
    return false
  } catch (error) {
    // Git replaces a file that is only marked read-only.
    return hasCode(error, ['EBUSY']) || (await accessTo(path)) === 'closed'
  }
}

/**
 * A folder with a repository of its own somewhere in the folder `dir`, or null: also when
 * `dir` is a file or a link, isn't there, or can't be looked into. Links in it aren't followed.
 */
async function repositoryIn(root: string, dir: string): Promise<string | null> {
  const info = await lstat(join(root, dir)).catch(() => null)
  if (!info?.isDirectory()) return null
  const entries = await readdir(join(root, dir), { withFileTypes: true }).catch(() => [])
  if (entries.some((entry) => entry.name === '.git')) return dir
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const found = await repositoryIn(root, `${dir}/${entry.name}`)
    if (found) return found
  }
  return null
}

/**
 * Removes a symlink or Windows directory junction without following or recursing into its target.
 * On Windows, `unlink` fails with EPERM/EISDIR on directory junctions; `rmdir` removes the
 * junction reparse point itself without touching the target directory.
 */
async function removeLink(path: string): Promise<void> {
  try {
    await unlink(path)
  } catch (error) {
    if (hasCode(error, ['ENOENT'])) return
    if (IS_WINDOWS && hasCode(error, ['EPERM', 'EISDIR', 'EACCES'])) {
      try {
        await rmdir(path)
        return
      } catch (rmdirError) {
        if (hasCode(rmdirError, ['ENOENT'])) {
          // On Windows, `rmdir` fails with ENOENT on non-directory entries (such as a locked
          // file symlink); only treat it as gone if `lstat` confirms nothing remains.
          if ((await lstatOrNull(path)) === null) return
          throw error
        }
        throw rmdirError
      }
    }
    throw error
  }
}

async function removeFile(root: string, file: string, keep: ReadonlySet<string>): Promise<void> {
  const parts = file.split('/')
  const ancestors = parts.slice(0, -1)
  let current = root
  for (const part of ancestors) {
    current = join(current, part)
    if (!isInside(root, current)) throw new Error(`Path escapes project root: ${file}`)
    const info = await lstatOrNull(current)
    if (!info) return // an ancestor dir is gone, so the file is too
    if (info.isSymbolicLink()) {
      throw new Error(`Refusing to remove file through link: ${file}`)
    }
    if (!info.isDirectory()) return // ancestor is a file, so child path does not exist
  }
  const abs = join(root, file)
  const parentDir = dirname(abs)
  const realRoot = await realpath(root)
  const realParent = await realpathOrNull(parentDir)
  if (realParent === null) return // parent dir is gone, so the file is too
  if (IS_WINDOWS) {
    const expectedParent = resolve(realRoot, ...ancestors)
    if (!samePath(realParent, expectedParent)) {
      throw new Error(`Path resolves outside expected directory: ${file}`)
    }
  } else if (realParent !== realRoot && !isInside(realRoot, realParent)) {
    throw new Error(`Path escapes project root: ${file}`)
  }
  const info = await lstatOrNull(abs)
  if (!info) return
  if (info.isSymbolicLink()) await removeLink(abs)
  else await rm(abs, { force: true })
  await pruneEmptyDirs(root, parentDir, keep)
}

// Mirrors git: drop directories left empty by a deletion, stopping at the project root (and
// at the folders the project keeps, `keepDirs`).
async function pruneEmptyDirs(root: string, dir: string, keep: ReadonlySet<string>): Promise<void> {
  for (
    let current = dir;
    isInside(root, current) && !keep.has(current);
    current = dirname(current)
  ) {
    try {
      await rmdir(current)
    } catch (error) {
      if (hasCode(error, ['ENOTEMPTY', 'EEXIST', 'ENOENT', 'ENOTDIR'])) return
      throw error
    }
  }
}

async function lstatOrNull(path: string) {
  try {
    return await lstat(path)
  } catch (error) {
    if (hasCode(error, GONE)) return null
    throw error
  }
}

async function realpathOrNull(path: string): Promise<string | null> {
  try {
    return await realpath(path)
  } catch (error) {
    if (hasCode(error, GONE)) return null
    throw error
  }
}

/** The codes for a path that isn't there. */
const GONE = ['ENOENT', 'ENOTDIR']

function errorCode(error: unknown): string {
  if (typeof error !== 'object' || error === null || !('code' in error)) return ''
  return String(error.code)
}

const hasCode = (error: unknown, codes: string[]) => codes.includes(errorCode(error))

function chunk<T>(items: T[]): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += PATH_CHUNK) out.push(items.slice(i, i + PATH_CHUNK))
  return out
}

function splitNul(out: string): string[] {
  return out.split('\0').filter(Boolean)
}

// `--name-status -z` emits alternating `<code>\0<path>\0` fields.
function parseNameStatus(out: string): Array<Pick<FileChange, 'path' | 'status'>> {
  const fields = out.split('\0')
  const changes: Array<Pick<FileChange, 'path' | 'status'>> = []
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const code = fields[i]
    const path = fields[i + 1]
    if (!code || !path) continue
    changes.push({ path, status: toStatus(code) })
  }
  return changes
}

function toStatus(code: string): FileChange['status'] {
  if (code === 'A') return 'added'
  if (code === 'D') return 'deleted'
  return 'modified' // M, or T (type change)
}

// `--numstat -z` emits `<add>\t<del>\t<path>\0`; binary files use `-` for both counts.
function parseNumstat(out: string): Map<string, LineCounts> {
  const counts = new Map<string, LineCounts>()
  for (const record of splitNul(out)) {
    const first = record.indexOf('\t')
    const second = record.indexOf('\t', first + 1)
    if (first < 0 || second < 0) throw new Error(`Unexpected numstat record: ${record}`)
    const path = record.slice(second + 1)
    const prev = counts.get(path) ?? { additions: 0, deletions: 0 }
    counts.set(path, {
      additions: prev.additions + toCount(record.slice(0, first)),
      deletions: prev.deletions + toCount(record.slice(first + 1, second)),
    })
  }
  return counts
}

function toCount(value: string): number {
  if (value === '-') return 0
  const count = Number(value)
  if (!Number.isInteger(count)) throw new Error(`Unexpected numstat count: ${value}`)
  return count
}
