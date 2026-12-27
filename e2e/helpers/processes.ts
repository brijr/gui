import { spawnSync } from 'node:child_process'

const LSOF = process.platform === 'darwin' ? '/usr/sbin/lsof' : 'lsof'

function lsof(args: string[]): string {
  const result = spawnSync(LSOF, args, {
    encoding: 'utf8',
    maxBuffer: 128 * 1024 * 1024,
    timeout: 30_000,
  })
  // lsof exits 1 when nothing matches or a file was unreadable; stdout is still authoritative.
  return result.stdout ?? ''
}

/** Pids of processes whose working directory is `root` or somewhere inside it. */
export function pidsInDirectory(root: string): number[] {
  const pids: number[] = []
  let pid = 0
  for (const line of lsof(['-nP', '-d', 'cwd', '-Fpn']).split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1))
    else if (line.startsWith('n') && pid > 0) {
      const path = line.slice(1)
      if (path === root || path.startsWith(`${root}/`)) pids.push(pid)
    }
  }
  return pids
}

/** Which processes listen on each TCP address. */
function listeners(): Map<string, Set<number>> {
  const found = new Map<string, Set<number>>()
  let pid = 0
  for (const line of lsof(['-nP', '-iTCP', '-sTCP:LISTEN', '-Fpn']).split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1))
    else if (line.startsWith('n')) {
      const address = line.slice(1)
      found.set(address, (found.get(address) ?? new Set()).add(pid))
    }
  }
  return found
}

/**
 * Dev servers that were started from `root`: processes living in that directory that
 * accept TCP connections. The app runs the dev script with the project as its cwd, so
 * this finds Vite and Next (and any child they fork) without knowing their argv. On Linux what
 * Gui starts also holds open what Gui listens on itself, which makes it no server.
 */
export function devServerPids(root: string): number[] {
  const here = pidsInDirectory(root)
  const own = [...listeners().values()].filter((pids) =>
    [...pids].every((pid) => here.includes(pid)),
  )
  return here.filter((pid) => own.some((pids) => pids.has(pid)))
}

export function killAll(pids: number[]): void {
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // already gone
    }
  }
}
