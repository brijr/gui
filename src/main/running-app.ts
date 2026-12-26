import { realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { IS_WINDOWS } from '../shared/platform'
import { portOf } from './app-address'
import { listenersOn, processFolder } from './ports'
import { killProcessTree } from './process'
import { realRelative } from './project'
import { validateStartCommandUrl } from './start-commands'
import { windowsCommandLine } from './windows-processes'

/**
 * An app that already runs, started outside Gui (in a terminal, by an agent): Next.js 16.2,
 * Astro 7 and Vite 8.4 refuse to start a second time in a folder, and say where the first one is.
 */

/** Said on one line, the address on it or on one of the next few. */
const REFUSALS = [
  /Another (?:next dev|astro (?:dev|preview)) server is already running/i,
  /Found another Vite (?:dev|preview) process for this project/i,
]
/** `astro dev --background`: the server stays on after the command that started it has ended. */
const IN_BACKGROUND =
  /(?:Dev|Preview) server (?:already )?running at (https?:\/\/[^\s"'\\]+) \(pid \d/i
const LABELLED = /\b(?:Local|URL):\s+(https?:\/\/[^\s"'\\]+)/i
const ANY_URL = /https?:\/\/[^\s"'\\]+/i
/** How many lines after a refusal its address is looked for on. */
const NEAR = 8

/** Reads a starting server's output, line by line, for the app that's in its way. */
export class RefusalReader {
  /** The address the other server is at, when one was named that Gui can show */
  url: string | null = null
  private left = 0

  read(line: string) {
    if (this.url) return
    const refused = REFUSALS.some((pattern) => pattern.test(line))
    if (refused) this.left = NEAR
    const found =
      IN_BACKGROUND.exec(line)?.[1] ??
      (refused ? ANY_URL.exec(line)?.[0] : this.left-- > 0 ? LABELLED.exec(line)?.[1] : undefined)
    if (found) this.url = shownAt(found)
  }
}

/** The address as Gui opens it; null when it isn't on this computer. */
function shownAt(printed: string) {
  const checked = validateStartCommandUrl(printed.replace(/[).,;]+$/, ''))
  if ('error' in checked) return null
  const url = new URL(checked.url)
  if (url.hostname === '0.0.0.0') url.hostname = 'localhost'
  url.username = ''
  url.password = ''
  return url.toString()
}

/** Whether what listens at `url` can be told to be `folder`'s own app, so Gui may stop it. */
export const isOwnApp = async (url: string, folder: string) =>
  ((await ownersIn(portOf(url), folder))?.length ?? 0) > 0

/**
 * The processes that listen on `port` (none is an empty list), when each can be told to work in
 * `folder`; null when one can't: another project's, another user's, or one the system doesn't say
 * enough about.
 */
async function ownersIn(port: number, folder: string): Promise<number[] | null> {
  // A project that is the home folder, or above it, would count everything as its own.
  if ((await realRelative(folder, homedir())) !== null) return null
  const listeners = await listenersOn(port)
  if (listeners === null) return null
  const pids = [...new Set(listeners.map((listener) => listener.pid))]
  for (const pid of pids) {
    if (pid <= 1 || pid === process.pid || !(await worksIn(pid, folder))) return null
  }
  return pids
}

async function worksIn(pid: number, folder: string) {
  // Windows doesn't say which folder a process works in, only what it was started with: a dev
  // server's own program, in the project's node_modules, has the folder in its path.
  if (IS_WINDOWS) return namesFolder(await windowsCommandLine(pid), folder)
  const [cwd, own] = [await processFolder(pid), await realpath(folder).catch(() => null)]
  // The system names it with links resolved. Its disk isn't asked: it may be a network one that's gone.
  return cwd !== null && own !== null && `${cwd}/`.startsWith(`${own}/`)
}

/** Whether a Windows command line has a path inside `folder`: all of its name, not its start. */
export function namesFolder(commandLine: string | null, folder: string) {
  const plain = (path: string) => path.replaceAll('/', '\\').toLowerCase()
  const inside = `${plain(folder).replace(/\\+$/, '')}\\`
  // A drive's root holds everything.
  if (!commandLine || /^[a-z]:\\$/.test(inside)) return false
  const line = plain(commandLine)
  for (let at = line.indexOf(inside); at >= 0; at = line.indexOf(inside, at + 1)) {
    if (at === 0 || /["'\s=]/.test(line[at - 1] ?? '')) return true
  }
  return false
}

/** How long it gets to stop by itself: as long as Astro gives its own. */
const STOP_MS = 5000
const CHECK_MS = 100

const isRunning = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * Stops the app at `url`, which Gui didn't start: only what listens there, and only while it can
 * still be told to be `folder`'s own, looked at again right before each signal. True once it's
 * gone, or was already.
 */
export async function stopAppAt(url: string, folder: string): Promise<boolean> {
  const port = portOf(url)
  for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
    const pids = await ownersIn(port, folder)
    if (!pids) return false
    if (pids.length === 0) return true
    for (const pid of pids) {
      if (IS_WINDOWS) await killProcessTree(pid)
      else {
        try {
          process.kill(pid, signal)
        } catch {
          // It ended by itself, or isn't the user's to stop: looked at below.
        }
      }
    }
    for (let waited = 0; waited < STOP_MS; waited += CHECK_MS) {
      if (!pids.some(isRunning)) return true
      await new Promise((resolve) => setTimeout(resolve, CHECK_MS))
    }
  }
  return false
}
