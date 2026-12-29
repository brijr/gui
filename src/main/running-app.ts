import { realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { IS_WINDOWS } from '../shared/platform'
import { portOf, probePage } from './app-address'
import { allListeners, listenersOn, loopbackFor, processFolder, processFolders } from './ports'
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
/**
 * Any server whose port is fixed: Node.js, Vite with `strictPort`, Python, Go. Not one that says
 * it takes another port instead.
 */
const PORT_TAKEN =
  /\bEADDRINUSE\b|\baddress already in use\b|\bport \d+ is (?:already )?in use(?!.*\b(?:trying|using)\b)/i
/** `:::3000`, `127.0.0.1:3000`, `Port 3000` */
const A_PORT = /(?:\bport |:)(\d{2,5})\b/gi
/** How many lines after a refusal its address is looked for on. */
const NEAR = 8

/** Reads a starting server's output, line by line, for the app that's in its way. */
export class RefusalReader {
  /** The address the other server is at, when one was named that Gui can show */
  url: string | null = null
  /** The port it couldn't have, as it's taken; 0 when it didn't say which */
  taken: number | null = null
  private left = 0

  read(line: string) {
    if (this.url) return
    if (!this.taken) this.taken = portTakenIn(line) ?? this.taken
    const refused = REFUSALS.some((pattern) => pattern.test(line))
    if (refused) this.left = NEAR
    const found =
      IN_BACKGROUND.exec(line)?.[1] ??
      (refused ? ANY_URL.exec(line)?.[0] : this.left-- > 0 ? LABELLED.exec(line)?.[1] : undefined)
    if (found) this.url = shownAt(found)
  }
}

/** The port `line` says is taken: named after that or, by Go, just before it. A time may come first. */
function portTakenIn(line: string) {
  const at = PORT_TAKEN.exec(line)?.index
  if (at === undefined) return null
  const [before, after] = [line.slice(0, at), line.slice(at)].map((part) => [
    ...part.matchAll(A_PORT),
  ])
  return Number((after?.[0] ?? before?.at(-1))?.[1] ?? 0)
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

/** More ports than this from one folder aren't one app. */
const MAX_PORTS = 5
/** Longer than this isn't waited for. Nobody waits for it, and a slow or busy computer needs seconds. */
const LOOK_MS = 15_000
/** Tools with a page of their own: Prisma Studio, Storybook, Mailpit, Jupyter, a debugger. */
const TOOL_PORTS = new Set([5555, 6006, 8025, 8888, 9229])

/**
 * The one web page served from `folder` itself by a program started outside Gui (Django in a
 * terminal, Rails); null with none, or several. Only a program working right in that folder
 * counts: one further in may be another project's. Windows doesn't say where a program works.
 */
export async function appRunningIn(folder: string, limit = LOOK_MS): Promise<string | null> {
  if (IS_WINDOWS) return null
  const done = new AbortController()
  const late = sleep(limit, null, { signal: done.signal }).catch(() => null)
  try {
    return await Promise.race([lookIn(folder), late])
  } finally {
    done.abort()
  }
}

async function lookIn(folder: string) {
  if ((await realRelative(folder, homedir())) !== null) return null
  const own = await realpath(folder).catch(() => null)
  const listeners = own === null ? null : await allListeners()
  if (own === null || !listeners?.length) return null
  const folders = await processFolders([...new Set(listeners.map(({ pid }) => pid))])
  // `php artisan serve` hands over to a server that works in `public`.
  const isOwn = ({ pid }: { pid: number }) =>
    pid !== process.pid && [own, join(own, 'public')].includes(folders.get(pid) ?? '')
  const ports = new Set(listeners.filter(isOwn).map(({ port }) => port))
  if (ports.size > MAX_PORTS) return null
  const pages: string[] = []
  await Promise.all(
    [...ports].map(async (port) => {
      const at = listeners.filter((listener) => listener.port === port)
      // Another program is there too: the page could be that one's.
      if (TOOL_PORTS.has(port) || !at.every(isOwn)) return
      const hosts = [...new Set(at.map(({ host }) => loopbackFor(host)))]
      for (const scheme of ['http', 'https']) {
        const url = `${scheme}://localhost:${port}/`
        const kinds = await Promise.all(hosts.map((host) => probePage(url, host)))
        if (kinds.includes('page')) return void pages.push(url)
      }
    }),
  )
  return pages.length === 1 ? (pages[0] ?? null) : null
}
