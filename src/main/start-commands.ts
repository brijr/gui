import { lstat, realpath, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path'
import { app } from 'electron'
import { isAttachStartCommand, type StartCommand, type StartCommandInput } from '../shared/types'
import { isLoopback } from './loopback'
import { ADDRESS_MUST_BE, type NameLeads, nameIn, nameRefusal } from './own-names'
import {
  type DetectedProject,
  detectProject,
  type PackageManagerFallback,
  realRelative,
  startsExpo,
} from './project'
import { canonical, rootStore } from './root-store'
import { mayHoldSecrets } from './secret-files'
import { mainWorktreeRoot } from './worktree'

/**
 * Start commands set in Gui, by project root: how to start a project whose app Gui can't
 * find or starts wrong (another script, another folder, a command outside package.json).
 * In Gui's data rather than the project, so a project can't set its own.
 */

/** The longest start command Gui takes: short enough for the trust prompt to show whole. */
export const MAX_START_COMMAND = 2000

const isStartCommand = (value: unknown): value is StartCommand => {
  if (!value || typeof value !== 'object') return false
  const { mode, command, dir, url, logFile, previous } = value as Record<string, unknown>
  if (mode === 'attach') {
    return (
      typeof url === 'string' &&
      (logFile === null || typeof logFile === 'string') &&
      (previous === undefined || (isStartCommand(previous) && !isAttachStartCommand(previous)))
    )
  }
  if (mode !== undefined && mode !== 'spawn') return false
  return (
    typeof command === 'string' &&
    (dir === null || typeof dir === 'string') &&
    (url === null || typeof url === 'string')
  )
}

const isStartCommandEntry = (value: unknown): value is StartCommand | null =>
  value === null || isStartCommand(value)

const { load, update, copy } = rootStore('start-commands.json', isStartCommandEntry)
/** The project was renamed: its command goes along, and asks again before it runs. */
export const copyStartCommand = copy

export async function getStartCommand(root: string): Promise<StartCommand | null> {
  return startOf(await load(), await canonical(root))
}

async function startOf(
  saved: Record<string, StartCommand | null>,
  path: string,
): Promise<StartCommand | null> {
  if (Object.hasOwn(saved, path)) return saved[path] ?? null
  if (Object.keys(saved).length === 0) return null
  const main = mainWorktreeRoot(path)
  const inherited = main ? (saved[main] ?? null) : null
  if (!inherited || isAttachStartCommand(inherited)) return null
  if (inherited.dir) {
    const dirPath = join(path, inherited.dir)
    const rel = await realRelative(path, dirPath)
    const isDir = await stat(dirPath).then(
      (info) => info.isDirectory(),
      () => false,
    )
    if (rel === null || !isDir) return null
  }
  return inherited
}

export async function listStartCommands() {
  return Object.entries(await load()).flatMap(([root, start]) => (start ? [{ root, start }] : []))
}

/**
 * Saves `start` for the project; null goes back to what Gui detects. Connecting to a running
 * server keeps the start command it takes the place of (`previous`).
 */
export async function saveStartCommand(root: string, start: StartCommand | null) {
  const path = await canonical(root)
  const main = start === null ? mainWorktreeRoot(path) : null
  await update(async (saved) => {
    if (isAttachStartCommand(start)) {
      const before = await startOf(saved, path)
      const previous = isAttachStartCommand(before) ? before.previous : before
      if (previous) start = { ...start, previous }
    }
    const { [path]: _old, [root]: _given, ...rest } = saved
    if (start) return { ...rest, [path]: start }
    // If the main worktree has a custom command, record an explicit opt-out for this linked
    // worktree so "Use detected" doesn't immediately fall back to main's command.
    if (main && saved[main]) return { ...rest, [path]: null }
    return rest
  })
}

/** For an agent, after that error; the user has no such tool. */
export const REMOTE_PREVIEW_HINT =
  'To preview a dev server on another machine, use Gui’s remote preview (gui_open_url) instead.'

/**
 * Validates a folder-mode start command preview URL: loopback on this computer, or a name (or a
 * virtual machine's number) `own` lets through; tab.ts asks the user about those before anything
 * starts.
 * Used both when saving through Gui and before starting a server whose config was edited on disk.
 */
export function validateStartCommandUrl(
  raw: string,
  own: (url: string) => boolean = () => false,
): { url: string } | { error: string } {
  const trimmed = raw.trim()
  const withScheme = /^[a-z][\w+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`
  if (!isLoopback(withScheme) && !own(withScheme)) {
    return { error: ADDRESS_MUST_BE }
  }
  return { url: new URL(withScheme).toString() }
}

/** The address as it's saved. One with a name of its own must lead to this computer now. */
async function savedUrl(raw: string, leads: ((url: string) => Promise<NameLeads>) | undefined) {
  const checked = validateStartCommandUrl(raw, (url) => !!leads && nameIn(url) !== null)
  if ('error' in checked) throw new Error(checked.error)
  if (leads && nameIn(checked.url)) {
    const refused = nameRefusal(checked.url, await leads(checked.url))
    if (refused) throw new Error(refused)
  }
  return checked.url
}

/** Throws when `candidate` (its real path, once it exists) may hold secrets or is Gui's own. */
export async function assertSafeLogPath(candidate: string, raw: string): Promise<void> {
  if (mayHoldSecrets(candidate.replace(/\\/g, '/'))) {
    throw new Error(`${raw} can’t be used as a dev server log file.`)
  }
  let userData: string | null = null
  try {
    userData = app.getPath('userData')
  } catch {
    userData = null
  }
  if (userData && (await realRelative(userData, candidate)) !== null) {
    throw new Error(`${raw} can’t be used as a dev server log file.`)
  }
}

/**
 * Validates a relative log file path inside `root` without allowing `..` traversal or
 * symlink escape through any existing ancestor directory.
 */
async function validateRelativeLogFile(root: string, raw: string): Promise<string> {
  const normalized = posix.normalize(raw.split(/[\\/]/).join(posix.sep)).replace(/^\.\//, '')
  if (
    !normalized ||
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('/') ||
    normalized.startsWith('../') ||
    normalized.endsWith('/')
  ) {
    throw new Error(`${raw} isn’t a file path in this project.`)
  }
  const target = join(root, ...normalized.split(posix.sep))
  await assertSafeLogPath(target, raw)
  // Walk up to the nearest existing ancestor so not-yet-created log files (e.g. log/dev.log)
  // are allowed while symlinked directories pointing outside the project (including dangling
  // symlinks) and paths beneath regular files are rejected.
  let probe = target
  while (true) {
    let info: Awaited<ReturnType<typeof lstat>> | null = null
    try {
      info = await lstat(probe)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOTDIR') {
        throw new Error(`${raw} isn’t a valid file path in this project.`)
      }
      if (code !== 'ENOENT') {
        throw new Error(`${raw} isn’t in this project.`)
      }
    }
    if (info) {
      if (probe === target && info.isDirectory()) {
        throw new Error(`${raw} is a folder, not a log file.`)
      }
      if (probe !== target && !info.isDirectory() && !info.isSymbolicLink()) {
        throw new Error(`${raw} isn’t a valid file path in this project.`)
      }
      const rel = await realRelative(root, probe)
      if (rel === null) throw new Error(`${raw} isn’t in this project.`)
      const realProbe = await realpath(probe)
      await assertSafeLogPath(realProbe, raw)
      break
    }
    const parent = dirname(probe)
    if (parent === probe) throw new Error(`${raw} isn’t in this project.`)
    probe = parent
  }
  return normalized
}

/**
 * `abs` relative to the project when it names a file in it, by its own spelling or once links on
 * the way are followed; null when it's elsewhere. The file itself may be a link out of it.
 */
async function inProject(root: string, abs: string): Promise<string | null> {
  const real = join(await canonical(dirname(abs)), basename(abs))
  for (const base of [root, await canonical(root)]) {
    for (const path of [abs, real]) {
      const rel = relative(base, path)
      if (rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) return rel
    }
  }
  return null
}

/**
 * A start command as it's saved, or an error saying what's wrong with it. The folder must
 * really be in the project (a symlink on the way could lead out of it), and the address
 * must be on this Mac or in a virtual machine on it: the preview only shows the user's own app.
 * `leads` looks up a name such as myapp.test; saving one says nothing yet of whose app it is.
 */
export async function validateStartCommand(
  root: string,
  input: StartCommandInput,
  leads?: (url: string) => Promise<NameLeads>,
): Promise<StartCommand> {
  if (input.mode === 'attach') {
    const address = (input.url ?? '').trim()
    if (!address) throw new Error('Enter the address where your app is running.')
    const url = await savedUrl(address, leads)
    // It's kept as plain text, shown, and given to the agent.
    const { username, password } = new URL(url)
    if (username || password)
      throw new Error('Leave the user name and password out of the address.')

    let logFile: string | null = null
    const rawLog = (input.logFile ?? '').trim()
    if (rawLog) {
      if (/[\0\r\n]/.test(rawLog)) throw new Error('Put the log file path on one line.')
      const abs = isAbsolute(rawLog) ? resolve(rawLog) : null
      // A full path into the project (what `gui --log-file` sends) must stay in it, like a
      // relative one: a link in a cloned repo could lead anywhere.
      const inside = abs ? await inProject(root, abs) : rawLog
      if (inside !== null) {
        logFile = await validateRelativeLogFile(root, inside)
      } else if (abs) {
        await assertSafeLogPath(abs, rawLog)
        const info = await lstat(abs).catch(() => null)
        if (info?.isDirectory()) {
          throw new Error(`${rawLog} is a folder, not a log file.`)
        }
        if (info) {
          const realAbs = await realpath(abs).catch(() => null)
          if (!realAbs) throw new Error(`${rawLog} can’t be used as a dev server log file.`)
          await assertSafeLogPath(realAbs, rawLog)
        }
        logFile = abs
      }
    }
    return { mode: 'attach', url, logFile }
  }

  const command = (input.command ?? '').trim()
  if (!command) throw new Error('Enter the command that starts your app.')
  if (command.length > MAX_START_COMMAND) throw new Error('That command is too long.')
  if (/[\0\r\n]/.test(command)) throw new Error('Put the command on one line.')

  let dir: string | null = null
  const given = (input.dir ?? '')
    .trim()
    .replace(/^\.\/+/, '')
    .replace(/\/+$/, '')
  if (given && given !== '.') {
    const rel = await realRelative(root, join(root, given))
    const isDir = await stat(join(root, given)).then(
      (info) => info.isDirectory(),
      () => false,
    )
    if (rel === null || !isDir) throw new Error(`${given} isn’t a folder in this project.`)
    dir = rel ? rel.split(/[\\/]/).join(posix.sep) : null
  }

  let url: string | null = null
  const address = (input.url ?? '').trim()
  if (address) url = await savedUrl(address, leads)
  return { command, dir, url }
}

/** What to run in the project: the start command set in Gui, or else what Gui detects. */
export async function resolveProject(
  root: string,
  preferredApp: string | null,
  fallback: PackageManagerFallback = 'npm',
  shownPage?: string,
): Promise<DetectedProject> {
  const [detected, custom] = await Promise.all([
    detectProject(root, preferredApp, fallback, shownPage),
    getStartCommand(root),
  ])
  if (!custom) return detected
  if (isAttachStartCommand(custom)) {
    return {
      project: {
        ...detected.project,
        devCommand: null,
        devScript: null,
        appDir: null,
        custom,
        expo: null,
      },
      apps: detected.apps,
      // Attached to an external server: there's nothing to choose.
      choosing: false,
    }
  }
  return {
    project: {
      ...detected.project,
      devCommand: custom.command,
      devScript: custom.command,
      appDir: custom.dir,
      custom,
      expo: startsExpo(custom.command) ? { port: null, portArg: null } : null,
      staticSite: false,
      staticPage: undefined,
    },
    apps: detected.apps,
    // The command says what to run: there's nothing to choose.
    choosing: false,
  }
}
