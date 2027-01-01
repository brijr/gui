import { realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'
import { IS_WINDOWS } from '../shared/platform'
import type { PackageManager } from '../shared/types'
import { folders, isExecutableFile } from './path-folders'
import { envValue } from './windows-cmd'

/** The extensions Gui can run (process.ts), in PATHEXT's order: `.exe`, and batch files. */
const RUNNABLE = ['.COM', '.EXE', '.BAT', '.CMD']

/**
 * Windows: the names `command` may have on disk. A command named without one of PATHEXT's
 * extensions is looked up with each (`git` → `git.exe`, `npm` → `npm.cmd`), as cmd.exe does.
 */
export function windowsNames(command: string, pathext = process.env.PATHEXT) {
  const listed = (pathext || '.COM;.EXE;.BAT;.CMD')
    .split(';')
    .map((ext) => ext.trim().toUpperCase())
    .filter((ext) => RUNNABLE.includes(ext))
  const dot = command.lastIndexOf('.')
  const ext = dot > 0 ? command.slice(dot).toUpperCase() : ''
  if (RUNNABLE.includes(ext)) return [command]
  return listed.map((ext) => `${command}${ext.toLowerCase()}`)
}

/**
 * Resolves a bare command on PATH, or checks an absolute (or `~/`) path. When it isn't found
 * while a folder on a slow disk hasn't answered (path-folders.ts), it waits a few seconds for
 * that one, unless `wait` is false: then `folders.onLate` says when to look again.
 */
export async function findExecutable(
  command: string,
  path: string | undefined,
  { wait = true }: { wait?: boolean } = {},
) {
  const expanded = command.startsWith('~/') ? join(homedir(), command.slice(2)) : command
  const names = IS_WINDOWS ? windowsNames(expanded) : [expanded]
  if (expanded.includes('/') || (IS_WINDOWS && expanded.includes('\\'))) {
    if (!isAbsolute(expanded)) return null
    for (const name of names) if (await isExecutableFile(name)) return name
    return null
  }
  const dirs = (path ?? '')
    .split(delimiter)
    // Windows allows a quoted entry (`"C:\Program Files\Git\cmd"`).
    .map((entry) => (IS_WINDOWS ? entry.replace(/^"(.*)"$/, '$1') : entry))
    // A relative PATH entry would resolve against Gui's cwd, not the project's.
    .filter((dir) => isAbsolute(dir))
  const look = async () => {
    for (const dir of dirs) {
      const found = await folders.find(dir, names)
      if (found) return found
    }
    return null
  }
  return (await look()) ?? (wait && (await folders.read(dirs)) ? look() : null)
}

/** Resolves `git` to an absolute path on PATH so Windows never runs a `git` in cwd. */
export function findGit(env: NodeJS.ProcessEnv) {
  return findExecutable('git', IS_WINDOWS ? envValue(env, 'PATH') : env.PATH)
}

/**
 * The package manager to fall back to when a project declares none and has no lockfile
 * (including a blank folder or a fresh Gui template): uses Bun when this computer has
 * `bun` on PATH and no `node`, otherwise `npm`.
 */
export async function defaultPackageManagerForPath(
  path: string | undefined,
): Promise<PackageManager> {
  if (await findExecutable('node', path)) return 'npm'
  return (await findExecutable('bun', path)) ? 'bun' : 'npm'
}

/** Another name an agent's CLI may be installed under, which other CLIs may use too. */
export interface CommandFallback {
  command: string
  /** Matches the fallback's real path (symlinks resolved) when it is this agent's CLI */
  owner: RegExp
}

/**
 * Grok's program, by its real path. On Linux its installer gives it the name `cursor-agent` too,
 * where nothing has that.
 */
const GROK = /[\\/]agent-host[^\\/]*$/

/**
 * Finds an agent's CLI on PATH: `command`, else `fallback` if that resolves to the
 * agent's own program. Returns the name it was found by and its path. An agent with a `fallback`
 * has names other CLIs take, so Grok under one of them isn't it.
 */
export async function findAgentCommand(
  command: string,
  fallback: CommandFallback | undefined,
  path: string | undefined,
  options: { wait?: boolean } = {},
): Promise<{ command: string; path: string } | null> {
  const target = (file: string) => realpath(file).catch(() => file)
  const found = await findExecutable(command, path, options)
  if (found && !(fallback && GROK.test(await target(found)))) return { command, path: found }
  if (!fallback) return null
  const other = await findExecutable(fallback.command, path, options)
  if (!other) return null
  const owned = fallback.owner.test(await target(other))
  return owned ? { command: fallback.command, path: other } : null
}
