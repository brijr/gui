import { createRequire } from 'node:module'
import { childEnv, execFile, spawnProcess, writeInput } from './process'

/**
 * Windows' answers to `ps` and `lsof`, for ports.ts. Windows has no process groups, so
 * "everything a dev server started" is the processes descended from its shell, found by
 * parent pid (Windows never re-parents a process whose parent exits).
 *
 * Measured on GitHub's windows-latest runner: `netstat -ano` takes about 20 ms; the process
 * table, from PowerShell's CIM (wmic is gone from current Windows), about 300 ms warm and
 * 2.5 s the first time. So the table is read again only when a process starts listening
 * that the last table didn't know, and by a PowerShell that's already running while a dev
 * server starts (`keepReader`): about 40 ms.
 *
 * PowerShell can be blocked (a company's rule) or slow (over 15 s on some machines with ARM). Then
 * the server's console says which processes are its own (`consoleOf`).
 */

export interface WindowsListener {
  pid: number
  /** As lsof names it: '*' for 0.0.0.0, '127.0.0.1', '[::]', '[::1]' */
  host: string
  port: number
}

const system32 = () => `${process.env.SystemRoot ?? 'C:\\Windows'}\\System32`

/**
 * What's run here is Windows' own. PowerShell looks for each command on the PATH as well, and
 * would wait there for as long as a folder on a disk that's gone takes to say so.
 */
const env = () => childEnv(process.env, { PATH: system32() })

function run(file: string, args: string[], timeout: number) {
  return new Promise<string | null>((resolve) => {
    const options = { env: env(), timeout, maxBuffer: 16 * 1024 * 1024 }
    execFile(file, args, options, (error, stdout) => resolve(error ? null : String(stdout)))
  })
}

/** TCP sockets in the LISTENING state from `netstat -ano` output, IPv4 and IPv6. */
export function parseNetstat(text: string): WindowsListener[] {
  const listeners: WindowsListener[] = []
  for (const line of text.split(/\r?\n/)) {
    // Proto, local address, foreign address, state, pid. The state is localized on some
    // Windows; a listening socket is the one whose foreign port is 0.
    const fields = line.trim().split(/\s+/)
    if (fields.length !== 5 || fields[0] !== 'TCP') continue
    const [, local = '', foreign = '', , pidText = ''] = fields
    if (!/:0$/.test(foreign)) continue
    const colon = local.lastIndexOf(':')
    const port = Number(local.slice(colon + 1))
    const pid = Number(pidText)
    if (colon <= 0 || !Number.isInteger(port) || port <= 0 || !Number.isInteger(pid)) continue
    const address = local.slice(0, colon)
    listeners.push({ pid, port, host: address === '0.0.0.0' ? '*' : address })
  }
  return listeners
}

/** Every listening TCP socket, or null when netstat couldn't run. */
export async function windowsListeners(): Promise<WindowsListener[] | null> {
  const netstat = `${system32()}\\netstat.exe`
  const [v4, v6] = await Promise.all([
    run(netstat, ['-ano', '-p', 'TCP'], 5000),
    run(netstat, ['-ano', '-p', 'TCPv6'], 5000),
  ])
  if (v4 === null && v6 === null) return null
  return [...parseNetstat(v4 ?? ''), ...parseNetstat(v6 ?? '')]
}

/** `pid ppid` lines → each process's parent. */
export function parseParents(text: string): Map<number, number> {
  const parents = new Map<number, number>()
  for (const line of text.split(/\r?\n/)) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number)
    if (pid && ppid !== undefined && Number.isInteger(ppid)) parents.set(pid, ppid)
  }
  return parents
}

const TABLE_SCRIPT =
  'Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId)" }'

const powershell = () => `${system32()}\\WindowsPowerShell\\v1.0\\powershell.exe`
const PS_FLAGS = ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command']
/** How long a read of the table gets: seconds, the first time. */
const READ_MS = 15_000

/**
 * Reads the table for each line it's sent. Asking about one process first loads what that
 * takes. `$input`, as a locked-down PowerShell (constrained language) refuses [Console]::In.
 */
const READER_SCRIPT = `Get-CimInstance Win32_Process -Filter 'ProcessId=4' | Out-Null; $input | ForEach-Object { ${TABLE_SCRIPT}; 'end' }`
/** Most servers open their port well within this; a later one waits for a new PowerShell. */
const IDLE_MS = 30_000

type Answer = Map<number, number> | null | undefined
interface Reader {
  /** The table as read after this call; null when it took too long, undefined when it failed. */
  ask(): Promise<Answer>
  /** Starts its idle time again. */
  stay(): void
}
let reader: Reader | null = null
/** One took too long: none is kept again, so whatever holds it up does so only once. */
let gaveUp = false

/** The processes in the console of each shell asked about since a pid began to listen. */
const consoles = new Map<number, Promise<Set<number> | null>>()

/**
 * Keeps a PowerShell ready to read the process table, until it hasn't been asked for a while.
 * It ends by itself when Gui does, which closes its input.
 */
export function keepReader() {
  // A new shell may have an ended one's pid.
  consoles.clear()
  if (gaveUp) return
  if (reader) return reader.stay()
  try {
    reader = startReader()
  } catch {
    // PowerShell can't start: `readParents` says so to whoever asks.
  }
}

function startReader(): Reader {
  const child = spawnProcess(powershell(), [...PS_FLAGS, READER_SCRIPT], {
    env: env(),
    stdio: ['pipe', 'pipe', 'ignore'],
  })
  // Not one of the children a restart of Gui would cut short.
  child.unref()
  /** Who asked, answered in order */
  const asked: ((answer: Answer) => void)[] = []
  let partial = ''
  let rows: string[] = []
  let timer: NodeJS.Timeout | undefined
  const close = (answer: null | undefined) => {
    if (reader === self) reader = null
    clearTimeout(timer)
    child.kill()
    for (const settle of asked.splice(0)) settle(answer)
  }
  const self: Reader = {
    ask: () =>
      new Promise((resolve) => {
        const late = setTimeout(() => {
          gaveUp = true
          close(null)
        }, READ_MS)
        asked.push((answer) => {
          clearTimeout(late)
          resolve(answer)
        })
        self.stay()
        if (!writeInput(child, Buffer.from('\n'))) close(undefined)
      }),
    stay() {
      clearTimeout(timer)
      timer = setTimeout(close, IDLE_MS, undefined)
      timer.unref()
    },
  }
  child.once('error', () => close(undefined))
  child.once('exit', () => close(undefined))
  child.stdout?.on('data', (chunk: Buffer) => {
    const lines = (partial + chunk.toString()).split(/\r?\n/)
    partial = lines.pop() ?? ''
    for (const line of lines) {
      if (line !== 'end') {
        rows.push(line)
        continue
      }
      const parents = parseParents(rows.join('\n'))
      rows = []
      asked.shift()?.(parents.size > 0 ? parents : undefined)
    }
  })
  self.stay()
  return self
}

/** Each running process's parent as of now, or null when PowerShell couldn't say. */
export async function readParents(): Promise<Map<number, number> | null> {
  // It began to start before a new one would: when it's too slow, so is a new one.
  const answer = await reader?.ask()
  if (answer !== undefined) return answer
  const out = await run(powershell(), [...PS_FLAGS, TABLE_SCRIPT], READ_MS)
  return out === null ? null : parseParents(out)
}

/** How long a look at the ports waits for the table; then it goes by the console (`consoleOf`). */
const PATIENCE_MS = 4000
/** How long PowerShell isn't asked again once it couldn't say. */
const QUIET_MS = 60_000

let table: Map<number, number> | null = null
let listening = new Set<number>()
/** The read under way: whether it told anything, or false once it has been too long. */
let reading: Promise<boolean> | null = null
let quietUntil = 0

/** Reads `table` anew. False when PowerShell can't say, or not soon: then it's read all the same. */
function readTable(): Promise<boolean> {
  if (Date.now() < quietUntil) return Promise.resolve(false)
  const done = readParents()
    .catch(() => null)
    .then((parents) => {
      reading = null
      // It can start and still list nothing, where Windows' own list of processes is broken.
      table = parents?.size ? parents : null
      if (!table) quietUntil = Date.now() + QUIET_MS
      return table !== null
    })
  const late = new Promise<boolean>((resolve) => {
    setTimeout(resolve, PATIENCE_MS, false).unref()
  })
  reading = Promise.race([done, late])
  return reading
}

/**
 * The process table, read again only when one of `pids` (listening processes) wasn't
 * listening the last time: a new server, or a reused pid, which would have stopped
 * listening (its process exited) before Windows gave the pid out again. Null when PowerShell
 * can't say who they are, or not soon.
 */
async function parentsFor(pids: number[]) {
  // Two servers starting look at once: the second waits for the table the first is reading,
  // rather than take the old one, whose numbers may be other processes' now.
  while (reading) if (!(await reading)) return null
  const stale = table === null || pids.some((pid) => !listening.has(pid))
  listening = new Set(pids)
  return !stale || (await readTable()) ? table : null
}

/** How long that takes at most; mostly 50 ms. */
const CONSOLE_MS = 5000

/**
 * What stands in for the table without PowerShell: the processes in the console of `root`, a shell
 * that Gui started in a terminal of its own. They are all its own, since nobody else's program gets
 * into that console. Some of its own can be missing (one started without a console), so for those
 * it's as if nothing were known. It's what node-pty itself asks when it ends a terminal.
 */
async function consoleOf(root: number): Promise<Set<number>> {
  const asked = consoles.get(root) ?? askConsole(root).catch(() => null)
  consoles.set(root, asked)
  const members = await asked
  if (members) return members
  if (consoles.get(root) === asked) consoles.delete(root)
  return new Set([root])
}

function askConsole(root: number) {
  return new Promise<Set<number> | null>((resolve) => {
    const script = createRequire(import.meta.url).resolve(
      'node-pty/lib/conpty_console_list_agent.js',
    )
    const child = spawnProcess(process.execPath, [script, String(root)], {
      env: env(),
      extra: { ELECTRON_RUN_AS_NODE: '1' },
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    })
    const late = setTimeout(() => child.kill(), CONSOLE_MS)
    child.once('message', (said: { consoleProcessList?: number[] }) => {
      const members = new Set(said.consoleProcessList)
      resolve(members.has(root) ? members : null)
    })
    const end = () => {
      clearTimeout(late)
      resolve(null)
    }
    child.once('error', end)
    child.once('exit', end)
  })
}

/** `root` and every process descended from it in `parents`. */
export function descendantsIn(parents: Map<number, number>, root: number): Set<number> {
  const children = new Map<number, number[]>()
  for (const [pid, ppid] of parents) children.set(ppid, [...(children.get(ppid) ?? []), pid])
  const found = new Set([root])
  const stack = [root]
  for (let pid = stack.pop(); pid !== undefined; pid = stack.pop()) {
    for (const child of children.get(pid) ?? []) {
      if (!found.has(child)) {
        found.add(child)
        stack.push(child)
      }
    }
  }
  return found
}

/**
 * Stands in for a process group: the ancestor of `pid` that Gui itself started (whose
 * parent is `self`), as a dev server's shell is; else `pid`.
 */
export function leaderIn(parents: Map<number, number>, pid: number, self: number) {
  const seen = new Set<number>()
  for (let current = pid; !seen.has(current); ) {
    seen.add(current)
    const parent = parents.get(current)
    if (parent === undefined || parent === 0) break
    if (parent === self) return current
    current = parent
  }
  return pid
}

/** The processes listening at the last look. */
let lastPids = new Set<number>()

/** Listeners held by `root` or anything descended from it; null when netstat can't run. */
export async function windowsListenersOf(root: number): Promise<WindowsListener[] | null> {
  const all = await windowsListeners()
  if (all === null) return null
  const pids = new Set(all.map((l) => l.pid))
  // As with the table (`parentsFor`): a pid that wasn't listening the last time may be reused.
  if ([...pids].some((pid) => !lastPids.has(pid))) consoles.clear()
  lastPids = pids
  const parents = await parentsFor([...pids])
  const tree = parents ? descendantsIn(parents, root) : await consoleOf(root)
  return all.filter((listener) => tree.has(listener.pid))
}

/** Each pid's stand-in group (`leaderIn`), as ports.ts `processGroups` gives on a Mac. */
export async function windowsGroups(pids: number[]): Promise<Map<number, number>> {
  const lacking = () => table === null || pids.some((pid) => !table?.has(pid))
  while (reading && lacking()) if (!(await reading)) break
  if (!reading && lacking()) await readTable()
  const parents = table
  const shells = await Promise.all(
    [...consoles].map(async ([pid, all]) => ({ pid, all: await all })),
  )
  const shellOf = (pid: number) => shells.find(({ all }) => all?.has(pid))?.pid ?? pid
  const groups = new Map<number, number>()
  for (const pid of pids) {
    groups.set(pid, parents?.has(pid) ? leaderIn(parents, pid, process.pid) : shellOf(pid))
  }
  return groups
}

/**
 * What `pid` was started with, its program's path first; null when PowerShell can't say. Each
 * character is asked for as its number, since PowerShell writes text in the console's code page:
 * in an English Windows' (437), é is a byte that isn't UTF-8, ş comes out as s, and 東 as `?`.
 */
export async function windowsCommandLine(pid: number): Promise<string | null> {
  const line = `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}' -Property CommandLine).CommandLine`
  // Casts only: a locked-down PowerShell (constrained language) refuses [Console]::OutputEncoding.
  const script = `[int[]][char[]]${line} -join ' '`
  const out = await run(powershell(), [...PS_FLAGS, script], READ_MS)
  return out === null ? null : parseCharacters(out) || null
}

const ENVIRONMENT_SCRIPT = String.raw`'HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager\Environment', 'HKCU:\Environment' | ForEach-Object { (Get-ItemProperty $_).PSObject.Properties | ForEach-Object { [int[]][char[]]"$($_.Name)=$($_.Value)" -join ' ' } }`

/**
 * The PATH a program started now would get, from the registry, where installers add to it: the
 * computer's folders, then the user's. Null when PowerShell can't say.
 */
export async function readRegistryPath(timeout: number): Promise<string | null> {
  const out = await run(powershell(), [...PS_FLAGS, ENVIRONMENT_SCRIPT], timeout)
  return out === null ? null : registryPath(out, process.env)
}

/**
 * That PATH in the script's lines, each a `name=value` as `parseCharacters` reads it. PowerShell
 * fills in the `%NAMES%` it was started with; those that came with the installer too
 * (`%NVM_SYMLINK%`) are in the registry beside it.
 */
export function registryPath(lines: string, env: NodeJS.ProcessEnv): string | null {
  const values = new Map(Object.entries(env).map(([name, value]) => [name.toUpperCase(), value]))
  const paths: string[] = []
  for (const line of lines.split(/\r?\n/)) {
    const text = parseCharacters(line)
    const eq = text.indexOf('=')
    if (eq <= 0) continue
    const name = text.slice(0, eq).toUpperCase()
    if (name === 'PATH') paths.push(text.slice(eq + 1))
    else values.set(name, text.slice(eq + 1))
  }
  const path = paths.join(';')
  return path
    ? path.replace(/%([^%;]+)%/g, (all, name) => values.get(name.toUpperCase()) ?? all)
    : null
}

/** The text whose characters (UTF-16 units, as Windows and JavaScript both keep it) are listed. */
export function parseCharacters(numbers: string) {
  const units = numbers.match(/\d+/g) ?? []
  return units.map((unit) => String.fromCharCode(Number(unit))).join('')
}
