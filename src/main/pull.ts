import { findGit } from './executables'
import { execFile } from './process'
import { repoEnv } from './worktrees'

/*
 * The toolbar's "3 behind", and the pull a click on it makes. Fast-forward only: never a
 * commit, a merge of diverged work, a stash or a push. Where git can't simply move the branch
 * forward, the files stay as they are and the user hears why.
 *
 * Git runs only for a project the user trusts: it reads the repo's own config, and a pull runs
 * its hooks, as it does in the terminal.
 */

/** How the branch checked out stands to its upstream, as last fetched. */
export interface UpstreamStatus {
  /** Commits of its own */
  ahead: number
  /** Commits only the upstream has */
  behind: number
}

export type PullOutcome = { ok: true } | { ok: false; message: string; detail: string }

/** Counting reads only what's on this computer. */
const COUNT_TIMEOUT_MS = 5000
/** A remote that takes longer than this counts as out of reach. */
const FETCH_TIMEOUT_MS = 60_000

const BASE = ['-c', 'core.fsmonitor=false']
/** Checking happens on its own, so no hook of the repo's runs for it. */
const NO_HOOKS = ['-c', 'core.hooksPath=/dev/null']

/** Git's own words are shown up to here: a list of files can be long. */
const MAX_DETAIL = 600

const UNCHANGED = 'Nothing in your files changed.'

interface GitResult {
  ok: boolean
  stdout: string
  stderr: string
}

async function run(
  root: string,
  base: NodeJS.ProcessEnv,
  args: string[],
  timeout = 0,
): Promise<GitResult> {
  // There's no terminal to answer in, and a fetch nobody asked for must not open a window to
  // sign in: without saved credentials it fails instead.
  const env = { ...repoEnv(base), GCM_INTERACTIVE: 'never', SSH_ASKPASS_REQUIRE: 'never' }
  const git = await findGit(env)
  if (!git) return { ok: false, stdout: '', stderr: 'git was not found on PATH' }
  return new Promise((done) => {
    execFile(
      git,
      [...BASE, ...args],
      { cwd: root, env, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, timeout },
      (error, stdout, stderr) =>
        done({
          ok: !error,
          stdout: String(stdout),
          stderr: String(stderr).trim() || (error?.killed ? 'It took too long.' : ''),
        }),
    )
  })
}

/** From what's fetched already; null with no branch checked out, or one with no upstream. */
export async function upstreamStatus(
  root: string,
  env: NodeJS.ProcessEnv,
): Promise<UpstreamStatus | null> {
  const args = ['rev-list', '--left-right', '--count', 'HEAD...@{upstream}', '--']
  const { ok, stdout } = await run(root, env, args, COUNT_TIMEOUT_MS)
  const counts = ok ? /^(\d+)\s+(\d+)\s*$/.exec(stdout) : null
  return counts ? { ahead: Number(counts[1]), behind: Number(counts[2]) } : null
}

/** Fetches from the branch's remote. Only what git knows of the remote changes, no files. */
export function fetchUpstream(root: string, env: NodeJS.ProcessEnv) {
  const args = [...NO_HOOKS, 'fetch', '--quiet', '--no-recurse-submodules']
  return run(root, env, args, FETCH_TIMEOUT_MS)
}

/**
 * Fetches, then moves the branch forward to its upstream if that's all it takes. `ready` is
 * asked once the fetch is in, right before files change: a reason not to go on, or null.
 */
export async function pullFastForward(
  root: string,
  env: NodeJS.ProcessEnv,
  ready: () => string | null = () => null,
): Promise<PullOutcome> {
  const fetched = await fetchUpstream(root, env)
  if (!fetched.ok) return failed('Couldn’t reach the remote', fetched.stderr)
  const status = await upstreamStatus(root, env)
  if (!status) return failed('Nothing to pull', 'This branch isn’t set up to follow a remote one.')
  if (status.behind === 0) return { ok: true }
  if (status.ahead > 0) {
    const own = `${status.ahead} ${status.ahead === 1 ? 'commit' : 'commits'}`
    return failed(
      'This branch has diverged',
      `It has ${own} the remote branch doesn’t, and is ${status.behind} behind. Merge or rebase it with your agent or in the terminal.`,
    )
  }
  const wait = ready()
  if (wait) return failed('Not pulled', wait)
  // `git pull` would go by the user's pull.rebase. No autostash: putting changes back can
  // conflict. An ignored file (a .env) in the way stops it too, which git would replace unsaid.
  // No timeout: stopped halfway, git leaves files half changed and its index locked.
  const merged = await run(root, env, [
    '-c',
    'merge.autostash=false',
    'merge',
    '--quiet',
    '--ff-only',
    '--no-overwrite-ignore',
    '@{upstream}',
  ])
  return merged.ok ? { ok: true } : failed('Couldn’t pull', merged.stderr || merged.stdout)
}

function failed(message: string, reason: string): PullOutcome {
  const words = reason.trim().replace(/^(fatal|error): /gm, '') || 'Git stopped without saying why.'
  const shown = words.length > MAX_DETAIL ? `${words.slice(0, MAX_DETAIL).trimEnd()}…` : words
  return { ok: false, message, detail: `${shown}\n\n${UNCHANGED}` }
}
