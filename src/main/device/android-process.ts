import { portOpen } from '../ports'
import { endInput, killProcessGroup, spawnProcess } from '../process'
import type { AndroidBinaries } from './android-setup'
import { DeviceError } from './driver'

/** A headless Android emulator kept alive until released. */
export interface EmulatorKeeper {
  readonly port: number
  readonly serial: string
  /** Settles once the emulator process has exited. */
  readonly over: Promise<void>
  /** True while the emulator process has not yet exited. */
  alive(): boolean
  /** What the emulator said was wrong, in its own words; null if it said nothing. */
  problem(): string | null
  /** Stops the emulator cleanly, falling back to killing its process group. */
  release(): void
}

/** Even console ports Android emulators bind (`port` for console, `port + 1` for adb). */
const PREFERRED_PORTS = [
  5560, 5562, 5564, 5566, 5568, 5570, 5572, 5574, 5576, 5578, 5580, 5582, 5584, 5554, 5556, 5558,
] as const

const SHUTDOWN_GRACE_MS = 6000
const KILL_GRACE_MS = 10_000
/** How much of what the emulator prints as it starts is kept, and of one error shown. */
const MAX_OUTPUT = 16_000
const MAX_PROBLEM = 300
const MAX_EXEC_OUT_BYTES = 32 * 1024 * 1024

/**
 * Keeps the Android emulator alive until either the emulator exits on its own or Gui closes this
 * shell's stdin (normal release OR Gui crash / SIGKILL). Matches `iphone-process.ts`'s `KEEP`
 * pattern so a crashed Gui never leaves a 3 GB QEMU process orphaned.
 */
const KEEP_ANDROID = `adb="$1"; serial="$2"; emu="$3"; shift 3
exec 3<&0
"$emu" "$@" </dev/null >&2 3<&- &
emu_pid=$!
trap '' PIPE HUP INT TERM
(
  read -r _ <&3
  "$adb" -s "$serial" emu kill >/dev/null 2>&1 &
  adb_pid=$!
  for _ in 1 2 3; do kill -0 "$emu_pid" 2>/dev/null || break; sleep 1; done
  kill -KILL "$adb_pid" >/dev/null 2>&1 || true
  if kill -0 "$emu_pid" 2>/dev/null; then
    kill -TERM "$emu_pid" >/dev/null 2>&1 || true
    for _ in 1 2 3; do kill -0 "$emu_pid" 2>/dev/null || break; sleep 1; done
    kill -KILL "$emu_pid" >/dev/null 2>&1 || true
  fi
) >/dev/null 2>&1 &
watch_pid=$!
exec 3<&-
wait "$emu_pid"
code=$?
kill -KILL "$watch_pid" >/dev/null 2>&1 || true
wait "$watch_pid" >/dev/null 2>&1 || true
exit "$code"`

/** What stopped the emulator, out of all it printed: its last fatal error, or else its first. */
export function emulatorProblem(output: string): string | null {
  const said = [...output.matchAll(/^(ERROR|FATAL)\s*\|\s*(.+)$/gm)]
  const [, , problem] = said.findLast(([, level]) => level === 'FATAL') ?? said[0] ?? []
  return problem?.trim().slice(0, MAX_PROBLEM) ?? null
}

/** Ports currently claimed by Gui sessions in this process. */
const claimedPorts = new Set<number>()

/** Parses `adb devices` output into a set of attached serials (e.g. `emulator-5554`). */
export function parseAdbDevices(output: string): Set<string> {
  const serials = new Set<string>()
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('List of devices') || trimmed.startsWith('*')) continue
    const serial = trimmed.split(/\s+/)[0]
    if (serial) serials.add(serial)
  }
  return serials
}

/** Parses `wm size` output, preferring Override size over Physical size. */
export function parseWmSize(output: string): { width: number; height: number } | null {
  const override = /Override size:\s*(\d+)x(\d+)/i.exec(output)
  const physical = /Physical size:\s*(\d+)x(\d+)/i.exec(output)
  const match = override ?? physical
  if (!match) return null
  const width = Number.parseInt(match[1], 10)
  const height = Number.parseInt(match[2], 10)
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null
  return { width, height }
}

/** Parses `wm density` output, preferring Override density over Physical density. */
export function parseWmDensity(output: string): number | null {
  const override = /Override density:\s*(\d+)/i.exec(output)
  const physical = /Physical density:\s*(\d+)/i.exec(output)
  const match = override ?? physical
  if (!match) return null
  const density = Number.parseInt(match[1], 10)
  return Number.isFinite(density) && density > 0 ? density : null
}

/**
 * Device name as React Native's `AndroidInfoHelpers.getFriendlyDeviceName()` reports it to
 * Metro's `/json/list` inspector endpoint (`<model> - <release> - API <sdk>`).
 */
export function friendlyAndroidName(
  model: string,
  release: string,
  sdk: string,
  fallback: string,
): string {
  const m = model.trim()
  const r = release.trim()
  const s = sdk.trim()
  if (m && r && s) return `${m} - ${r} - API ${s}`
  return m || fallback
}

/** Picks a free even port pair (`port`, `port + 1`) for an Android emulator and claims it. */
export async function claimEmulatorPort(
  attachedSerials: ReadonlySet<string> = new Set(),
  isOpen: typeof portOpen = portOpen,
): Promise<{ port: number; release: () => void }> {
  for (const port of PREFERRED_PORTS) {
    if (claimedPorts.has(port) || attachedSerials.has(`emulator-${port}`)) continue
    claimedPorts.add(port)
    const busy = (await isOpen('127.0.0.1', port)) || (await isOpen('127.0.0.1', port + 1))
    if (!busy) {
      return { port, release: () => void claimedPorts.delete(port) }
    }
    claimedPorts.delete(port)
  }
  throw new DeviceError(
    'boot_failed',
    'No free Android emulator port was available. Close another emulator and try again.',
  )
}

/** How the emulator runs, and what with: its environment can say where the virtual phones are. */
export interface EmulatorOptions {
  env?: NodeJS.ProcessEnv
  gpu?: 'host' | 'swiftshader_indirect' | 'auto'
  cores?: number
}

/**
 * Boots `avdId` headless (`-no-window`) on `port` under a stdin-EOF guardian on POSIX so a crash
 * or SIGKILL of Gui shuts the emulator down cleanly instead of leaving QEMU orphaned.
 * Uses `src/main/process.ts` exclusively so env scrubbing and process-tree cleanup apply.
 * Defaults to `-gpu host` and `-cores 2` to use host GPU acceleration and avoid saturating
 * CPU cores with software SwiftShader rendering. The phone is the user's own: `-read-only` keeps
 * nothing of what's done to it, and lets others run from it at the same time.
 */
export function keepEmulator(
  binaries: AndroidBinaries,
  avdId: string,
  port: number,
  options: EmulatorOptions = {},
): EmulatorKeeper {
  const { env, gpu = 'host', cores = 2 } = options
  const serial = `emulator-${port}`
  const emuArgs = [
    '-avd',
    avdId,
    '-port',
    String(port),
    '-no-window',
    '-no-audio',
    '-no-boot-anim',
    '-no-snapshot-save',
    '-read-only',
    '-gpu',
    gpu,
    '-cores',
    String(cores),
  ]

  const posix = process.platform !== 'win32'
  const child = posix
    ? spawnProcess(
        '/bin/sh',
        ['-c', KEEP_ANDROID, 'gui-android', binaries.adb, serial, binaries.emulator, ...emuArgs],
        { cwd: '/', detached: true, env, stdio: ['pipe', 'ignore', 'pipe'] },
      )
    : spawnProcess(binaries.emulator, emuArgs, {
        detached: false,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      })

  let output = ''
  let exited = false
  let released = false
  let killTimer: NodeJS.Timeout | undefined

  // Its errors are on stdout, along with everything else it says. What it says as it starts is
  // what can stop it.
  const heard = (chunk: Buffer) => {
    if (output.length < MAX_OUTPUT) output += chunk.toString('utf8')
  }
  child.stdout?.on('data', heard)
  child.stderr?.on('data', heard)
  child.stdin?.on('error', () => undefined)

  const over = new Promise<void>((resolve) => {
    const finish = () => {
      if (exited) return
      exited = true
      clearTimeout(killTimer)
      if (!released) console.error('[gui] android emulator exited', serial, output.trim())
      resolve()
    }
    child.once('error', finish)
    // Once what it printed last has been read too, as it's there by now.
    child.once('exit', () => setImmediate(finish))
  })

  const release = () => {
    if (released) return
    released = true
    if (exited) return
    const { pid } = child
    if (posix) {
      // Closing stdin wakes KEEP_ANDROID to run `adb emu kill` → SIGTERM → SIGKILL.
      endInput(child)
      if (pid !== undefined) {
        killTimer = setTimeout(() => {
          if (!exited) killProcessGroup(pid, 'SIGKILL', true)
        }, KILL_GRACE_MS)
        killTimer.unref()
      }
      return
    }
    // Windows: ask emulator to quit via adb, then terminate its process tree if it lingers.
    const killer = spawnProcess(binaries.adb, ['-s', serial, 'emu', 'kill'], {
      env,
      stdio: 'ignore',
      timeout: SHUTDOWN_GRACE_MS,
      killSignal: 'SIGKILL',
    })
    killer.once('error', () => undefined)
    if (pid !== undefined) {
      killTimer = setTimeout(() => {
        if (!exited) killProcessGroup(pid, 'SIGKILL', true)
      }, SHUTDOWN_GRACE_MS)
      killTimer.unref()
    }
  }

  return {
    port,
    serial,
    over,
    alive: () => !exited && child.exitCode === null && child.signalCode === null,
    problem: () => emulatorProblem(output),
    release,
  }
}

/** Runs `adb -s <serial> exec-out ...` and returns raw binary stdout (used for PNG screenshots). */
export function execOutBinary(
  adb: string,
  serial: string,
  args: readonly string[],
  options: {
    env?: NodeJS.ProcessEnv
    signal?: AbortSignal
    timeout?: number
    maxBytes?: number
  } = {},
): Promise<Uint8Array> {
  const { env, signal, timeout = 15_000, maxBytes = MAX_EXEC_OUT_BYTES } = options
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DeviceError('other', 'The Android emulator was closed.'))
      return
    }
    const child = spawnProcess(adb, ['-s', serial, 'exec-out', ...args], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const chunks: Buffer[] = []
    let size = 0
    let stderr = ''
    let settled = false

    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      fn()
    }

    const abortChild = (reason: string) => {
      try {
        child.kill('SIGKILL')
      } catch {
        // already exited
      }
      finish(() => reject(new Error(reason)))
    }

    const onAbort = () => abortChild('Aborted')
    signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => abortChild(`Timed out after ${timeout}ms`), timeout)

    child.stdout?.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > maxBytes) {
        abortChild('Output exceeded size limit')
        return
      }
      chunks.push(chunk)
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-1000)
    })
    child.once('error', (error) => finish(() => reject(error)))
    child.once('exit', (code) => {
      finish(() => {
        if (code === 0) resolve(new Uint8Array(Buffer.concat(chunks, size)))
        else reject(new Error(stderr.trim() || `adb exec-out exited with ${code}`))
      })
    })
  })
}
