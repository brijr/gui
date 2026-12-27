import { readdir, readFile, readlink } from 'node:fs/promises'
import { type AddressInfo, connect, createServer, type Socket } from 'node:net'
import { pipeline } from 'node:stream'
import { IS_MAC, IS_WINDOWS } from '../shared/platform'
import { execFile } from './process'
import {
  keepReader,
  windowsGroups,
  windowsListeners,
  windowsListenersOf,
} from './windows-processes'

export interface Listener {
  pid: number
  /** Host part of the bound address, e.g. '127.0.0.1', '*', '[::1]', '[::]' */
  host: string
  /** On a Mac: `*` is every address, IPv6 ones too, rather than every IPv4 one */
  six?: true
}

/**
 * lsof, for TCP listeners. Without `-b` it looks at every mounted disk before it answers, and one
 * that doesn't respond (a NAS asleep, a VPN's share) holds it up past `run`'s limit; `-w` leaves
 * out its warning about that.
 */
const LSOF = ['-b', '-w', '-nP', '-sTCP:LISTEN', '-Fpnt']

/** Its output; null when it couldn't run or timed out. */
function run(command: string, args: string[], env = process.env) {
  return new Promise<string | null>((resolve) => {
    execFile(command, args, { timeout: 3000, env }, (error, stdout) => {
      // lsof exits 1 when nothing matches: it ran, and its output (none) is the answer.
      const ran = !error || (typeof error.code === 'number' && !error.killed)
      resolve(ran || stdout ? String(stdout) : null)
    })
  })
}

/**
 * TCP listeners on a port, or null when lsof isn't available. `contested` is for telling
 * several apart: Linux, which has to read every process to learn who holds a socket, then
 * answers none for a port with only one.
 */
export async function listenersOn(
  port: number,
  { contested = false } = {},
): Promise<Listener[] | null> {
  if (IS_WINDOWS) {
    const all = await windowsListeners()
    if (all === null) return null
    return all.filter((listener) => listener.port === port)
  }
  if (!IS_MAC) return procListeners('all', { unowned: true, port, contested })
  const out = await run('/usr/sbin/lsof', [...LSOF, `-iTCP:${port}`])
  return out === null ? null : lsofListeners(out)
}

/** Every TCP listener of the user's programs (Mac and Linux). */
export async function allListeners(): Promise<PortListener[] | null> {
  if (!IS_MAC) return procListeners('all', { unowned: true })
  const out = await run('/usr/sbin/lsof', [...LSOF, '-iTCP'])
  return out === null ? null : lsofListeners(out)
}

export interface PortListener extends Listener {
  port: number
}

/** `*:5173` → { host: '*', port: 5173 }, as lsof names a listening socket. */
function parseAddress(name: string) {
  const colon = name.lastIndexOf(':')
  const port = Number(name.slice(colon + 1))
  return colon > 0 && Number.isInteger(port) && port > 0
    ? { host: name.slice(0, colon), port }
    : null
}

/** What lsof found: a process, then its sockets, each as its type and its address. */
function lsofListeners(out: string) {
  const listeners: PortListener[] = []
  let pid = 0
  let six = false
  for (const line of out.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1))
    else if (line.startsWith('t')) six = line === 'tIPv6'
    else if (line.startsWith('n') && pid) {
      const address = parseAddress(line.slice(1))
      if (!address) continue
      listeners.push({ pid, ...address, ...(six && address.host === '*' ? { six } : {}) })
    }
  }
  return listeners
}

/** Before a server starts: on Windows, has `listenersOf` answer sooner while it does. */
export function expectListeners() {
  if (IS_WINDOWS) keepReader()
}

/**
 * TCP listeners held by the process `root` or anything it started: its descendants, and
 * whatever is in its process group. Null when lsof isn't available.
 */
export async function listenersOf(root: number): Promise<PortListener[] | null> {
  if (IS_WINDOWS) return windowsListenersOf(root)
  const table = await run('/bin/ps', ['-A', '-o', 'pid=,ppid=,pgid='])
  const pids = table === null ? [root] : descendants(table, root)
  if (!IS_MAC) return procListeners(pids, { unowned: false })
  const out = await run('/usr/sbin/lsof', [...LSOF, '-a', '-iTCP', '-p', pids.join(',')])
  return out === null ? null : lsofListeners(out)
}

export interface ProcReader {
  readFile(path: string): Promise<string>
  readdir(path: string): Promise<string[]>
  readlink(path: string): Promise<string>
}

const PROC: ProcReader = {
  readFile: (path) => readFile(path, 'utf8'),
  readdir: (path) => readdir(path),
  readlink: (path) => readlink(path),
}

async function procSockets(reader: ProcReader) {
  const sockets = new Map<string, { host: string; port: number }>()
  let read = false
  for (const [file, v6] of [
    ['/proc/net/tcp', false],
    ['/proc/net/tcp6', true],
  ] as const) {
    const text = await reader.readFile(file).catch(() => null)
    if (text === null) continue
    read = true
    for (const line of text.split('\n').slice(1)) {
      const fields = line.trim().split(/\s+/)
      const local = fields[1]
      const inode = fields[9]
      if (fields[3] !== '0A' || !local || !inode) continue
      const [hex, portHex] = local.split(':')
      const port = Number.parseInt(portHex ?? '', 16)
      if (!hex || !Number.isInteger(port) || port <= 0) continue
      sockets.set(inode, { host: v6 ? procIpv6(hex) : procIpv4(hex), port })
    }
  }
  return read ? sockets : null
}

export function procIpv4(hex: string) {
  const bytes = (hex.match(/../g) ?? []).map((pair) => Number.parseInt(pair, 16)).reverse()
  const address = bytes.join('.')
  return address === '0.0.0.0' ? '*' : address
}

export function procIpv6(hex: string) {
  const words = hex.match(/.{8}/g) ?? []
  const bytes = words.flatMap((word) => (word.match(/../g) ?? []).reverse())
  const groups: string[] = []
  for (let i = 0; i < bytes.length; i += 2) groups.push(`${bytes[i]}${bytes[i + 1]}`)
  const full = groups.join(':')
  if (/^(0000:){5}ffff:/i.test(full)) {
    return procIpv4(bytes.slice(12).reverse().join(''))
  }
  return new URL(`http://[${full}]/`).hostname
}

async function socketInodes(pid: number, reader: ProcReader) {
  const inodes = new Set<string>()
  const fds = await reader.readdir(`/proc/${pid}/fd`).catch(() => [] as string[])
  for (const fd of fds) {
    const target = await reader.readlink(`/proc/${pid}/fd/${fd}`).catch(() => '')
    const inode = /^socket:\[(\d+)\]$/.exec(target)?.[1]
    if (inode) inodes.add(inode)
  }
  return inodes
}

/**
 * TCP listeners held by `pids` ('all': every process), from /proc. With `port`, only that
 * port's, and no process is read unless a socket listens on it (`contested`: at least two).
 * `unowned` also lists the sockets no readable process holds, with pid 0. Null when /proc/net
 * can't be read.
 */
export async function procListeners(
  pids: number[] | 'all',
  {
    unowned,
    port,
    contested = false,
    reader = PROC,
    self = process.pid,
  }: {
    unowned: boolean
    port?: number
    contested?: boolean
    reader?: ProcReader
    self?: number
  },
): Promise<PortListener[] | null> {
  const sockets = await procSockets(reader)
  if (sockets === null) return null
  if (port !== undefined) {
    for (const [inode, address] of sockets) if (address.port !== port) sockets.delete(inode)
  }
  if (sockets.size < (contested ? 2 : 1)) return []
  if (pids === 'all') {
    pids = (await reader.readdir('/proc').catch(() => [] as string[]))
      .filter((name) => /^\d+$/.test(name))
      .map(Number)
  }
  const inherited = await socketInodes(self, reader)
  const listeners: PortListener[] = []
  const owned = new Set<string>()
  for (const pid of pids) {
    for (const inode of await socketInodes(pid, reader)) {
      if (pid !== self && inherited.has(inode)) continue
      const address = sockets.get(inode)
      if (!address) continue
      owned.add(inode)
      listeners.push({ pid, ...address })
    }
  }
  if (unowned) {
    for (const [inode, address] of sockets) {
      if (!owned.has(inode)) listeners.push({ pid: 0, ...address })
    }
  }
  return listeners
}

/** `root`, its descendants, and the members of its process group, from `ps` output. */
export function descendants(table: string, root: number): number[] {
  const children = new Map<number, number[]>()
  const found = new Set([root])
  for (const line of table.split('\n')) {
    const [pid, ppid, pgid] = line.trim().split(/\s+/).map(Number)
    if (!pid || ppid === undefined) continue
    children.set(ppid, [...(children.get(ppid) ?? []), pid])
    if (pgid === root) found.add(pid)
  }
  const stack = [...found]
  for (let pid = stack.pop(); pid !== undefined; pid = stack.pop()) {
    for (const child of children.get(pid) ?? []) {
      if (!found.has(child)) {
        found.add(child)
        stack.push(child)
      }
    }
  }
  return [...found]
}

/** The folder a process works in (Mac and Linux); null when the system won't say. */
export async function processFolder(pid: number): Promise<string | null> {
  return (await processFolders([pid])).get(pid) ?? null
}

/** The same for several, asked for at once; those the system won't say are left out. */
export async function processFolders(pids: number[]): Promise<Map<number, string>> {
  const folders = new Map<number, string>()
  if (!IS_MAC) {
    await Promise.all(
      pids.map(async (pid) => {
        const folder = await PROC.readlink(`/proc/${pid}/cwd`).catch(() => null)
        if (folder !== null) folders.set(pid, folder)
      }),
    )
    return folders
  }
  // Without `-b`, lsof looks at every mounted disk first, and a network one that doesn't respond
  // holds it up past `run`'s limit; `-w` leaves out its warning about that. Without a UTF-8
  // locale, it writes "é" as "\\xc3\\xa9".
  const env = { ...process.env, LC_ALL: 'en_US.UTF-8' }
  const args = ['-b', '-w', '-a', '-p', pids.join(','), '-d', 'cwd', '-Fpn']
  const out = await run('/usr/sbin/lsof', args, env)
  let pid = 0
  for (const line of out?.split('\n') ?? []) {
    if (line.startsWith('p')) pid = Number(line.slice(1))
    else if (line.startsWith('n/')) folders.set(pid, line.slice(1))
  }
  return folders
}

/** Process group ids for the given pids. */
export async function processGroups(pids: number[]): Promise<Map<number, number>> {
  const groups = new Map<number, number>()
  if (pids.length === 0) return groups
  const known = pids.filter((pid) => pid > 0)
  if (known.length === 0) return groups
  if (IS_WINDOWS) return windowsGroups(known)
  const out = await run('/bin/ps', ['-o', 'pid=,pgid=', '-p', known.join(',')])
  for (const line of out?.split('\n') ?? []) {
    const [pid, pgid] = line.trim().split(/\s+/).map(Number)
    if (pid && pgid) groups.set(pid, pgid)
  }
  return groups
}

/** Loopback host that reaches a listener bound to `host`. */
export function loopbackFor(host: string) {
  return host.startsWith('[') ? '[::1]' : '127.0.0.1'
}

/**
 * The same for `ours` beside the `others` on its port. A Mac lets a program take 127.0.0.1 on a
 * port that another has for every address, and then it's the one that answers there: ours still
 * does at [::1].
 */
export function loopbackBeside(ours: Listener, others: Listener[]) {
  const taken = others.some((l) => l.host === '127.0.0.1' || (l.host === '*' && !l.six))
  return ours.six && taken ? '[::1]' : loopbackFor(ours.host)
}

export function portOpen(host: string, port: number) {
  return new Promise<boolean>((resolve) => {
    const socket = connect({ host, port })
    const done = (open: boolean) => {
      socket.destroy()
      resolve(open)
    }
    socket.setTimeout(1000, () => done(false))
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
  })
}

/** A port on 127.0.0.1 that leads to `port` on ::1, until `signal`. */
export function relayToSix(port: number, signal: AbortSignal) {
  return new Promise<number>((resolve, reject) => {
    const open = new Set<Socket>()
    const server = createServer((from) => {
      const to = connect({ host: '::1', port })
      for (const socket of [from, to]) {
        open.add(socket)
        socket.once('close', () => open.delete(socket))
      }
      pipeline(from, to, from, () => {})
    })
    const close = () => {
      server.close()
      for (const socket of open) socket.destroy()
    }
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      if (signal.aborted) close()
      else signal.addEventListener('abort', close, { once: true })
      resolve((server.address() as AddressInfo).port)
    })
  })
}
