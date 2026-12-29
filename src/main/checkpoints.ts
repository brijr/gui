import { createHash } from 'node:crypto'
import { constants, type Dirent, realpathSync, type Stats } from 'node:fs'
import {
  access,
  lstat,
  mkdir,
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
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { BOARD_MANIFEST } from '../shared/board'
import { MAX_CHECKPOINT_FILE_BYTES, MAX_CHECKPOINT_IGNORED_CHARS } from '../shared/bounded'
import { IS_WINDOWS } from '../shared/platform'
import { writeFileAtomic } from './atomic-file'
import { developerTools } from './developer-tools'
import { findGit } from './executables'
import { endInput, execFile, NO_LIMIT, NO_PROTOCOL, readLimit } from './process'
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
  // Atomic manifest writes create temporary siblings beside canvas.json.
  `${BOARD_MANIFEST}.*.tmp`,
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
/** How much of several checkpoints is read at once (`recorded`), in bytes. */
const MAX_READ = 16 * 1024 * 1024
const PATH_CHUNK = 200
/** Folders with a repository of their own whose commits are read at the same time. */
const LINKS_AT_ONCE = 4
/** How many of them are recorded at once: Windows allows a command 32,767 characters. */
const LINK_CHUNK = 50
/** How many times between two turns are compared at once: each may name every file (a `git pull`). */
const GAP_CHUNK = 25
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
/** How often `add` is run again when nothing explains why it failed, and `addObjects` whatever it was. */
const ADD_RETRIES = 2
/**
 * Starts the line of a checkpoint's message that names what the project had but the checkpoint
 * doesn't hold (`LeftOut`).
 */
const LEFT_OUT = 'gui-left-out: '
/** More ignored files of a kind than this go by it in a list that is too long (`shorten`). */
const MANY_IGNORED = 20
/** How git lists a folder with a repository of its own: a link to its commit, not its files. */
const LINK = '160000'
/**
 * In a project's store, the folders with a repository of their own that are recorded as files all
 * the same (`openUp`).
 */
const OPENED = 'gui-opened.json'
/** A file in the index that is nowhere else, for a moment: with one, git lists a folder's files. */
const SEED = '.gui-seed'
/** Each checkpoint is a commit of its own under this prefix, so one nothing needs can go. */
const KEEP_REF = 'refs/gui/checkpoints/'
/** How often a project's store is pruned, at most. */
const PRUNE_EVERY_MS = 7 * 24 * 60 * 60 * 1000
/** A checkpoint this new is kept even unreferenced: its chat may not have been saved yet. */
const PRUNE_GRACE_S = 24 * 60 * 60
/** How long a git that slept with the computer gets to finish with its lock (`clearLocks`). */
const LOCK_WAIT_MS = 1000

/** How long the repository around a project gets to say what it ignores (`Checkpoints.theirs`). */
const ASK_MS = 5000
/** Names as a turn could give new files. A repository that ignores these isn't the project's. */
const NEW_FILES = ['new-file.ts', 'new-file.html']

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
/**
 * Shadow repos where Gui itself ended a git (it printed more than Gui takes in). What that git
 * had started may still be writing, and Gui can't tell when it's done; see `unlock`.
 */
const unsettled = new Set<string>()
/** Per project, the turn that holds it and those waiting; see `turnSlot`. */
const turnSlots = new Map<string, Promise<void>>()
/** Projects whose files `storeEarly` stored and no snapshot has recorded since, and when it began. */
const stored = new Map<string, number>()
/** Checkouts whose files a pull is changing, and when it's done; see `holdCheckout`. */
const pulls = new Map<string, Promise<void>>()

/** What was there when a snapshot was taken and isn't in it. Files named like secrets aren't said. */
interface LeftOut {
  /** Files and folders git would have recorded: too large, or it couldn't read them */
  paths: string[]
  /** Those git ignored, by name or by kind (`shorten`). An older Gui's snapshots don't say. */
  ignored?: string[]
  /**
   * Not left out themselves, but their `.git` is: folders with a repository of their own
   * (`openUp`), each with the commit it had checked out, '' for none.
   */
  opened?: [folder: string, commit: string][]
}

/** A turn an undo takes back: the checkpoints from before and after it, and what differs. */
export interface UndoneTurn {
  before: string
  after: string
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
  /** For an undo, the checkpoint its redo will use, when that isn't the last one */
  back?: string
  /** For a redo, the turns whose undo it reverses, oldest first */
  redo?: UndoneTurn[]
}

/** Something a restore left as it was on disk, for the chat to say. */
export interface LeftAlone {
  /** The file, or the outermost folder left whole */
  name: string
  /**
   * `repository`: a folder with a git repository of its own (`nested`), or a link that took a
   * folder's place. `unrecorded`: no checkpoint holds what is, or was, there. `added`: files put
   * there since are in the way. `ignored`: git ignores it, in the project (`way` in `plan`) or in
   * the repository the project is a folder in (`theirs`).
   * `lost`: not left alone, but the turn deleted its repository, and that isn't back.
   */
  why: 'repository' | 'unrecorded' | 'added' | 'ignored' | 'lost'
  /** Which of the files asked for that goes for */
  files: string[]
}

/** A file as a checkpoint or the index records it. */
interface Entry {
  mode: string
  blob: string
}

/** What a checkpoint says about the files it was asked about (`Checkpoints.recorded`). */
interface Recorded {
  /** When it was taken (never later than it was), in ms */
  at: number
  /** The same in two checkpoints that have the same files */
  tree: string
  left: LeftOut
  /** Those files, and what isn't a folder among the folders above them */
  entries: Map<string, Entry>
}

/** What stands where a file goes. */
type OnDisk =
  | { kind: 'nothing' | 'folder' | 'closed' }
  /** Not there: `link` is where one of its folders would be. */
  | { kind: 'behind-link'; link: string }
  /**
   * Not this file, but `file`, which has to go first: one where a folder above this path would
   * be, or one whose name differs in case alone, on a disk that takes the two for the same.
   */
  | { kind: 'taken'; file: string }
  | { kind: 'file' | 'link'; info: Stats }

/** What a restore does with each file it was asked for; one that's in none is right already. */
interface Plan {
  /** Files to put back, each with the checkpoint that has it so */
  write: Map<string, Entry & { source: string }>
  /** Files to delete, each with the checkpoint that doesn't have it */
  remove: Map<string, string>
  left: Map<string, Omit<LeftAlone, 'files'>>
  /** Files to drop from the index: no longer the project's to record once this is done */
  forget: Set<string>
  /** Files that aren't as Gui last left them */
  edited: Set<string>
  /** What the checkpoints it looked at say */
  recorded: Map<string, Recorded>
}

interface GitOptions {
  /** Run against the project's files (the default), or the shadow repo alone */
  workTree?: boolean
  /** Paths are taken as written (the default); off for Gui's own pathspec magic */
  literal?: boolean
  /** Written to git's stdin */
  input?: string | AsyncIterable<Buffer>
  /** Another repository to read from instead of the shadow one: a nested one's `.git` */
  gitDir?: string
  /** Collects what git warned about in a call that went well */
  warnings?: string[]
  /** 'latin1' keeps every byte of the output, one character each */
  encoding?: 'utf8' | 'latin1'
  /** It fails when its output is longer, in bytes */
  maxBuffer?: number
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
  /** The folder (relative to the project) of the app that's open; null for the project itself. */
  app?: () => string | null
}

export class Checkpoints {
  private readonly projectRoot: string
  private readonly key: string
  private readonly storeDir: string
  /** Git's environment; a project may open before the shell's is read (shell-env.ts). */
  private readonly env: Promise<NodeJS.ProcessEnv>
  private readonly options: CheckpointOptions
  private repo: Repo | null = null
  /** The newest snapshot, and when it began: what changed on disk since isn't in it */
  private last: { sha: string; began: number } | null = null
  /** What the last plan was to write, which git has: `restore` doesn't ask again after `changes` */
  private held = new Set<string>()
  private gitBin: string | null = null
  /** What the repository around the project last said it ignores (`theirs`) */
  private ignoredAround = new Set<string>()
  /** `CheckpointOptions.app` as this turn began; `turnBegins` until its first snapshot. */
  private app: string | null = null
  private turnBegins = false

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

  /**
   * Makes the shadow repo and stores the project's files in it while the first message is typed
   * or its agent starts, which is most of the work of that message's snapshot. It only adds
   * contents nothing refers to: the snapshot still reads every file and decides by itself what
   * it records, and finds that git has most of it. Nothing depends on this, so failing is quiet,
   * and a project that has had a snapshot is left alone.
   */
  storeEarly(): Promise<void> {
    return this.enqueue(async () => {
      if (stored.has(this.key) || this.pulling) return
      const index = join(this.storeDir, shadowRepoName(this.key), 'index')
      if (await stat(index).catch(() => null)) return
      const repo = await this.setup(true)
      const began = Date.now()
      const { small } = await this.leftOut(repo, { files: [], links: new Map() }, null)
      if (await this.pack(repo, small, true)) stored.set(this.key, began)
    }).catch(() => {})
  }

  snapshot(message: string): Promise<string> {
    return this.enqueue(async () => (await this.take(message)).sha)
  }

  private async take(message: string): Promise<{ sha: string; began: number }> {
    const repo = await this.ready()
    // The same for all of a turn: a folder recorded another way at its end would be all changes.
    if (this.turnBegins) this.app = this.options.app?.() ?? null
    this.turnBegins = false
    // First, because `leftOut` can't list a project with a link behind a symlink.
    const index = await this.index(repo)
    const opened = await this.openUp(repo, index)
    return this.record(repo, message, index, opened).catch(async (error: unknown) => {
      if (opened.length === 0) throw error
      // Something in there can stop git (an ignore file it can't read), but never as a link.
      console.error('[gui] failed to record the files of', opened, error)
      await this.unrecord(repo, opened)
      return this.record(repo, message, await this.index(repo), [])
    })
  }

  private async record(
    repo: Repo,
    message: string,
    index: { files: string[]; links: Map<string, string> },
    opened: string[],
  ): Promise<{ sha: string; began: number }> {
    const began = Date.now()
    const leftOut = await this.leftOut(repo, index, stored.get(this.key))
    const { secrets, large, small, noCommit, linkedDirs, closed, ignored } = leftOut
    const out = [...secrets, ...large, ...noCommit, ...linkedDirs, ...closed]
    stored.delete(this.key)
    await this.pack(repo, small)
    const unreadable = [
      ...closed,
      ...(await this.add(repo, ['-A'], ['.'], [...out, ...index.links.keys()])),
      ...(await this.updateLinks(repo, index.links, linkedDirs, out)),
    ]
    // Kept by an older Gui, before the project stopped ignoring them, or behind a Windows
    // directory junction: drop them from the shadow index without touching the working tree.
    await this.unrecord(repo, [...secrets, ...linkedDirs])
    const tree = (await this.addObjects(repo, ['write-tree'])).trim()
    const commitOf = async (folder: string): Promise<[string, string]> => [
      folder,
      (await this.linkedCommit(repo, folder)) ?? '',
    ]
    const left: LeftOut = {
      paths: [...new Set([...large, ...noCommit, ...unreadable])],
      ignored: shorten(ignored),
      ...(opened.length > 0 ? { opened: await Promise.all(opened.map(commitOf)) } : {}),
    }
    const note = `\n\n${LEFT_OUT}${JSON.stringify(left)}\n`
    const commit: ['commit-tree', ...string[]] = ['commit-tree', tree, '-F', '-']
    const sha = (await this.addObjects(repo, commit, { input: `${message}${note}` })).trim()
    assertSha(sha)
    await this.git(repo, ['update-ref', `${KEEP_REF}${sha}`, sha], { workTree: false })
    this.last = { sha, began }
    return this.last
  }

  /** Drops what the shadow index has at and under `paths`; the files themselves stay. */
  private async unrecord(repo: Repo, paths: string[]) {
    const args = ['rm', '-f', '--cached', '-r', '--quiet', '--ignore-unmatch', '--']
    for (const batch of chunk(paths)) await this.git(repo, [...args, ...batch])
  }

  /** A pull that is changing this folder's files (`holdCheckout`), until it's done. */
  get pulling(): Promise<void> | null {
    for (const [top, done] of pulls) if (inCheckout(top, this.key)) return done
    return null
  }

  /**
   * Runs `write-tree` or `commit-tree`, and again when it fails. A `gc` beside it (`pruneIfDue`)
   * removes folders of the store it has emptied, also just as git goes to write into one, which
   * would cost the project its undo point. What git says then depends on the system and its
   * language, so any failure counts; one that lasts is still reported. Running these again does
   * no harm: they only add objects, which are nothing's until `update-ref` names the commit.
   */
  private async addObjects(
    repo: Repo,
    args: ['write-tree' | 'commit-tree', ...string[]],
    options?: GitOptions,
  ): Promise<string> {
    for (let retries = 0; ; retries++) {
      try {
        return await this.git(repo, args, options)
      } catch (error) {
        if (retries === ADD_RETRIES) throw error
      }
    }
  }

  /**
   * Waits for any other tab's turn on this folder to end, so each turn's checkpoints hold only
   * its own changes: two agents writing at once would each be credited (and undone) with the
   * other's. So would an agent with a pull's. `ready` settles when this turn may go on; call
   * `release` when it's over, whether it went on or not.
   */
  turnSlot(): { ready: Promise<void>; release: () => void } {
    const previous = turnSlots.get(this.key) ?? Promise.resolve()
    let release = () => {}
    const mine = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = previous.then(() => mine)
    turnSlots.set(this.key, tail)
    this.turnBegins = true
    void tail.then(() => {
      if (turnSlots.get(this.key) === tail) turnSlots.delete(this.key)
    })
    return { ready: previous.then(() => this.pulling ?? undefined), release }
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
      this.last = null
      this.held.clear()
      const keep = new Set((this.options.keepDirs ?? []).map((dir) => resolve(repo.root, dir)))

      // Delete first so a path that flipped between file and directory can be checked out.
      // Remove shallowest paths first so a link that is itself being removed goes before its children.
      const removals = [...remove.keys()].sort((a, b) => a.split('/').length - b.split('/').length)
      for (const file of removals) {
        await removeFile(repo.root, file, keep)
      }
      // Clear any symlink or Windows directory junction along each restored path before
      // `git checkout`, because Git for Windows follows NTFS junctions instead of unlinking them.
      for (const file of write.keys()) {
        await clearLinksAlongPath(repo.root, file)
      }
      // From one checkpoint, git takes them from it; from several, by way of the index.
      const sources = new Set([...write.values()].map(({ source }) => source))
      if (sources.size > 1) {
        const lines = [...write].map(([file, { mode, blob }]) => `${mode} ${blob}\t${file}\0`)
        await this.git(repo, ['update-index', '-z', '--index-info'], { input: lines.join('') })
      }
      for (const batch of chunk([...write.keys()])) {
        await this.git(repo, ['checkout', ...(sources.size > 1 ? [] : sources), '--', ...batch])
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

  /**
   * Which of `paths` `restore` would change with the same arguments, and which of those were
   * `edited` since Gui left them (`RestoreOptions.since`, or an undone turn's start). For an
   * undo of several turns, also those edited between two of them (`ownEdits`).
   */
  changes(
    sha: string,
    paths: string[],
    options: RestoreOptions = {},
  ): Promise<{ all: string[]; edited: string[] }> {
    return this.enqueue(async () => {
      assertSha(sha)
      const repo = await this.ready()
      const plan = await this.plan(repo, sha, paths, options)
      const { write, remove } = plan
      const all = paths.filter((path) => {
        const file = toRepoPath(repo.root, path)
        return write.has(file) || remove.has(file)
      })
      const undo = options.undo ?? []
      const edited = undo.length > 1 ? await this.ownEdits(repo, plan, undo) : plan.edited
      return { all, edited: all.filter((path) => edited.has(toRepoPath(repo.root, path))) }
    })
  }

  /**
   * The files a planned undo would take something of the user's from (`holdsTheirs`): what they
   * did between two of the turns, and since the last. Only what came after the version a file
   * goes back to, which has the rest.
   */
  private async ownEdits(
    repo: Repo,
    { write, remove, recorded }: Plan,
    undo: UndoneTurn[],
  ): Promise<Set<string>> {
    const { sha: now } = this.last ?? (await this.take('before restoring'))
    // By turns: what a turn did, and what was done from its end to the next one's start.
    const steps = undo.flatMap(({ before, after }, i) => [
      { from: before, to: after },
      { from: after, to: undo[i + 1]?.before ?? now },
    ])
    const args = ['diff-tree', '--stdin', '--always', '-r', '-z']
    const pairs = (some: typeof steps) => some.map(({ from, to }) => `${to} ${from}\n`).join('')

    // Mostly there's nothing: the same tree, or git names other files, without reading much.
    const treeOf = (sha: string) => recorded.get(sha)?.tree ?? sha
    const gaps = steps.filter(({ from, to }, i) => i % 2 === 1 && treeOf(from) !== treeOf(to))
    const touched = new Set<string>()
    for (const batch of chunk(gaps, GAP_CHUNK)) {
      const options = { workTree: false, input: pairs(batch) }
      const out = await this.git(repo, [...args, '--name-only'], options)
      for (const path of splitNul(out)) touched.add(path)
    }
    const missed = new Map([...recorded].map(([sha, { left }]) => [sha, new Set(left.paths)]))
    const files = [...write.keys(), ...remove.keys()].filter(
      (file) => touched.has(file) || [...missed.values()].some((paths) => within(file, paths)),
    )

    // What the steps that changed a file made of it: its mode and contents, or '' for none.
    const became = new Map(files.map((file) => [file, new Map<number, string>()]))
    for (const batch of chunk(files)) {
      const options = { workTree: false, input: pairs(steps) }
      const fields = splitNul(await this.git(repo, [...args, '--raw', '--', ...batch], options))
      let step = -1
      for (let i = 0; i < fields.length; i++) {
        // Each step starts with the version's name.
        if (!fields[i].startsWith(':')) {
          step++
          continue
        }
        const [, mode, , blob, status] = fields[i].split(' ')
        became.get(fields[++i])?.set(step, status === 'D' ? '' : `${mode} ${blob}`)
      }
      if (step !== steps.length - 1) throw new Error('git diff-tree failed: an answer is missing')
    }

    return new Set(
      files.filter((file) => {
        const back = write.get(file)
        const source = back?.source ?? remove.get(file)
        const first = undo.findIndex(({ before }) => before === source)
        let held = back ? `${back.mode} ${back.blob}` : ''
        const states: (string | null)[] = [held]
        for (let i = Math.max(first, 0) * 2; i < steps.length; i++) {
          held = became.get(file)?.get(i) ?? held
          states.push(within(file, missed.get(steps[i].to) ?? new Set()) ? null : held)
        }
        return holdsTheirs(states)
      }),
    )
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
   * - a file that would be lost, as the checkpoint its redo uses (for a redo, its own) can't
   *   speak for it, such as one ignored since;
   * - a file that a repository around the project ignores (`theirs`);
   * - what a link the user put in a folder's place leads to, and the link;
   * - a folder that stands where a file goes (or a file where a folder goes), when something in
   *   it isn't the turn's own work, left as the turn left it.
   *
   * What the project is like now is what the last snapshot has, so the caller takes one first.
   */
  private async plan(
    repo: Repo,
    sha: string,
    paths: string[],
    { since, undo = [], back, redo = [] }: RestoreOptions,
  ): Promise<Plan> {
    const plan: Plan = {
      write: new Map(),
      remove: new Map(),
      left: new Map(),
      forget: new Set(),
      edited: new Set(),
      recorded: new Map(),
    }
    const files = [...new Set(paths.map((path) => toRepoPath(repo.root, path)))]
    if (files.length === 0 && undo.length === 0) return plan
    const { write, remove, left } = plan
    const leave = (file: string, name: string, why: LeftAlone['why']) => {
      write.delete(file)
      remove.delete(file)
      left.set(file, { name, why })
    }

    // The checkpoints that may say how each file should be: the first that can wins.
    const sources = new Map<string, string[]>(files.map((file) => [file, []]))
    const last = this.last ?? (await this.take('before restoring'))
    const asked: [string, string[]][] = [
      [sha, files],
      [last.sha, files],
    ]
    if (since) asked.push([since, files])
    for (const { before, after, paths: changed } of undo) {
      const its = changed.map((path) => toRepoPath(repo.root, path))
      for (const file of its) sources.get(file)?.push(before)
      asked.push([before, its], [after, []])
    }
    // Where the files are afterwards, or for an undo, after its redo. What that can't say of a file
    // that is there would be lost: it stays.
    const way = undo.length > 0 ? (back ?? last.sha) : sha
    asked.push([way, files])
    for (const { before, paths: changed } of redo) {
      asked.push([before, changed.map((path) => toRepoPath(repo.root, path))])
    }
    for (const from of sources.values()) if (from.length === 0) from.push(sha)

    const recorded = await this.recorded(repo, asked)
    plan.recorded = recorded
    const at = (from: string, file: string) => recorded.get(from)?.entries.get(file)
    const opened = new Map([...recorded].map(([from, { left }]) => [from, new Map(left.opened)]))
    // A repository there is nothing to a redo: it puts back what the undo took, by what is in each
    // file (below). What its own version has as a link, the undo didn't touch.
    const isRedo = redo.length > 0
    const isLink = (from: string, path: string) => at(from, path)?.mode === LINK
    const without = new Set(recorded.get(way)?.left.paths)
    const nested = await this.nested(
      repo,
      files,
      (file, path) =>
        isRedo
          ? isLink(sha, path)
          : (path !== file && without.has(path)) ||
            [sha, last.sha, way, ...(sources.get(file) ?? [])].some((from) => isLink(from, path)),
      (file, path) =>
        isRedo || sources.get(file)?.every((from) => opened.get(from)?.has(path)) === true,
    )
    for (const [file, folder] of nested) {
      if (!isRedo || !isLink(sha, folder)) leave(file, folder, 'repository')
    }
    const missed = new Set(recorded.get(last.sha)?.left.paths)
    // What the end of a turn had to leave out isn't among what the turn changed, though it may
    // have: say so, unless it's as it was.
    for (const { before, after } of undo) {
      const had = new Set(recorded.get(before)?.left.paths)
      const untold = (recorded.get(after)?.left.paths ?? []).filter(
        (path) => !had.has(path) && !sources.has(path),
      )
      if (untold.length === 0) continue
      const [then, now] = await Promise.all(
        [before, last.sha].map((from) => this.listed(repo, from, untold)),
      )
      for (const [path, entry] of then) {
        if (!sameEntry(now.get(path), entry) || within(path, missed))
          leave(path, path, 'unrecorded')
      }
    }
    const leftOut = new Map(
      [...recorded].map(([from, { left: out }]) => [
        from,
        { paths: new Set(out.paths), ignored: new Set(out.ignored) },
      ]),
    )
    const saysHow = (from: string, file: string) => {
      const out = leftOut.get(from)
      if (!out || within(file, out.paths)) return false
      return at(from, file) !== undefined || !ignoredBy(file, out.ignored)
    }
    // What has each file as an undo left it. A turn's start that can't say how the file was didn't
    // decide that: the next turn's may have.
    const leftBy = new Map<string, string[]>()
    for (const { before, paths: changed } of redo) {
      for (const path of changed) {
        const file = toRepoPath(repo.root, path)
        const from = leftBy.get(file)
        if (!from) leftBy.set(file, [before])
        else if (!from.some((each) => saysHow(each, file))) from.push(before)
      }
    }
    for (const file of files) {
      const from = leftBy.get(file) ?? (since ? [since] : [])
      const asLeft = from.some((each) => sameEntry(at(each, file), at(last.sha, file)))
      if (from.length > 0 && !asLeft) plan.edited.add(file)
    }

    const disk = new Map<string, OnDisk>()
    await inBatches(files, async (file) => {
      if (nested.has(file)) return
      const now = await onDisk(repo.root, file, at(last.sha, file) !== undefined)
      // One that isn't there and never was needs nothing.
      if (now.kind !== 'nothing' || sources.get(file)?.some((from) => at(from, file))) {
        disk.set(file, now)
      }
    })
    const unknown = new Map<string, Map<string, string>>()
    for (const from of new Set([...sources.values()].flat())) {
      const its = [...disk.keys()].filter((file) => sources.get(file)?.includes(from))
      const about = recorded.get(from)
      const blobNow = (file: string) => at(last.sha, file)?.blob ?? ''
      if (!about) continue
      unknown.set(from, await this.unknownAt(repo, from, about, its, disk, blobNow, undo))
    }

    const wanted = new Map<string, { source: string; entry: Entry | undefined }>()
    for (const file of disk.keys()) {
      const from = sources.get(file) ?? [sha]
      const name = unknown.get(from[0])?.get(file)
      if (name !== undefined) {
        leave(file, name, 'unrecorded')
        if (undo.length > 0 && !at(from[0], file)) plan.forget.add(file)
      }
      const source = from.find((each) => !unknown.get(each)?.has(file))
      if (source) wanted.set(file, { source, entry: at(source, file) })
    }

    // Files that may not be as the last snapshot has them: ask what's in them.
    const doubtful = new Set<string>()
    const small: string[] = []
    for (const file of wanted.keys()) {
      const now = disk.get(file)
      if (now?.kind !== 'file') continue
      const same = at(last.sha, file) && now.info.ctimeMs < last.began && !within(file, missed)
      if (same) continue
      doubtful.add(file)
      if (now.info.size <= MAX_FILE_BYTES) small.push(file)
    }
    const hashes = await this.hashes(repo, small)
    const contents = (file: string) =>
      doubtful.has(file) ? hashes.get(file) : at(last.sha, file)?.blob
    const isAt = (from: string, file: string) =>
      contents(file) !== undefined && contents(file) === at(from, file)?.blob

    const needs = new Map<string, string>()
    const folders: string[] = []
    const behind = new Map<string, string>()
    await inBatches([...wanted], async ([file, { source, entry }]) => {
      const now = disk.get(file)
      if (now?.kind === 'closed') return leave(file, file, 'unrecorded')
      if (now?.kind === 'file') {
        // Windows has no permission to run a file: git goes by what it recorded.
        const mode = now.info.mode & 0o100 ? '100755' : '100644'
        const right = doubtful.has(file)
          ? isAt(source, file) && (IS_WINDOWS || mode === entry?.mode)
          : sameEntry(at(last.sha, file), entry)
        if (right) return
        const held = [...recorded.keys()].some((from) => isAt(from, file))
        const says = saysHow(way, file)
        const free = held && says && !(IS_WINDOWS && (await inUse(join(repo.root, file))))
        const isLeftOut = within(file, leftOut.get(way)?.paths ?? missed)
        if (!free) return leave(file, file, says || isLeftOut ? 'unrecorded' : 'ignored')
      }
      if (now?.kind === 'behind-link') behind.set(file, now.link)
      if (entry) {
        write.set(file, { source, ...entry })
        if (now?.kind === 'folder') folders.push(file)
        if (now?.kind === 'taken') needs.set(file, now.file)
      } else if (now && ['file', 'link', 'behind-link'].includes(now.kind)) remove.set(file, source)
    })

    const theirs = await this.theirs(repo.root, [...write.keys(), ...remove.keys()])
    for (const [file, name] of theirs) leave(file, name, 'ignored')
    // The user moved a folder and left a link: its files aren't here, and the link is theirs. One
    // that a turn made goes, and then so does what is behind it. On Windows no checkpoint has
    // links (`leftOut`): there it's a turn's when nothing was left of the folder after it.
    const byTurn = new Set(remove.keys())
    for (const link of IS_WINDOWS ? new Set(behind.values()) : []) {
      for (const { before, after } of undo) {
        const [had, has] = await Promise.all(
          [before, after].map((from) => this.listed(repo, from, [link])),
        )
        if (had.size > 0 && has.size === 0) byTurn.add(link)
      }
    }
    for (const [file, link] of behind) {
      const isPlanned = write.has(file) || remove.has(file)
      if (isPlanned && !byTurn.has(link)) leave(file, link, 'repository')
    }

    // Between two of the turns, the user can have put a folder where the first had a file, or the
    // reverse. Only one of them can be there, and the later one is the user's.
    const order = undo.map(({ before }) => before)
    const turnOf = (file: string) => order.indexOf(write.get(file)?.source ?? sha)
    for (const file of [...write.keys()]) {
      while (write.has(file)) {
        const above = within(file, write)
        if (above === null || above === file) break
        leave(turnOf(file) > turnOf(above) ? above : file, above, 'added')
      }
    }

    // A folder goes for a file only when all in it goes too, just as the turn (for a redo, the
    // undo) left it.
    const work = redo.length > 0 ? redo.map(({ before }) => before) : since ? [since] : []
    const going = (file: string) => remove.has(file) && work.some((from) => isAt(from, file))
    for (const folder of folders) {
      if (await holdsOnly(repo.root, folder, going)) continue
      for (const file of [...write.keys(), ...remove.keys()]) {
        if (file === folder || file.startsWith(`${folder}/`)) leave(file, folder, 'added')
      }
    }
    for (const [file, inTheWay] of needs) {
      if (write.has(file) && !remove.has(inTheWay)) leave(file, inTheWay, 'added')
    }
    await this.requireHeld(repo, [...write.values()])
    // A repository one of the turns deleted, or started over, is gone with its commits: the one
    // there now, if any, doesn't have them. Not when the user did that after the turn.
    for (const { before, after } of undo) {
      for (const [folder, commit] of opened.get(before) ?? []) {
        const then = opened.get(after)?.get(folder)
        if (then === commit) continue
        const isThere = await this.linkedCommit(repo, folder, commit || 'HEAD')
        const byTurn = !then || (await this.linkedCommit(repo, folder, then))
        if (!isThere && byTurn && !left.has(folder)) left.set(folder, { name: folder, why: 'lost' })
      }
    }
    return plan
  }

  /**
   * Those of `files` that are the user's or their app's to change, such as a local database or
   * uploads, each with what to call it: the file, or the ignored folder it's in. When the
   * project is a folder in a repository, the ignore files above it say so, and git doesn't read
   * those for the shadow repo: a checkpoint has such files like any other. So whatever is there
   * now stays. One that is gone comes back.
   *
   * This only ever takes files off the plan, so what goes wrong here leaves an undo as it would be
   * without it. `restore` asks again what `changes` did, and goes by that answer if it gets none.
   */
  private async theirs(root: string, files: string[]): Promise<Map<string, string>> {
    const top = await repositoryAbove(root)
    if (!top) return new Map()
    const there = new Map<string, string>()
    await inBatches(files, async (file) => {
      // What SQLite keeps beside a database goes with it: an old one would damage a newer database.
      const database = file.replace(/-(wal|shm|journal)$/, '')
      const info = await lstat(join(root, database)).catch(() => null)
      if (database !== file && info?.isFile()) {
        there.set(file, database)
        return
      }
      // A link where one of its folders was stands for it: putting the file back would remove that.
      for (const path of upTo(file)) {
        const now = await lstat(join(root, path)).catch(() => null)
        if (now?.isDirectory() && path !== file) continue
        if (now) there.set(file, path)
        return
      }
    })
    if (there.size === 0) return new Map()
    const asked = [...new Set([...there.values()].flatMap(upTo))]
    // Its own limit ends git, but not one that waits for a disk.
    const late = sleep(ASK_MS, null, { ref: false })
    const answer = await Promise.race([this.ignoredFromAbove(root, top, asked), late])
    this.ignoredAround = answer ?? this.ignoredAround
    const found = new Map<string, string>()
    for (const [file, path] of there) {
      const name = within(path, this.ignoredAround)
      if (name) found.set(file, file.startsWith(`${name}/`) ? name : file)
    }
    return found
  }

  /**
   * Those of `paths` that the repository at `top` ignores by an ignore file above the project; not
   * what it tracks. None when it would ignore new files as well: a home folder kept in git
   * ignores all it isn't told of. Null when it can't say.
   */
  private async ignoredFromAbove(
    root: string,
    top: string,
    paths: string[],
  ): Promise<Set<string> | null> {
    // Not the project's own, nor `.git/info/exclude`; the user's for all repositories is absolute.
    const isAbove = (rules: string) =>
      !isAbsolute(rules) && isInside(resolve(top, dirname(rules)), root)
    const out = await this.checkIgnore(root, [...NEW_FILES, ...paths]).catch(() => null)
    if (out === null) return null
    const fields = out.split('\0')
    const found = new Set<string>()
    for (let i = 0; i + 3 < fields.length; i += 4) {
      const [rules, , rule, path] = fields.slice(i, i + 4)
      if (!rule.startsWith('!') && isAbove(rules)) found.add(path.slice('./'.length))
    }
    return NEW_FILES.every((file) => found.has(file)) ? new Set() : found
  }

  /**
   * What `git check-ignore -v` prints in the user's own repository: for each path the ignore file,
   * line and rule that decide. It only reads, and runs no program that settings there can name
   * once `core.fsmonitor` is off. Git finds the repository itself, to refuse somebody else's.
   */
  private async checkIgnore(root: string, paths: string[]): Promise<string> {
    const env = await this.env
    this.gitBin ??= await findGit(env)
    const git = this.gitBin
    if (!git) throw new Error('git was not found on PATH')
    const args = ['-c', 'core.fsmonitor=false', 'check-ignore', '-z', '-v', '--stdin']
    const options = { cwd: root, env, maxBuffer: MAX_READ, ...readLimit(ASK_MS) }
    return new Promise((ok, fail) => {
      const child = execFile(git, args, options, (error, stdout) => {
        // It ends with 1 when no rule goes for any.
        if (error && error.code !== 1) fail(error)
        else ok(stdout)
      })
      // A ":" at the start would mean something to git.
      endInput(child, paths.map((path) => `./${path}\0`).join(''))
    })
  }

  /** Fails when the store has lost any of `entries`, which `checkout` would find out halfway. */
  private async requireHeld(repo: Repo, entries: (Entry & { source: string })[]): Promise<void> {
    const asked = [...new Set(entries.map(({ blob }) => blob))]
    if (asked.some((blob) => !this.held.has(blob))) {
      const input = `${asked.join('\n')}\n`
      const out = await this.git(repo, ['cat-file', '--batch-check'], { workTree: false, input })
      const lines = new Set(out.split('\n'))
      this.held = new Set(asked.filter((blob) => !lines.has(`${blob} missing`)))
    }
    const lost = entries.find(({ blob }) => !this.held.has(blob))
    if (lost) throw damaged(lost.source)
  }

  /**
   * The files among `files` that were in the project at checkpoint `sha` without it holding
   * them as they were, each with what to call it: the file, or the outermost folder it goes for.
   * Undoing a turn that made git stop ignoring a folder would otherwise delete all of it, since
   * the checkpoint before the turn knows nothing of the folder.
   *
   * The snapshot itself says what it left out (`LeftOut`). For an undo, that goes for a file
   * git ignored then, too. Whether a turn made a file in an ignored folder or found it there
   * can't be told, so those count too, and so does one the turn seems to have moved out of
   * where it was ignored: it hasn't changed since before the checkpoint. An older Gui's
   * snapshot doesn't say what was ignored. Its turn can have made git see any file it added if
   * it changed an ignore file that was there; one it made, as in a new project, hides files.
   */
  private async unknownAt(
    repo: Repo,
    sha: string,
    { at, left, entries }: Recorded,
    files: string[],
    disk: Map<string, OnDisk>,
    blobNow: (file: string) => string,
    undo: UndoneTurn[],
  ): Promise<Map<string, string>> {
    const unknown = new Map<string, string>()
    const paths = new Set(left.paths)
    for (const file of files) {
      const name = within(file, paths)
      if (name) unknown.set(file, name)
    }
    const absent = files.filter((file) => !entries.has(file) && !unknown.has(file))
    if (undo.length === 0 || absent.length === 0) return unknown
    const isRules = (path: string) => posix.basename(path).toLowerCase() === '.gitignore'
    const rules = undo.flatMap((turn) => (turn.before === sha ? turn.paths.filter(isRules) : []))
    const hadRules = rules.some((path) => entries.has(toRepoPath(repo.root, path)))
    const said = left.ignored ?? (hadRules ? [ANY] : [])
    // A name that stands for many (`shorten`) goes for files nothing ignored, too. Only a turn
    // that changed the rules is in doubt for those: any other made them itself.
    const isSure = (name: string) => rules.length > 0 || !name.includes('*')
    const ignored = new Set(said.filter(isSure))
    for (const file of absent) {
      const name = ignoredBy(file, ignored)
      if (name) unknown.set(file, name)
    }
    // Nothing was moved out of there if it all still is, and no folder has changed since.
    const isAsItWas = async (name: string) => {
      const info = await lstat(join(repo.root, name)).catch(() => null)
      return isSure(name) && info !== null && !(info.isDirectory() && info.mtimeMs >= at)
    }
    if (left.ignored && !(await Promise.all(said.map(isAsItWas))).includes(false)) return unknown

    const older = absent.filter((file) => {
      const there = disk.get(file)
      return !unknown.has(file) && there?.kind === 'file' && there.info.ctimeMs < at
    })
    if (older.length === 0) return unknown
    // Moving a folder leaves its files' times as they were: those are the checkpoint's own.
    const tree = splitNul(await this.git(repo, ['ls-tree', '-r', '-z', sha])).map(parseEntry)
    const blobs = new Set(tree.map(([, { blob }]) => blob))
    const folders = new Set(ancestorDirs(tree.map(([path]) => path)))
    const names = new Set<string>()
    for (const file of older) {
      if (blobs.has(blobNow(file))) continue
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

  /**
   * What checkpoints say about files. All in one git process if it can be: starting one is most
   * of what an undo costs, above all on Windows. Folders of very many files make for more than
   * Gui takes in at once, and then it's fewer checkpoints at a time.
   */
  private async recorded(
    repo: Repo,
    asked: Iterable<[sha: string, files: string[]]>,
  ): Promise<Map<string, Recorded>> {
    const paths = new Map<string, Set<string>>()
    for (const [sha, files] of asked) {
      assertSha(sha)
      const all = paths.get(sha) ?? new Set()
      paths.set(sha, all)
      for (const path of [...files, ...ancestorDirs(files)]) all.add(path)
    }
    const wanted = [...paths].map(([sha, all]) => {
      const above = ancestorDirs([...all]).map((folder) => `${folder}/`)
      // Git reads the names a line at a time.
      const odd = above.filter((folder) => folder.includes('\n'))
      const folders = all.size > 0 ? ['', ...above.filter((folder) => !odd.includes(folder))] : []
      return { sha, all, odd, folders }
    })
    const found = new Map<string, Recorded>()
    let objects: (string | null)[] = []
    let atOnce = wanted.length
    for (const [i, { sha, all, odd, folders }] of wanted.entries()) {
      while (objects.length === 0) {
        const next = wanted
          .slice(i, i + atOnce)
          .flatMap((each) => [each.sha, ...each.folders.map((folder) => `${each.sha}:${folder}`)])
        const most = atOnce === 1 ? MAX_BUFFER : MAX_READ
        objects = await this.objects(repo, next, most).catch((error: Error) => {
          const tooMuch = errorCode(error.cause) === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
          if (!tooMuch || atOnce === 1) throw error
          atOnce = Math.ceil(atOnce / 2)
          return []
        })
      }
      const [commit, ...trees] = objects.splice(0, folders.length + 1)
      const entries = new Map<string, Entry>()
      const listed = new Set([''])
      folders.forEach((folder, i) => {
        const asked = (name: string) => all.has(`${folder}${name}`)
        for (const [name, entry] of parseTree(trees[i] ?? '', sha.length / 2, asked)) {
          if (entry.mode === '40000') listed.add(`${folder}${name}/`)
          else entries.set(`${folder}${name}`, entry)
        }
      })
      // Not a file that wasn't there, but one git can't say anything about.
      const lost = folders.some((folder, i) => trees[i] === null && listed.has(folder))
      if (!commit || lost) throw damaged(sha)
      if (odd.length > 0) {
        for (const [path, entry] of await this.listed(repo, sha, odd)) {
          if (entry.mode !== '040000' && all.has(path)) entries.set(path, entry)
        }
      }
      const at = Number(/^committer .* (\d+) [+-]\d+$/m.exec(commit)?.[1] ?? 0) * 1000
      const note = commit.split('\n').findLast((line) => line.startsWith(LEFT_OUT))
      const left: LeftOut = note ? JSON.parse(utf8(note.slice(LEFT_OUT.length))) : { paths: [] }
      const tree = commit.slice('tree '.length, commit.indexOf('\n'))
      found.set(sha, { at, tree, left, entries })
    }
    return found
  }

  /** What checkpoint `sha` has at `paths`: what's in it for a folder with a "/" at the end. */
  private async listed(repo: Repo, sha: string, paths: string[]): Promise<Map<string, Entry>> {
    const found = new Map<string, Entry>()
    for (const batch of chunk(paths)) {
      const out = await this.git(repo, ['ls-tree', '-z', sha, '--', ...batch])
      for (const [path, entry] of splitNul(out).map(parseEntry)) found.set(path, entry)
    }
    return found
  }

  /**
   * What is in git's objects `names`, a character for each byte; null for one it doesn't have.
   * Fails when they come to more than `most` bytes.
   */
  private async objects(repo: Repo, names: string[], most: number): Promise<(string | null)[]> {
    const out = await this.git(repo, ['cat-file', '--batch', '--buffer'], {
      workTree: false,
      input: `${names.join('\n')}\n`,
      encoding: 'latin1',
      maxBuffer: most,
    })
    const found: (string | null)[] = []
    for (let at = 0; at < out.length; ) {
      const end = out.indexOf('\n', at) + 1
      const size = /^[0-9a-f]+ [a-z]+ (\d+)\n$/.exec(out.slice(at, end))?.[1]
      found.push(size ? out.slice(end, end + Number(size)) : null)
      at = size ? end + Number(size) + 1 : end
    }
    if (found.length !== names.length) throw new Error('git cat-file failed: an answer is missing')
    return found
  }

  /**
   * The paths among `files` that are in a folder with a git repository of its own, each with
   * that folder (the outermost). Git records such a folder as a link to its commit, never as
   * its files, so Gui has nothing to put back there and no business removing it: checking a
   * link out can delete a file standing in its place, and checking a file out over a
   * repository deletes the repository. A folder counts when `isLink` says so of it for that file
   * (a checkpoint, or the last snapshot, where it stays a link even after its `.git` is
   * deleted), or when it holds a `.git` now, however it was recorded. A path that is itself a
   * folder now, with a repository somewhere in it, counts too: checking a file (or a symlink)
   * out there deletes the whole folder.
   *
   * Not so for the files in a folder that was recorded as files with its repository there
   * (`isOpened`, `openUp`): putting those back leaves its `.git` as it is. All of them or none:
   * when one of the files has to stay, so do the others.
   */
  private async nested(
    repo: Repo,
    files: string[],
    isLink: (file: string, path: string) => boolean,
    isOpened: (file: string, path: string) => boolean,
  ): Promise<Map<string, string>> {
    const held = new Set<string>()
    await inBatches([...new Set([...files, ...ancestorDirs(files)])], async (path) => {
      const info = await lstat(join(repo.root, path, '.git')).catch(() => null)
      if (info) held.add(path)
    })
    const found = new Map<string, string>()
    await inBatches(files, async (file) => {
      const folder =
        upTo(file).find(
          (path) => isLink(file, path) || (held.has(path) && !isOpened(file, path)),
        ) ?? (await repositoryIn(repo.root, file))
      if (folder) found.set(file, folder)
    })
    const folders = new Set(found.values())
    for (const file of files) {
      const folder = within(file, folders)
      if (folder) found.set(file, folder)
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
   *
   * `early` (`storeEarly`) takes any number of files, and stores the lists of the folders they
   * are in too, or `write-tree` makes a new file for each. Returns whether all went well.
   */
  private async pack(repo: Repo, files: string[], early = false): Promise<boolean> {
    const enough = early ? 1 : PACK_FROM_FILES
    if (files.length < enough) return false
    const began = Date.now()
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
      if (plain.length < enough) return false
      const settings = ['pack.compression=1', 'fastimport.unpackLimit=0']
      await this.git(
        repo,
        [
          ...settings.flatMap((each) => ['-c', each]),
          'fast-import',
          '--quiet',
          '--depth=0',
          // Cut short, as when Gui is killed, it fails: a commit is never given its branch.
          ...(early ? ['--done'] : []),
        ],
        { workTree: false, input: blobs(repo.root, plain, attributes, early) },
      )
      return true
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
      await this.releasePacks(repo, (marked) => marked >= began)
      return false
    }
  }

  /**
   * Lets `gc` have the packs of a `fast-import` (`pack`) that was killed before it did so itself:
   * until it ends, each has a `.keep` that says "fast-import", and `gc` never touches those. Only
   * that mark goes, never a pack, and only when `isOver` says so of the time it was made.
   */
  private async releasePacks(repo: Repo, isOver: (marked: number) => boolean): Promise<void> {
    const packs = join(repo.gitDir, 'objects', 'pack')
    for (const name of await readdir(packs).catch(() => [])) {
      if (!name.endsWith('.keep')) continue
      const mark = join(packs, name)
      const [info, by] = await Promise.all([stat(mark), readFile(mark, 'utf8')]).catch(() => [])
      if (!info || by !== 'fast-import' || !isOver(info.mtimeMs)) continue
      await rm(mark, { force: true }).catch(() => {})
    }
  }

  /**
   * Removes the locks that a `gc` killed in the middle (a crash, a power cut) left in the store.
   * Git never does, and every later prune would fail on them: most before it drops anything, so
   * that the store only grows.
   *
   * None that a git may still hold: two writing the same refs could lose some. Those here are a
   * day old, and git holds one for a moment. It may have slept with the computer meanwhile, so
   * they get a moment more to go. `gc` can outlive Gui, and take longer: as long as there is a
   * process with the number it noted, all of them stay. Windows also refuses to delete an open file.
   */
  private async clearLocks(repo: Repo): Promise<void> {
    const old = async () => {
      const refs = await readdir(join(repo.gitDir, 'refs'), { recursive: true }).catch(() => [])
      const locks = [
        'gc.pid.lock',
        'packed-refs.lock',
        // Not a lock by name, but git stops at one all the same.
        'packed-refs.new',
        join('objects', 'info', 'commit-graph.lock'),
        ...refs.filter((name) => name.endsWith('.lock')).map((name) => join('refs', name)),
      ].map((name) => join(repo.gitDir, name))
      const infos = await Promise.all(locks.map((lock) => stat(lock).catch(() => null)))
      const before = Date.now() - PRUNE_GRACE_S * 1000
      return locks.filter((_, i) => (infos[i]?.mtimeMs ?? before) < before)
    }
    if ((await old()).length === 0) return
    await sleep(LOCK_WAIT_MS)
    for (const name of ['gc.pid', 'gc.pid.lock']) {
      const noted = await readFile(join(repo.gitDir, name), 'utf8').catch((error: unknown) =>
        hasCode(error, ['ENOENT']) ? '' : null,
      )
      // A power cut can leave one empty.
      const pid = noted === null ? null : Number.parseInt(noted, 10)
      if (pid === null || (pid > 0 && !isOver(pid))) return
    }
    for (const lock of await old()) await rm(lock, { force: true }).catch(() => {})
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
   * failure (a full disk, a broken store) is what's reported. An ignore file it can't read is
   * reported too, not left out: without its rules, `add` would record what the project ignores.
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
        if (found.some((path) => posix.basename(path) === '.gitignore')) throw error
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
    })
    if (found.size > 0) return [...found]
    // Opening them went well, so ask git: it reads a file whole, through the project's filters.
    // Unless git can't do it for anything.
    const works = await this.git(repo, ['hash-object', '--stdin'], { input: '' }).catch(() => null)
    if (works === null) return []
    const read = await this.hashes(repo, readable)
    const failed = readable.filter((path) => !read.has(path))
    const still = await Promise.all(failed.map((path) => accessTo(join(repo.root, path))))
    return failed.filter((_, i) => still[i] !== 'gone')
  }

  /**
   * The name git would record each file's contents under, without recording them. A file it
   * can't read has none.
   */
  private async hashes(repo: Repo, files: string[]): Promise<Map<string, string>> {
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
    for (const batch of chunk(files)) await hash(batch)
    return found
  }

  /**
   * What snapshots leave out of what git would add: files that may hold secrets (named
   * anywhere in the project, tracked or not), new or changed files over the size limit,
   * folders holding a repository of their own that has no commit yet, and (on Windows)
   * directory junctions/symlinks that Git for Windows would otherwise walk into. Then folders it
   * can't look into (`closed`), which git skips by itself, with a warning. It only warns of an
   * ignore file it can't read, too, and goes on without its rules: this fails instead. Of the
   * new and changed files that are left, `small` has the ones to `pack`: those that changed since
   * `storeEarly` began (`since`), or all. For `storeEarly` itself it's null.
   */
  private async leftOut(
    repo: Repo,
    { files, links }: { files: string[]; links: Map<string, string> },
    since: number | null = 0,
  ): Promise<{
    secrets: string[]
    large: string[]
    small: string[]
    noCommit: string[]
    linkedDirs: string[]
    closed: string[]
    ignored: string[]
  }> {
    const warnings: string[] = []
    // `matching`: a folder stands for all in it only when a rule ignores the folder itself.
    const status = ['status', '--porcelain', '-z', '--untracked-files=all', '--ignored=matching']
    // Without looking into nested repositories; see `index`.
    status.push('--ignore-submodules=all', '--no-renames')
    const all = [...files]
    // `status` says nothing of these, even when a file has taken a repository's place.
    const changed = [...links.keys()]
    const ignored: string[] = []
    // Two letters for each: how the index differs from git's last commit (nothing here), and
    // the disk from the index.
    for (const line of splitNul(await this.git(repo, status, { warnings }))) {
      const path = line.slice(3)
      if (line.startsWith('!!')) {
        // A name that says secret is one no snapshot ever has.
        if (!mayHoldSecrets(path)) ignored.push(path.replace(/\/$/, ''))
        continue
      }
      if (line.startsWith('??')) all.push(path)
      if (line[1] !== ' ') changed.push(path)
    }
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
    const candidates = changed.filter(
      (path) => !mayHoldSecrets(path) && !isUnderAny(path, linkedSet),
    )
    for (let i = 0; i < candidates.length; i += 64) {
      const batch = candidates.slice(i, i + 64)
      const infos = await Promise.all(
        batch.map((path) => lstat(join(repo.root, path)).catch(() => null)),
      )
      batch.forEach((path, j) => {
        const info = infos[j]
        if (!info?.isFile()) return
        if (info.size > MAX_FILE_BYTES) large.push(path)
        else if (info.size <= PACK_FILE_BYTES && info.ctimeMs >= (since ?? 0)) small.push(path)
      })
    }
    // Git lists a new folder with a repository of its own as one entry, "name/", and records
    // it as a pointer to that repository's commit. With no commit yet (a fresh `git init`)
    // there is nothing to point to, and adding it would fail the snapshot of the whole
    // project: git itself says which it can't add.
    const noCommit: string[] = []
    for (const path of candidates) {
      // `storeEarly` asks for `small` alone, and even a dry run writes an index.
      if (since === null || !path.endsWith('/')) continue
      const dir = path.slice(0, -1)
      const addable = await this.git(repo, ['add', '--dry-run', '--', dir]).then(
        () => true,
        () => false,
      )
      if (!addable) noCommit.push(dir)
    }
    const closed: string[] = []
    if (warnings.length > 0) {
      const found = await closedIn(repo.root)
      const rules = warnings.some((text) => text.includes('.gitignore')) && found.rules.at(0)
      if (rules) throw new Error(`git add failed: ${rules} can’t be read`)
      closed.push(...found.folders)
    }
    return { secrets, large, small, noCommit, linkedDirs, closed, ignored }
  }

  /**
   * What the last snapshot recorded: its `files`, and `links`, those of them that are a folder
   * with a repository of its own, each with the commit it recorded. `add` would run `git
   * status` inside each link to see whether it changed, and that repository's own config can
   * name a program status runs (a filter for its files), so `updateLinks` records them instead.
   *
   * One with a symlink or a file where a folder above it was is dropped from the shadow index
   * here: `add` records what is there now, which leaves no place for it, and git stops at a
   * link it would reach through a symlink.
   */
  private async index(repo: Repo): Promise<{ files: string[]; links: Map<string, string> }> {
    const files: string[] = []
    const links = new Map<string, string>()
    const replaced: string[] = []
    for (const entry of splitNul(await this.git(repo, ['ls-files', '-z', '--stage']))) {
      const link = entry.slice(entry.indexOf('\t') + 1)
      if (!entry.startsWith(`${LINK} `)) {
        files.push(link)
        continue
      }
      const above = await Promise.all(
        ancestorDirs([link]).map((dir) =>
          lstat(join(repo.root, dir)).then(
            (info) => info.isDirectory(),
            () => true,
          ),
        ),
      )
      if (above.includes(false)) {
        replaced.push(link)
        continue
      }
      files.push(link)
      links.set(link, entry.split(' ')[1])
    }
    for (const batch of chunk(replaced)) {
      await this.git(repo, ['update-index', '--force-remove', '--', ...batch])
    }
    return { files, links }
  }

  /**
   * Has git record the files of a folder with a repository of its own, instead of a link to its
   * commit, when the app that's open is in it: the agent works there, and a link says nothing of
   * what it changed. A folder once recorded so stays so, for the undo of earlier turns. Returns
   * those folders, outermost first, and takes them out of `index`'s links.
   *
   * It takes one file under the folder in the index. Git then lists the folder like any other,
   * with the ignore files in it, never opens its `.git`, and `add` drops that file again. Other
   * repositories stay links: a project can hold very many (worktrees, a folder of clones). So
   * does one the project ignores, whose files git wouldn't list.
   */
  private async openUp(
    repo: Repo,
    { files, links }: { files: string[]; links: Map<string, string> },
  ): Promise<string[]> {
    const list = join(repo.gitDir, OPENED)
    const known: string[] = await readFile(list, 'utf8')
      .then(JSON.parse)
      .catch(() => [])
    const opened: string[] = []
    const seeds: string[] = []
    for (const folder of [...new Set([...known, ...(this.app ? upTo(this.app) : [])])].sort()) {
      if (!(await hasRepository(repo.root, folder))) continue
      if (!files.some((file) => file.startsWith(`${folder}/`))) {
        // It takes no `--literal-pathspecs`, and names as written all the same after the "./".
        const asked = ['check-ignore', '--quiet', '--no-index', '--', `./${folder}`]
        const ignored = await this.git(repo, asked, { literal: false }).then(
          () => true,
          () => false,
        )
        if (ignored) continue
        seeds.push(folder)
      }
      opened.push(folder)
    }
    if (seeds.length > 0) {
      const empty = (await this.git(repo, ['hash-object', '-w', '--stdin'], { input: '' })).trim()
      const entries = seeds.flatMap((folder) => [
        '--cacheinfo',
        `100644,${empty},${folder}/${SEED}`,
      ])
      // It takes the place of the folder's link, or of one above it whose repository is gone.
      await this.git(repo, ['update-index', '--add', '--replace', ...entries])
      for (const link of seeds.flatMap(upTo)) links.delete(link)
      // What `storeEarly` stored is without these.
      stored.delete(this.key)
    }
    if (opened.join('\0') !== known.join('\0')) await writeFileAtomic(list, JSON.stringify(opened))
    return opened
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
    const kept = [...links.keys()].filter((link) => !isUnderAny(link, linkedSet))
    const gone: string[] = []
    const heads: string[] = []
    const record = (some: string[]) =>
      this.git(repo, ['update-index', '--add', ...some.flatMap((head) => ['--cacheinfo', head])])
    for (const batch of chunk(kept, LINKS_AT_ONCE)) {
      const found = await Promise.all(batch.map((link) => this.linkedCommit(repo, link)))
      batch.forEach((link, i) => {
        const head = found[i]
        if (head === null) gone.push(link)
        else if (head.length === links.get(link)?.length) heads.push(`160000,${head},${link}`)
      })
    }
    // Git writes its whole index each time, so all in one go. When it can't take them together
    // (paths too long for one command, say) it's one by one, and that decides.
    for (const batch of chunk(heads, LINK_CHUNK)) {
      await record(batch).catch(async () => {
        for (const head of batch) await record([head])
      })
    }
    return gone.length ? this.add(repo, ['-A', '-f'], gone, excluded) : []
  }

  /**
   * The commit `link`'s repository has checked out (or `rev`, if it has that): '' before its
   * first, null with no repository there.
   */
  private async linkedCommit(repo: Repo, link: string, rev = 'HEAD'): Promise<string | null> {
    const gitDir = join(repo.root, link, '.git')
    // One in a folder Gui may not open is as good as there: its link stays.
    if ((await accessTo(gitDir)) === 'gone') return null
    return this.git(repo, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`], {
      workTree: false,
      gitDir,
    }).then(
      (out) => out.trim(),
      () => '',
    )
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
      // From when Gui was killed too, say. A pack being written now has a newer mark.
      await this.releasePacks(repo, (marked) => Date.now() - marked > PRUNE_GRACE_S * 1000)
      // What a `fast-import` says of itself when Gui is killed beside it.
      for (const name of await readdir(repo.gitDir)) {
        if (name.startsWith('fast_import_crash_')) await rm(join(repo.gitDir, name))
      }
      await this.clearLocks(repo)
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
      const asked = [...keep].filter((sha) => !kept.has(sha) && SHA_RE.test(sha))
      if (asked.length > 0) {
        // One git for all of them: chats can name thousands that are gone. Each answer says
        // which checkpoint it's about, and any but the two expected ends this prune before
        // it drops anything, as git failing does; it's tried again when the project next opens.
        const out = await this.git(repo, ['cat-file', '--batch-check=%(objecttype) %(rest)'], {
          workTree: false,
          input: asked.map((sha) => `${sha}^{commit} ${sha}\n`).join(''),
        })
        const answers = out.split('\n')
        if (answers.pop() !== '' || answers.length !== asked.length) {
          throw new Error(`git cat-file gave ${answers.length} answers for ${asked.length}`)
        }
        asked.forEach((sha, index) => {
          const answer = answers[index]
          if (answer === `commit ${sha}`) updates.push(`create ${KEEP_REF}${sha} ${sha}`)
          else if (answer !== `${sha}^{commit} missing` && answer !== `${sha}^{commit} ambiguous`) {
            throw new Error(`git cat-file answered ${answer} for ${sha}`)
          }
        })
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

  /** Makes the shadow repo, or what is missing of it; an `early` one leaves pruning to the snapshot. */
  private async setup(early = false): Promise<Repo> {
    const root = await realpath(this.projectRoot)
    const repo: Repo = { root, gitDir: join(this.storeDir, shadowRepoName(root)) }

    await developerTools.requireGit()
    await mkdir(this.storeDir, { recursive: true })
    // Every git call on a project's shadow repo goes through one queue, so a lock left at
    // setup is from a git process that was killed mid-commit, or as it made the repo; it would
    // block every later snapshot.
    const unlock = (name: string) => rm(join(repo.gitDir, `${name}.lock`), { force: true })
    await Promise.all([unlock('index'), unlock('config')])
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
    if (!initialized) {
      // Cleared in Settings, it has nothing any more.
      stored.delete(this.key)
      await unlock('HEAD')
      await this.git(repo, ['init', '--quiet'], { workTree: false })
    }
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

    if (early) return repo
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
    {
      workTree = true,
      literal = true,
      input,
      gitDir = repo.gitDir,
      warnings,
      encoding = 'utf8',
      maxBuffer = MAX_BUFFER,
    }: GitOptions = {},
  ): Promise<string> {
    const argv = [`--git-dir=${gitDir}`]
    if (workTree) argv.push(`--work-tree=${repo.root}`)
    if (literal) argv.push('--literal-pathspecs')
    argv.push(
      '-c',
      'user.name=gui',
      '-c',
      'user.email=gui@localhost',
      '-c',
      'core.autocrlf=false',
      // Set by the user, these two keep git from recording a file, or from seeing it change.
      '-c',
      'core.safecrlf=false',
      '-c',
      'core.ignoreStat=false',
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
    // No limit: a first save takes as long as the project is big, and one ended leaves a lock.
    const options = { cwd: repo.root, env, maxBuffer, timeout: NO_LIMIT }
    const run = () =>
      new Promise<string>((ok, fail) => {
        const child = execFile(git, argv, { ...options, encoding }, (error, stdout, stderr) => {
          if (!error) {
            if (stderr.trim()) warnings?.push(stderr)
            return ok(stdout)
          }
          // `cat-file` only reads, and `recorded` counts on this.
          if (child.killed && args[0] !== 'cat-file') unsettled.add(repo.gitDir)
          const detail = stderr.trim() || error.message
          fail(new Error(`git ${args[0] ?? ''} failed: ${detail}`, { cause: error }))
        })
        endInput(child, input)
      })
    return run().catch(async (error: Error) => {
      const isLocked = gitDir === repo.gitDir && error.message.includes('index.lock')
      if (isLocked && (await this.unlock(repo))) return run()
      throw error
    })
  }

  /**
   * Removes the lock on the shadow index that a killed git left behind, which would stop every
   * snapshot and undo until the project is opened again. False when there is none, or when it
   * may still be in use.
   *
   * Only for a call in the queue that failed because of the lock: then no other call on this
   * repo is running, and the ones before it are over with all they started. `execFile` answers
   * once everything that shares the git's output has ended, also a real git whose wrapper was
   * killed (Git for Windows starts one through the other). Not so when Gui ended the git
   * itself: then the lock stays, as `unsettled` says. Windows also refuses to delete an open file.
   */
  private unlock(repo: Repo): Promise<boolean> {
    if (unsettled.has(repo.gitDir)) return Promise.resolve(false)
    return rm(join(repo.gitDir, 'index.lock')).then(
      () => true,
      () => false,
    )
  }
}

/**
 * Keeps turns in the checkout `top`, in any tab on it or a folder in it, waiting until the
 * returned function is called. Null, holding nothing, while a turn or another pull is at it.
 */
export function holdCheckout(top: string): (() => void) | null {
  if (pulls.has(top) || [...turnSlots.keys()].some((key) => inCheckout(top, key))) return null
  let done = () => {}
  const over = new Promise<void>((resolve) => {
    done = resolve
  })
  pulls.set(top, over)
  return () => {
    pulls.delete(top)
    done()
  }
}

/** Whether `folder` is the checkout `top` or in it, whatever links or letter case lead there. */
export function inCheckout(top: string, folder: string) {
  const [around, inner] = [realpathOr(top), realpathOr(folder)]
  return around === inner || isInside(around, inner)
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
  // it, which would otherwise rewrite that repository's own index. No protocols: nothing here
  // needs a remote, but git asks one for a commit a nested repository says it only lacks (as in
  // a partial clone), with the programs that repository's config names for it.
  const out: NodeJS.ProcessEnv = {
    ...env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_ALLOW_PROTOCOL: NO_PROTOCOL,
  }
  for (const key of Object.keys(out)) {
    const name = IS_WINDOWS ? key.toUpperCase() : key
    if (STRIPPED_ENV.includes(name)) delete out[key]
  }
  return out
}

function assertSha(sha: string): void {
  if (!SHA_RE.test(sha)) throw new Error(`Invalid version ID: ${sha}`)
}

const damaged = (sha: string) => new Error(`git cat-file failed: version ${sha} is damaged`)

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

/** The top of the repository that the project at `root` is a folder in; null when it's not in one. */
async function repositoryAbove(root: string): Promise<string | null> {
  for (let dir = root; ; dir = dirname(dir)) {
    if (await lstat(join(dir, '.git')).catch(() => null)) return dir === root ? null : dir
    if (dirname(dir) === dir) return null
  }
}

function samePath(a: string, b: string): boolean {
  const left = resolve(a)
  const right = resolve(b)
  return IS_WINDOWS ? left.toLowerCase() === right.toLowerCase() : left === right
}

/** The outermost of `names` that is `path` or a folder it's in, or null. */
function within(path: string, names: { size: number; has(name: string): boolean }): string | null {
  if (names.size === 0) return null
  return upTo(path).find((each) => names.has(each)) ?? null
}

/** `path` and the folders above it, outermost first: "a", "a/b", "a/b/c.ts". */
const upTo = (path: string) => [...ancestorDirs([path]).reverse(), path]

/** The name in `LeftOut.ignored` that goes for every file. */
const ANY = '**'

/** What stands for `path` and others like it in its folder: "src/*.js", or the folder. */
function kindInFolder(path: string): string {
  const [folder, kind] = [posix.dirname(path), posix.basename(path).replace(/^.[^.]*/, '*')]
  if (kind !== '*') return posix.join(folder, kind)
  return folder === '.' ? ANY : folder
}

/** What stands for `path` and others like it anywhere: any "*.js", or any "dist". */
const kindAnywhere = (path: string) => `**/${posix.basename(path).replace(/^.[^.]*(?=\.)/, '*')}`

/**
 * `names`, or a shorter list that goes for more: past the limit, one name stands for many of a
 * kind, such as compiled files that each sit beside their source. The last resort is `ANY`.
 */
function shorten(names: string[]): string[] {
  let short = names
  const fits = () => short.join().length <= MAX_CHECKPOINT_IGNORED_CHARS
  for (const kindOf of [kindInFolder, kindAnywhere]) {
    if (fits()) break
    const kinds = new Map<string, string[]>()
    for (const name of short) {
      const kind = kindOf(name)
      const same = kinds.get(kind)
      if (same) same.push(name)
      else kinds.set(kind, [name])
    }
    short = [...kinds].flatMap(([kind, all]) => (all.length > MANY_IGNORED ? [kind] : all))
  }
  return fits() ? short : [ANY]
}

/** The outermost of `path` and the folders it's in that `ignored` (`LeftOut`) goes for, or null. */
function ignoredBy(path: string, ignored: Set<string>): string | null {
  if (ignored.has(ANY)) return path
  const named = (each: string) =>
    [each, kindInFolder(each), kindAnywhere(each)].some((name) => ignored.has(name))
  return upTo(path).find(named) ?? null
}

/**
 * Whether a file has something of the user's in it. `states` is what it was before a turn, after
 * it, before the next one, and so on up to now: '' for not there, null when that isn't known.
 * Whatever changed after one turn and before the next is the user's (an editor, a `git pull`).
 *
 * It no longer counts once they put the file back as it was before they changed it, or a turn
 * did away with it: it deleted the file, put back what the turns alone had made of it, or wrote
 * it anew after the user deleted it. A turn that only changed the file may have built on theirs.
 */
function holdsTheirs(states: (string | null)[]): boolean {
  let [state] = states
  let theirs = false
  // Whether what the file has been so far had something of theirs in it.
  const seen = new Map([[state, theirs]])
  // What it was before they changed it, until a turn builds on that.
  let base = state
  for (const [i, next] of states.entries()) {
    const byTurn = i % 2 === 1
    if (byTurn && next !== null && next !== state) {
      theirs = next !== '' && (seen.get(next) ?? (theirs && state !== ''))
      base = theirs ? null : next
    }
    if (!byTurn && (next === null || next !== state)) theirs = next === null || next !== base
    state = next
    if (state !== null && !seen.has(state)) seen.set(state, theirs)
  }
  return theirs
}

const sameEntry = (a: Entry | null | undefined, b: Entry | null | undefined) =>
  a?.mode === b?.mode && a?.blob === b?.blob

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
 * would wait for someone at its other end.
 */
async function accessTo(path: string): Promise<'file' | 'other' | 'closed' | 'gone'> {
  try {
    const info = await lstat(path)
    if (info.isDirectory() || info.isSymbolicLink()) return 'other'
    if (!info.isFile()) return 'closed'
    await (await open(path, 'r')).close()
    return 'file'
  } catch (error) {
    return hasCode(error, GONE) ? 'gone' : 'closed'
  }
}

/**
 * The contents of `files` as `git fast-import` reads them, a few at a time. With `folders`, then
 * the files' names and modes in a commit, because it stores the lists of a commit's folders. The
 * `reset` takes the commit off its branch again, before git has made either's file.
 */
async function* blobs(
  root: string,
  files: string[],
  attributes: Map<string, Map<string, string>>,
  folders: boolean,
): AsyncGenerator<Buffer> {
  const listed: string[] = []
  for (let i = 0; i < files.length; i += 64) {
    const parts = await Promise.all(
      files.slice(i, i + 64).map(async (file, j) => {
        const info = folders ? await lstat(join(root, file)).catch(() => null) : null
        // Another file by now, perhaps one no snapshot would take.
        if (folders && !(info?.isFile() && info.size <= PACK_FILE_BYTES)) return []
        const contents = await readFile(join(root, file)).catch(() => null)
        if (!contents) return []
        const its = attributes.get(file)
        const stored = asRecorded(contents, its?.get('text'), its?.get('eol'))
        const mark = info ? `mark :${i + j + 1}\n` : ''
        if (info) {
          const mode = !IS_WINDOWS && info.mode & 0o100 ? '100755' : '100644'
          const name = file.replace(/["\\]/g, '\\$&').replaceAll('\n', '\\n')
          listed.push(`M ${mode} :${i + j + 1} "${name}"\n`)
        }
        return [Buffer.from(`blob\n${mark}data ${stored.length}\n`), stored, Buffer.from('\n')]
      }),
    )
    yield Buffer.concat(parts.flat())
  }
  if (!folders) return
  yield Buffer.from(`commit refs/heads/early\ncommitter gui <gui> 0 +0000\ndata 0\n`)
  yield Buffer.from(`${listed.join('')}\nreset refs/heads/early\n\ndone\n`)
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

/**
 * The `folders` under `dir` that can't be looked into, outermost first, and the ignore files
 * elsewhere that can't be read (`rules`). Links aren't followed.
 */
async function closedIn(
  root: string,
  dir = '',
  found = { folders: [] as string[], rules: [] as string[] },
) {
  let entries: Dirent[]
  try {
    entries = await readdir(join(root, dir), { withFileTypes: true })
    // Some can be listed and not entered.
    await access(join(root, dir), constants.X_OK)
  } catch (error) {
    if (dir !== '' && !hasCode(error, GONE)) found.folders.push(dir)
    return found
  }
  for (const entry of entries) {
    const path = dir ? `${dir}/${entry.name}` : entry.name
    if (entry.name === '.gitignore') {
      if ((await accessTo(join(root, path))) === 'closed') found.rules.push(path)
    } else if (entry.isDirectory() && entry.name !== '.git' && entry.name !== 'node_modules') {
      await closedIn(root, path, found)
    }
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
    if (info.isSymbolicLink()) return { kind: 'behind-link', link: folder }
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

/** Files macOS and Windows leave in folders people open, by lowercase name. */
const LEFT_BY_SYSTEM = new Set(['.ds_store', 'desktop.ini', 'thumbs.db'])

/**
 * Whether everything in the folder `dir` passes `ok`, but for what the system puts there; not
 * when some of it can't be listed.
 */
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
    } else if (LEFT_BY_SYSTEM.has(entry.name.toLowerCase())) continue
    else if (!ok(path) && !ok(path.normalize())) return false
  }
  return true
}

/** Whether `folder` is in the project, not by way of a link, and has a git repository of its own. */
async function hasRepository(root: string, folder: string): Promise<boolean> {
  for (const path of upTo(folder)) {
    const info = await lstat(join(root, path)).catch(() => null)
    if (!info?.isDirectory()) return false
  }
  return (await lstat(join(root, folder, '.git')).catch(() => null)) !== null
}

/** Whether no process has the number `pid`; false when that can't be told. */
function isOver(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return hasCode(error, ['ESRCH'])
  }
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

function chunk<T>(items: T[], size = PATH_CHUNK): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

function splitNul(out: string): string[] {
  return out.split('\0').filter(Boolean)
}

const utf8 = (bytes: string) =>
  /[^\0-\x7f]/.test(bytes) ? Buffer.from(bytes, 'latin1').toString() : bytes

/** A line of `ls-tree -z`: "mode type blob", a tab, and the path. */
function parseEntry(line: string): [path: string, entry: Entry] {
  const tab = line.indexOf('\t')
  const [mode, , blob] = line.slice(0, tab).split(' ')
  return [line.slice(tab + 1), { mode, blob }]
}

/**
 * What a tree object lists under the names `asked` for: "mode name", a zero byte, and the
 * `size` bytes of the hash.
 */
function parseTree(tree: string, size: number, asked: (name: string) => boolean) {
  const found: [name: string, entry: Entry][] = []
  for (let at = 0; at < tree.length; ) {
    const space = tree.indexOf(' ', at)
    const zero = tree.indexOf('\0', space)
    const name = utf8(tree.slice(space + 1, zero))
    if (asked(name)) {
      const blob = Buffer.from(tree.slice(zero + 1, zero + 1 + size), 'latin1').toString('hex')
      found.push([name, { mode: tree.slice(at, space), blob }])
    }
    at = zero + 1 + size
  }
  return found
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
