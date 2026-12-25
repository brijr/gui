import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { developerTools } from './developer-tools'
import { findGit } from './executables'
import { execFile } from './process'
import { getShellEnv } from './shell-env'

export interface RepoRef {
  /** What `git clone` is given */
  url: string
  /** The folder it clones into: the repo's name */
  name: string
  /** `owner/repo`, as the user knows it */
  fullName: string
}

const NAME = /^[\w.-]+$/

/**
 * What someone pastes for a GitHub repo: `owner/repo`, its page's address (with or without
 * `.git`, or a path into it), or an SSH remote. Null for anything else.
 */
export function parseRepo(input: string): RepoRef | null {
  const text = input.trim()
  const ssh = /^git@github\.com:([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(text)
  if (ssh) return ref(ssh[1], ssh[2], text)
  // GitHub owners have no dots, so `github.com/x` isn't taken for one.
  const short = /^([\w-]+)\/([\w.-]+?)(?:\.git)?$/.exec(text)
  if (short) return ref(short[1], short[2])
  let url: URL
  try {
    url = new URL(/^[a-z]+:\/\//i.test(text) ? text : `https://${text}`)
  } catch {
    return null
  }
  if (url.hostname !== 'github.com' && url.hostname !== 'www.github.com') return null
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
  const [owner, repo] = url.pathname.split('/').filter(Boolean)
  return owner && repo ? ref(owner, repo.replace(/\.git$/, '')) : null
}

function ref(owner: string, repo: string, remote?: string): RepoRef | null {
  if (!NAME.test(owner) || !NAME.test(repo) || repo === '.' || repo === '..') return null
  return {
    url: remote ?? `https://github.com/${owner}/${repo}.git`,
    name: repo,
    fullName: `${owner}/${repo}`,
  }
}

/**
 * A new folder's name is taken where the user chose to put it (a clone, a new project): what
 * they can do about it.
 */
export function folderTaken(name: string) {
  return `There’s already a folder named ${name} there. Move it, or pick another place.`
}

/**
 * git said the repository isn't there, or isn't there for this user: GitHub answers a private
 * one it won't show with "not found", or asks for a password there's no terminal to type into.
 */
const NOT_FOUND =
  /repository .*not found|could not read Username|terminal prompts disabled|Authentication failed|returned error: 40[134]|Permission denied \(publickey\)/i
/** git couldn't reach GitHub at all. */
const OFFLINE =
  /Could not resolve host|Failed to connect|Couldn't connect|timed out|Connection refused|Connection reset|Network is unreachable|SSL_connect|SSL_ERROR|unable to access/i

/**
 * Why a clone failed, as the Clone form shows it: the first line in plain words (the repository
 * can't be seen, GitHub isn't answering, the folder is there), then git's own line, which the
 * form keeps behind Details. `fallback` is what to show when git said nothing.
 */
export function cloneFailure(repo: RepoRef, stderr: string, fallback: string) {
  const lines = stderr
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  // git ends with a hint for SSH ("…and the repository exists."): its fatal line says more.
  const said = (lines.find((line) => line.startsWith('fatal: ')) ?? lines.at(-1) ?? fallback)
    .replace(/^fatal: /, '')
    .trim()
  const words = /already exists and is not an empty directory/.test(stderr)
    ? folderTaken(repo.name)
    : NOT_FOUND.test(stderr)
      ? `Gui can’t see ${repo.fullName}. Check the name. If it’s private, connect GitHub and allow it there.`
      : OFFLINE.test(stderr)
        ? 'GitHub isn’t answering. Check your connection.'
        : `Couldn’t clone ${repo.name}.`
  return said ? `${words}\n${said}` : words
}

/** Clones into `parent/<name>` and returns that folder. Fails if it's already there. */
export async function cloneRepo(repo: RepoRef, parent: string): Promise<string> {
  const dest = join(parent, repo.name)
  if (existsSync(dest)) throw new Error(folderTaken(repo.name))
  await developerTools.requireGit()
  // No prompt for credentials: there's no terminal to answer it, so a private repo fails
  // fast instead of hanging. The user's git credential helper still applies.
  const env = { ...(await getShellEnv()), GIT_TERMINAL_PROMPT: '0' }
  const git = await findGit(env)
  if (!git) throw new Error(`Couldn’t clone ${repo.name}.\ngit wasn’t found on PATH.`)
  await new Promise<void>((ok, fail) => {
    execFile(
      git,
      ['clone', '--', repo.url, dest],
      { env, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 },
      (error, _stdout, stderr) => {
        if (!error) return ok()
        fail(new Error(cloneFailure(repo, stderr, error.message)))
      },
    )
  })
  return dest
}
