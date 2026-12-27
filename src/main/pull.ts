import { existsSync } from 'node:fs'
import { lstat, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, resolve, sep } from 'node:path'
import { branchStatus } from './branch'
import { findGit } from './executables'
import {
  endInput,
  execFile,
  killProcessGroup,
  NO_LIMIT,
  NO_PROTOCOL,
  spawnProcess,
} from './process'
import { clickedRemote, type Quiet, quietRemote, withoutHooks } from './quiet-remote'
import { listWorktrees, repoEnv } from './worktrees'

/*
 * How many commits the toolbar's "Get 3 commits" has to get, and the pull a click on it makes.
 * Fast-forward only: never a commit, a merge of diverged work, a stash or a push. Where git can't
 * simply move the branch forward, the files stay as they are and the user hears why, in words
 * for someone who doesn't know git.
 *
 * Git runs only for a project the user trusts: it reads the repo's own config, and a pull runs
 * its hooks, as it does in the terminal.
 *
 * Gui looks for new commits by itself only where that can't ask the user anything
 * (quiet-remote.ts). For any other remote the count goes by what git fetched last, and only a
 * click asks it.
 *
 * What such a check finds stays in Gui's memory. The commits are downloaded, but no branch, tag
 * or FETCH_HEAD moves: `origin/main` changing unasked would make a `git fetch` at the same
 * moment fail, and take away what `git push --force-with-lease` protects.
 */

/** How the branch checked out stands to its upstream, as far as Gui knows. */
export interface UpstreamStatus {
  /** Commits of its own */
  ahead: number
  /** Commits only the upstream has */
  behind: number
}

/** `got`: commits came in, rather than there being none to get any more. */
export type PullOutcome =
  | { ok: true; got: boolean }
  | { ok: false; message: string; detail: string }

export interface PullOptions {
  /** The branch the user asked for this on (`branchStatus`): nothing happens on another. */
  branch?: string | null
  /** Stops the fetch: the project closed */
  signal?: AbortSignal
  /** How many commits the pull brings in, once they're fetched */
  found?: (behind: number) => void
  /**
   * Runs what changes the files in the checkout `top` while nothing else does. Null, and it
   * isn't run, when something is at work there or the project closed.
   */
  alone?: (top: string, work: () => Promise<PullOutcome>) => Promise<PullOutcome> | null
}

/** Reading what's on this computer. */
const READ_TIMEOUT_MS = 5000
/** How often a repository's remote is asked for new commits without a click, at most. */
export const CHECK_EVERY_MS = 5 * 60_000
const CHECK_TIMEOUT_MS = 60_000
/** For a click: there may be a password to type, or a lot to download. */
const FETCH_TIMEOUT_MS = 5 * 60_000
/** For the user's post-merge hook, which may install things. */
const HOOK_TIMEOUT_MS = 10 * 60_000

/** No fsmonitor hook, and no housekeeping afterwards: git's next run in the terminal does it. */
const BASE = ['-c', 'core.fsmonitor=false', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false']
/** For what's on this computer: git contacts no remote, not even for objects it's missing. */
const LOCAL: Quiet = { config: [], env: { GIT_ALLOW_PROTOCOL: NO_PROTOCOL } }

/** Only the commits: nothing else of the repository moves, whatever its config says. */
const FETCH = [
  'fetch',
  '--quiet',
  '--no-tags',
  '--no-prune',
  '--no-recurse-submodules',
  '--no-write-fetch-head',
  '--no-write-commit-graph',
  '--no-auto-gc',
]

/**
 * The saved password is missing or out of date, or it took so long that something may have been
 * waiting for the user after all. Trying again changes nothing: only a pull that works does.
 */
const NOT_SIGNED_IN = /could not read (?:Username|Password)|Authentication failed|^It took too long/

/** Git's own words are shown up to here: a list of files can be long. */
const MAX_DETAIL = 600
/** Files named one by one. */
const MAX_LISTED = 8
/** Files up to here are compared byte by byte. */
const MAX_COMPARED = 32 * 1024 * 1024
/** Room for the name of every file in a very large repository. */
const MAX_OUTPUT = 128 * 1024 * 1024

const NOT_GOT = 'Couldn’t get the new commits'
const UNCHANGED = 'Nothing in your files changed.'

interface GitResult {
  ok: boolean
  stdout: string
  stderr: string
}

interface GitOptions {
  timeout?: number
  signal?: AbortSignal
  input?: string
  /** Another index file than the repository's own, for which nothing is downloaded */
  index?: string
}

type Git = (args: string[], options?: GitOptions) => Promise<GitResult>

/** Git in `root`, as the user has it set up but for `how`. */
async function gitIn(root: string, base: NodeJS.ProcessEnv, how: Quiet): Promise<Git> {
  // Its words are read below, and Gui is in English.
  const env = { ...repoEnv(base), LANGUAGE: 'en', ...how.env }
  const git = await findGit(env)
  const config = [...BASE, ...how.config]
  // No limit unless one is given: nothing from a git that was ended would read as nothing found,
  // such as no setting that changes how a connection is checked.
  return (args, { input, index, timeout = NO_LIMIT, ...options } = {}) =>
    new Promise((done) => {
      if (!git) return done({ ok: false, stdout: '', stderr: 'git was not found on PATH' })
      const child = execFile(
        git,
        [...config, ...args],
        {
          cwd: root,
          env: index ? { ...env, GIT_INDEX_FILE: index, GIT_LFS_SKIP_SMUDGE: '1' } : env,
          encoding: 'utf8',
          maxBuffer: MAX_OUTPUT,
          timeout,
          ...options,
        },
        (error, stdout, stderr) =>
          done({
            ok: !error,
            stdout,
            // No user, password or token from an address, however odd it is.
            stderr:
              stderr.trim().replace(/:\/\/.*@/g, '://') ||
              (error?.killed ? 'It took too long.' : ''),
          }),
      )
      // Closed: nothing git starts can wait for an answer.
      endInput(child, input)
    })
}

/** The branch checked out, and the remote one it follows. */
interface Upstream {
  /** The checkout's top folder */
  top: string
  gitDir: string
  /** The repository's own git folder, which its worktrees share */
  common: string
  /** `refs/heads/main` */
  branch: string
  head: string
  /** `refs/remotes/origin/main` */
  tracking: string
  /** The commit it's at: the remote's, as git last fetched it */
  fetched: string
}

/**
 * Null where there's nothing right to say: no branch, or one that follows no remote; a project
 * its repository doesn't have (a home folder kept in git, say); a shallow clone, where commits
 * the branch has can't be told from new ones.
 */
async function readUpstream(git: Git, root: string): Promise<Upstream | null> {
  const args = ['--is-shallow-repository', '--show-toplevel', '--absolute-git-dir']
  const refs = ['HEAD', '@{upstream}', '--symbolic-full-name', 'HEAD', '@{upstream}']
  const { ok, stdout } = await git(['rev-parse', ...args, '--git-common-dir', 'HEAD:./', ...refs], {
    timeout: READ_TIMEOUT_MS,
  })
  const [shallow, top, gitDir, common, , head, fetched, branch, tracking] = stdout.split('\n')
  if (!ok || shallow !== 'false' || !top || !gitDir || !common || !head || !fetched) return null
  if (!branch || !tracking?.startsWith('refs/') || tracking.startsWith('refs/heads/')) return null
  return { top, gitDir, common: resolve(root, common), branch, head, tracking, fetched }
}

/** A merge, rebase, cherry-pick or the like that stopped, for the user or an agent to finish. */
const unfinished = ({ gitDir }: Upstream) =>
  [
    'MERGE_HEAD',
    'CHERRY_PICK_HEAD',
    'REVERT_HEAD',
    'BISECT_LOG',
    'rebase-merge',
    'rebase-apply',
  ].some((name) => existsSync(join(gitDir, name)))

async function count(git: Git, head: string, tip: string): Promise<UpstreamStatus | null> {
  if (head === tip) return { ahead: 0, behind: 0 }
  const args = ['rev-list', '--left-right', '--count', `${head}...${tip}`, '--']
  const { ok, stdout } = await git(args, { timeout: READ_TIMEOUT_MS })
  const counts = ok ? /^(\d+)\s+(\d+)\s*$/.exec(stdout) : null
  return counts ? { ahead: Number(counts[1]), behind: Number(counts[2]) } : null
}

/** What Gui knows of a repository's remotes, for every tab and worktree on it. */
interface Repository {
  checkedAt: number
  /** The check or fetch under way: one at a time. It never rejects. */
  running: Promise<unknown> | null
  /**
   * By tracking branch, the remote's commit when Gui last looked (null: no longer there), and
   * where git's own was then. Once that has moved, someone fetched since, and it's the newer.
   */
  tips: Map<string, { tip: string | null; fetched: string }>
  /** Remotes that didn't answer, which are left alone for longer each time */
  failed: Map<string, { times: number; until: number }>
}

const repositories = new Map<string, Repository>()

function repositoryOf({ common }: Upstream): Repository {
  let repo = repositories.get(common)
  if (!repo) {
    repo = { checkedAt: 0, running: null, tips: new Map(), failed: new Map() }
    repositories.set(common, repo)
  }
  return repo
}

/** Shares `work` as what the repository is busy with until it's done. */
function occupy<T>(repo: Repository, work: Promise<T>): Promise<T> {
  const running = work.finally(() => {
    if (repo.running === running) repo.running = null
  })
  repo.running = running
  return running
}

/**
 * Counts without asking the remote; null with no branch checked out, or where there's no right
 * answer (`readUpstream`).
 */
export async function upstreamStatus(
  root: string,
  env: NodeJS.ProcessEnv,
): Promise<UpstreamStatus | null> {
  const git = await gitIn(root, env, LOCAL)
  const at = await readUpstream(git, root)
  if (!at) return null
  const { tips } = repositoryOf(at)
  const known = tips.get(at.tracking)
  const tip = known?.fetched === at.fetched ? known.tip : at.fetched
  // Nothing to get from a branch that's gone, nor into one with something half done.
  if (tip === null || unfinished(at)) return { ahead: 0, behind: 0 }
  const status = await count(git, at.head, tip)
  if (status || tip === at.fetched) return status
  // Git cleaned up the commits a check downloaded: the next one downloads them again.
  tips.delete(at.tracking)
  return count(git, at.head, at.fetched)
}

/**
 * Asks the branch's remote for new commits, if that can't ask the user anything and it's time
 * to: at most every five minutes for a repository, whichever tab or worktree it's for, and less
 * and less often while the remote doesn't answer. Whether there may be something new to count.
 */
export async function checkRemote(
  root: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<boolean> {
  const git = await gitIn(root, env, LOCAL)
  const at = await readUpstream(git, root)
  if (!at) return false
  const repo = repositoryOf(at)
  if (repo.running) {
    await repo.running
    return true
  }
  if (Date.now() - repo.checkedAt < CHECK_EVERY_MS) return false
  const outside = async (remote: string) => {
    const read = (args: string[]) => git(args, { timeout: READ_TIMEOUT_MS })
    const quiet = await quietRemote(read, remote, repoEnv(env))
    return quiet && gitIn(root, env, quiet)
  }
  return occupy(repo, check(git, outside, at, repo, signal))
}

/** `outside` is the git to ask a remote with, or null to leave it alone. */
async function check(
  git: Git,
  outside: (remote: string) => Promise<Git | null>,
  at: Upstream,
  repo: Repository,
  signal?: AbortSignal,
) {
  const format =
    '%(refname)%00%(objectname)%00%(worktreepath)%00%(upstream)%00%(upstream:remotename)%00%(upstream:remoteref)'
  const listed = await git(['for-each-ref', `--format=${format}`, 'refs/heads', 'refs/remotes'], {
    timeout: READ_TIMEOUT_MS,
  })
  const refs = listed.stdout.split('\n').map((line) => line.split('\0'))
  const remote = refs.find(([name]) => name === at.branch)?.[4]
  if (!listed.ok || !remote) return false
  const failed = repo.failed.get(remote)
  if (failed && Date.now() < failed.until) return false
  repo.checkedAt = Date.now()
  const ask = await outside(remote)
  if (!ask) return false

  // Every worktree's branch, so that another tab on this repository doesn't have to ask.
  const commits = new Map(refs.map(([name, commit]) => [name, commit]))
  const followed = new Map<string, { tracking: string; fetched: string }>()
  for (const [, , worktree, tracking = '', from, ref] of refs) {
    const fetched = commits.get(tracking)
    if (worktree && ref && from === remote && fetched) followed.set(ref, { tracking, fetched })
  }
  const options = { timeout: CHECK_TIMEOUT_MS, signal }
  const asked = await ask(['ls-remote', '--quiet', '--', remote, ...followed.keys()], options)
  let { ok, stderr } = asked
  if (ok) {
    const there = new Map<string, string>()
    for (const line of asked.stdout.split('\n')) {
      const [commit, ref] = line.split('\t')
      if (commit && ref) there.set(ref, commit)
    }
    const fresh = [...followed].filter(([ref, { tracking, fetched }]) => {
      const tip = there.get(ref)
      return tip && tip !== fetched && tip !== repo.tips.get(tracking)?.tip
    })
    if (fresh.length > 0) {
      // With no refmap and nowhere named to put them, `origin/main` stays where it is.
      const names = fresh.map(([ref]) => ref)
      ;({ ok, stderr } = await ask([...FETCH, '--refmap=', '--', remote, ...names], options))
    }
    if (ok) {
      for (const [ref, { tracking, fetched }] of followed) {
        repo.tips.set(tracking, { tip: there.get(ref) ?? null, fetched })
      }
    }
  }
  if (ok) repo.failed.delete(remote)
  else if (signal?.aborted) repo.checkedAt = 0
  else {
    const times = (failed?.times ?? 0) + 1
    const wait = NOT_SIGNED_IN.test(stderr) ? Infinity : CHECK_EVERY_MS * 4 ** (times - 1)
    repo.failed.set(remote, { times, until: repo.checkedAt + wait })
  }
  return ok
}

/** Fetches the branch's own upstream, for a click: git's `origin/main` moves, and nothing else. */
async function fetchUpstream(
  git: Git,
  { tracking }: Upstream,
  [remote = '', ref = '']: string[],
  repo: Repository,
  signal?: AbortSignal,
) {
  const fetch = () => git([...FETCH, '--', remote, ref], { timeout: FETCH_TIMEOUT_MS, signal })
  let fetched = await fetch()
  // Someone's own `git fetch` got there at the same moment; there's nothing wrong with the remote.
  if (!fetched.ok && /cannot lock ref/.test(fetched.stderr)) fetched = await fetch()
  if (fetched.ok) {
    repo.checkedAt = Date.now()
    repo.failed.delete(remote)
    repo.tips.delete(tracking)
  }
  return fetched
}

/** Fetches, then moves the branch forward to its upstream if that's all it takes. */
export async function pullFastForward(
  root: string,
  env: NodeJS.ProcessEnv,
  { branch, signal, found, alone = (_, work) => work() }: PullOptions = {},
): Promise<PullOutcome> {
  const none = { ok: true, got: false } as const
  if (branch !== undefined && (await branchStatus(root))?.branch !== branch) return none
  const local = await gitIn(root, env, LOCAL)
  const before = await readUpstream(local, root)
  if (!before) {
    return failed(
      'There’s nothing to get',
      `This branch no longer follows one online. ${UNCHANGED}`,
      'Ask your agent to connect it to the online branch you want new commits from.',
    )
  }
  const format = '--format=%(upstream:remotename)%00%(upstream:remoteref)'
  const { stdout } = await local(['for-each-ref', format, before.branch], {
    timeout: READ_TIMEOUT_MS,
  })
  const upstream = stdout.trim().split('\0')
  const { config, site } = await clickedRemote(local, upstream[0] ?? '')
  if (site) {
    return failed(
      NOT_GOT,
      `This project’s git settings change how Gui checks that it’s really talking to ${site}, so Gui didn’t sign in. ${UNCHANGED}`,
      'Pull in a terminal if you trust those settings.',
    )
  }
  const own = { config: [...(await withoutHooks(local)), ...config], env: {} }
  const git = await gitIn(root, env, own)
  const repo = repositoryOf(before)
  while (repo.running) await repo.running
  const fetched = await occupy(repo, fetchUpstream(git, before, upstream, repo, signal))
  if (!fetched.ok) {
    return /couldn't find remote ref/.test(fetched.stderr)
      ? failed(
          'The online copy of this branch is gone',
          `It was deleted or renamed there. ${UNCHANGED}`,
          'Ask your agent which branch to go on with.',
        )
      : failed(
          NOT_GOT,
          `Git couldn’t download them. ${UNCHANGED}`,
          'Check that you’re online and signed in to git, or ask your agent to find out what’s wrong.',
          // An address without its `https://`, too.
          fetched.stderr.replace(/(['"]?)\S+@/g, '$1'),
        )
  }
  const at = await readUpstream(git, root)
  if (at?.branch !== before.branch) return none
  const status = await count(git, at.head, at.fetched)
  if (!status) {
    return failed(
      NOT_GOT,
      `Git couldn’t compare your branch with the one online. ${UNCHANGED}`,
      'Ask your agent to find out what’s wrong.',
    )
  }
  if (status.behind === 0) return none
  if (status.ahead > 0) {
    const commits = status.ahead === 1 ? 'a commit' : `${status.ahead} commits`
    const news = status.behind === 1 ? 'a new one' : `${status.behind} new ones`
    return failed(
      'Your branch has commits of its own',
      `It has ${commits} the online branch doesn’t have, and the online branch has ${news}. Putting the two together takes more than this button does. ${UNCHANGED}`,
      'Ask your agent to bring the new commits into your branch.',
    )
  }
  if (unfinished(at)) {
    return failed(
      'Git is in the middle of something',
      `An earlier change to this project’s commits isn’t finished. ${UNCHANGED}`,
      'Ask your agent to finish or cancel it, then try again.',
    )
  }
  // The branch would move for that folder too, leaving its files behind.
  const other = (await listWorktrees(at.top, env)).find(
    (each) => !each.current && `refs/heads/${each.branch}` === at.branch,
  )
  if (other) {
    return failed(
      'This branch is open in two folders',
      `The other one is ${other.path}, and its files wouldn’t get the new commits. ${UNCHANGED}`,
      'Ask your agent to switch one of the two to another branch, then try again.',
    )
  }
  found?.(status.behind)
  const inTop = await gitIn(at.top, env, own)
  const pulled = (await alone(at.top, () => fastForward(inTop, at))) ?? BUSY
  if (pulled.ok) void runHook(at.top, env)
  return pulled
}

/**
 * The user's post-merge hook, which git runs last. The files and the branch are in by then, so
 * nothing waits for it, nor does it stop anything if it hangs.
 */
async function runHook(top: string, base: NodeJS.ProcessEnv) {
  const env = repoEnv(base)
  const git = await findGit(env)
  if (!git) return
  // Git before 2.36 has no `git hook`. An alias has it run the file with its own shell, which
  // is also how it runs one on Windows.
  const { stderr } = await (await gitIn(top, base, LOCAL))(['hook', '-h'])
  const file = 'f=$(git rev-parse --git-path hooks/post-merge); [ ! -x "$f" ] || exec "$f" 0'
  const run = /not a git command/.test(stderr)
    ? ['-c', `alias.post-merge-hook=!${file}`, 'post-merge-hook']
    : ['hook', 'run', '--ignore-missing', 'post-merge', '--', '0']
  // A group of its own, for the time limit to end all of it.
  const options = { cwd: top, env, stdio: 'ignore', detached: true } as const
  const hook = spawnProcess(git, [...BASE, ...run], options)
  const limit = setTimeout(() => {
    if (hook.pid) killProcessGroup(hook.pid, 'SIGTERM', true)
  }, HOOK_TIMEOUT_MS)
  hook.once('error', () => clearTimeout(limit))
  hook.once('exit', () => clearTimeout(limit))
}

/** Git names what's in the way, or found its index locked: both before it changes any file. */
const NOT_STARTED = /^error: .+:\n\t[\s\S]*^Aborting$|index\.lock': File exists/m

/** For an index of Gui's own: compared by content, whatever the user has git leave out. */
const COMPARE = [
  'core.sparseCheckout=false',
  'index.sparse=false',
  'core.splitIndex=false',
  'core.ignoreStat=false',
  'diff.autoRefreshIndex=true',
].flatMap((setting) => ['-c', setting])

/**
 * Git changes files one by one, and one it can't write (it's locked, the disk is full) leaves the
 * others changed and the branch where it was. Gui then says which, and leaves them to the agent:
 * putting them back could cost the user something they saved meanwhile.
 */
async function fastForward(git: Git, at: Upstream): Promise<PullOutcome> {
  const raw = ['--raw', '--no-renames', '-z']
  const coming = await git(['diff-tree', '-r', ...raw, at.head, at.fetched])
  const staged = await git(['diff-index', '--cached', ...raw, at.head, '--'])
  if (!coming.ok || !staged.ok) return stopped(coming.stderr || staged.stderr)
  const files = changesIn(coming.stdout)
  const before = await looks(at.top, files.keys())
  const own = await onlyTheirs(git, at.top, files, changesIn(staged.stdout))
  if (typeof own === 'string') return stopped(own)
  if (own.length > 0) return inTheWay(own)
  // `git pull` would go by the user's pull.rebase. No autostash: putting changes back can
  // conflict. An ignored file (a .env) in the way stops it too, which git would replace unsaid.
  // No timeout, and nothing stops it: git would leave files half changed and its index locked.
  const merged = await git([
    'merge',
    '--quiet',
    '--ff-only',
    '--no-squash',
    '--no-autostash',
    '--no-overwrite-ignore',
    // Not `@{upstream}`, which a `git fetch` in the terminal can move on to commits not looked at.
    at.fetched,
  ])
  if (merged.ok) return { ok: true, got: true }
  if (NOT_STARTED.test(merged.stderr)) {
    // Saved since Gui looked, or a folder git keeps for what's in it.
    const kept = [...merged.stderr.matchAll(/^\t(.+)$/gm)].map(([, path = '']) => path)
    return kept.length > 0 ? inTheWay(kept) : stopped(merged.stderr)
  }
  const now = await readUpstream(git, at.top)
  if (now?.branch === at.branch && now.head === at.fetched) return { ok: true, got: true }
  const after = await looks(at.top, files.keys())
  const changed = [...files.keys()].filter((path) => before.get(path) !== after.get(path))
  if (changed.length === 0) return stopped(merged.stderr)
  return failed(
    'Only part of the new commits came in',
    `Git stopped partway. These files may be newer than the rest, missing or cut short:\n\n${list(changed)}\n\nYour commits are safe.`,
    'Ask your agent to compare these files with the last commit and the new ones, keep anything you saved meanwhile and put the rest right, then try again.',
    merged.stderr,
  )
}

/**
 * What only the user has where `coming` writes or deletes something: the merge would take it, so
 * there may be nothing. Git looks out for most of it, but not for a staged file whose place a
 * folder takes (or the other way round), nor for any file it doesn't know in a sparse checkout.
 *
 * So whatever is there has to be as the last commit has it, or staged as the new ones do. Git's
 * words when it can't tell.
 */
async function onlyTheirs(
  git: Git,
  top: string,
  coming: Map<string, Change>,
  staged: Map<string, Change>,
): Promise<string[] | string> {
  const own = new Set<string>()
  // What a commit has of what's there, by path.
  const known = new Map<string, string>()
  for (const [path, { from, to }] of coming) {
    const now = staged.get(path)?.to === to ? to : from
    if (now && !now.startsWith(SUBMODULE)) known.set(path, now)
  }
  const folders = new Set([...coming.keys()].flatMap(foldersOf))
  for (const [path, { to }] of staged) {
    if (!to || to === coming.get(path)?.to) continue
    if (folders.has(path) || [...foldersOf(path), path].some((place) => coming.has(place)))
      own.add(path)
  }

  // Compared by git, for its filters and line endings, with an index of only these: in the
  // repository's own, files can be marked not to be looked at.
  const dir = await mkdtemp(join(tmpdir(), 'gui-pull-'))
  try {
    const options = { index: join(dir, 'index'), timeout: FETCH_TIMEOUT_MS }
    // And of the rules for those, which git takes from the index where a sparse checkout left
    // their files out.
    const rules = await git(['ls-files', '--stage', '-z', '--', ':(glob)**/.gitattributes'])
    if (!rules.ok) return rules.stderr
    const entries = [...known].map(([path, entry]) => `${entry}\t${path}\0`)
    const input = rules.stdout + entries.join('')
    const add = ['update-index', '-z', '--index-info']
    const added = await git([...COMPARE, ...add], { ...options, input })
    const raw = ['--raw', '--no-renames', '--no-ext-diff', '--diff-filter=d', '-z']
    const differ = await git([...COMPARE, 'diff', ...raw], options)
    if (!added.ok || !differ.ok) return added.stderr || differ.stderr || 'nothing about why'
    const changed = [...changesIn(differ.stdout)].filter(([path]) => known.has(path))
    const written = await asWritten(git, top, changed, dir, options)
    for (const [path] of changed) if (!written.has(path)) own.add(path)
  } finally {
    // On Windows a virus scanner can hold on to a new file for a moment.
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  }

  // The rest is what no commit has anything of. A file renamed only from `a` to `A` is there by
  // its new name too, where the disk doesn't tell them apart.
  const seen = await looks(top, [...folders, ...coming.keys()])
  const there = new Set([...known.keys()].map((path) => seen.get(path)))
  const isKnown = (path: string, look?: string | null) => known.has(path) || there.has(look)
  for (const [path, { from, to }] of coming) {
    const end = [...foldersOf(path), path].find((place) => seen.get(place) !== FOLDER)
    if (end !== undefined) {
      if (to && seen.get(end) && !isKnown(end, seen.get(end))) own.add(end)
    } else if (!(to || from).startsWith(SUBMODULE)) {
      // A folder in a file's place makes way for what comes, with all there is in it.
      for (const each of await readdir(join(top, path), { recursive: true, withFileTypes: true })) {
        if (each.isDirectory()) continue
        const inside = relative(top, join(each.parentPath, each.name)).split(sep).join('/')
        if (!isKnown(inside, (await looks(top, [inside])).get(inside))) own.add(inside)
      }
    }
  }
  return [...own].sort()
}

/**
 * Which of the `changed` files are, byte for byte, what git writes there for the index in
 * `options`. It finds changes in a file it has just written where what's committed goes against
 * the repository's own rules: line endings nobody converted, say, or a picture that belongs in LFS.
 */
async function asWritten(
  git: Git,
  top: string,
  changed: [path: string, Change][],
  dir: string,
  options: GitOptions,
) {
  const sizeOf = (file: string) =>
    lstat(file).then(
      ({ size }) => size,
      () => NaN,
    )
  const same = new Set<string>()
  const paths: string[] = []
  for (const [path, { from, to }] of changed) {
    const mode = /^100\d+ /.exec(from)?.[0]
    if (mode && to.startsWith(mode) && (await sizeOf(join(top, path))) <= MAX_COMPARED)
      paths.push(path)
  }
  if (paths.length === 0) return same
  const copies = join(dir, 'files')
  const write = ['checkout-index', '-z', '--stdin', `--prefix=${copies}/`]
  const { ok } = await git([...COMPARE, ...write], { ...options, input: paths.join('\0') })
  for (const path of ok ? paths : []) {
    const [file, copy] = [join(top, path), join(copies, path)]
    if ((await sizeOf(file)) !== (await sizeOf(copy))) continue
    if ((await readFile(file)).equals(await readFile(copy))) same.add(path)
  }
  return same
}

/** What a path is in one version and the next: its mode and blob, or '' where there's none. */
interface Change {
  from: string
  to: string
}

/** The mode of a submodule, which is a folder that a merge leaves alone. */
const SUBMODULE = '160000'

/** What `--raw -z` prints, by path. */
function changesIn(stdout: string) {
  const fields = stdout.split('\0')
  const files = new Map<string, Change>()
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [was = '', is = '', from, to] = (fields[i] ?? '').slice(1).split(' ')
    const entry = (mode: string, blob = '') => (Number(mode) ? `${mode} ${blob}` : '')
    files.set(fields[i + 1] ?? '', { from: entry(was, from), to: entry(is, to) })
  }
  return files
}

/** `a` and `a/b` for `a/b/c`. */
const foldersOf = (path: string) =>
  path
    .split('/')
    .slice(1)
    .map((_, i) => path.split('/', i + 1).join('/'))

const FOLDER = 'a folder'

/** What tells each file from any other in its place: git makes a new one to change it. */
async function looks(top: string, files: Iterable<string>) {
  const look = async (path: string) => {
    const info = await lstat(join(top, path), { bigint: true }).catch(() => null)
    if (!info || info.isDirectory()) return info && FOLDER
    // Some disks don't number their files.
    return [info.mode, info.size, info.ino || path, info.mtimeNs, info.ctimeNs].join()
  }
  return new Map(
    await Promise.all([...files].map(async (path) => [path, await look(path)] as const)),
  )
}

/** Some files, one to a line. */
function list(paths: string[]) {
  const lines = paths.slice(0, MAX_LISTED).map((path) => `  ${path}`)
  if (paths.length > MAX_LISTED) lines.push(`  and ${paths.length - MAX_LISTED} more`)
  return lines.join('\n')
}

const inTheWay = (own: string[]) =>
  failed(
    'Your own changes are in the way',
    `The new commits change files that you’ve changed too, or that only you have:\n\n${list(own)}\n\n${UNCHANGED}`,
    'Ask your agent to bring in the new commits and keep your changes.',
  )

const stopped = (words: string) =>
  failed(
    NOT_GOT,
    `Git stopped before it changed anything. ${UNCHANGED}`,
    'Try again in a moment, or ask your agent to find out what’s wrong.',
    words,
  )

/** What happened and what became of the user's files, what to do now, and git's own words. */
function failed(message: string, happened: string, next: string, words?: string): PullOutcome {
  let detail = `${happened}\n\n${next}`
  if (words !== undefined) {
    const said = words.trim().replace(/^(fatal|error): /gm, '') || 'nothing about why'
    const shown = said.length > MAX_DETAIL ? `${said.slice(0, MAX_DETAIL).trimEnd()}…` : said
    detail += `\n\nGit said: ${shown}`
  }
  return { ok: false, message, detail }
}

const BUSY = failed(
  'Your files are being changed right now',
  'Your agent, an undo or another tab is at work on them, so Gui didn’t get the new commits.',
  'Try again when that’s done.',
)
