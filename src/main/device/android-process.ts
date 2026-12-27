import { stripVTControlCharacters } from 'node:util'
import { IS_WINDOWS } from '../../shared/platform'
import { portOpen } from '../ports'
import { endInput, execFile, killProcessGroup, spawnProcess, spawnPty } from '../process'
import { endProcessGroups } from '../process-groups'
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
  /** Stops the emulator, finishing the job even if Gui quits right after. */
  release(): void
}

/** Even console ports Android emulators bind (`port` for console, `port + 1` for adb). */
const PREFERRED_PORTS = [
  5560, 5562, 5564, 5566, 5568, 5570, 5572, 5574, 5576, 5578, 5580, 5582, 5584, 5554, 5556, 5558,
] as const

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

/** What stopped the emulator, out of all it printed: its last error. Earlier ones it got past. */
export function emulatorProblem(output: string): string | null {
  const said = [...output.matchAll(/^(?:ERROR|FATAL)\s*\|\s*(.+)$/gm)]
  return said.at(-1)?.[1].trim().slice(0, MAX_PROBLEM) ?? null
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

/** A started emulator: `stop` ends it. */
interface Started {
  onOutput(listener: (text: string) => void): void
  onOver(listener: () => void): void
  stop(): void
}

/** Under KEEP_ANDROID, which sees to it that the emulator ends when Gui does. */
function startGuarded(
  { adb, emulator }: AndroidBinaries,
  serial: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
): Started {
  const child = spawnProcess(
    '/bin/sh',
    ['-c', KEEP_ANDROID, 'gui-android', adb, serial, emulator, ...args],
    { cwd: '/', detached: true, env, stdio: ['pipe', 'ignore', 'pipe'] },
  )
  child.stdin?.on('error', () => undefined)
  return {
    onOutput: (listener) =>
      child.stderr?.on('data', (chunk: Buffer) => listener(chunk.toString('utf8'))),
    onOver: (listener) => {
      child.once('error', listener)
      // Once what it printed last has been read too, as it's there by now.
      child.once('exit', () => setImmediate(listener))
    },
    stop: () => {
      // Closing stdin wakes KEEP_ANDROID to run `adb emu kill` → SIGTERM → SIGKILL.
      endInput(child)
      const { pid } = child
      if (pid === undefined) return
      const timer = setTimeout(() => killProcessGroup(pid, 'SIGKILL', true), KILL_GRACE_MS)
      timer.unref()
      child.once('exit', () => clearTimeout(timer))
    },
  }
}

/**
 * On Windows, `emulator.exe` runs the phone in a process of its own, which would outlive it and
 * Gui. On a PTY, like the terminals and dev servers, it goes with Gui, quit or crashed.
 */
function startOnPty(
  { adb, emulator }: AndroidBinaries,
  serial: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
): Started {
  // Wide, so that what it says isn't broken over lines.
  const pty = spawnPty(emulator, args, { cols: 1000, rows: 30, env })
  return {
    onOutput: (listener) => pty.onData((text) => listener(stripVTControlCharacters(text))),
    onOver: (listener) => pty.onExit(listener),
    stop: () => {
      // Asked to, it takes its copy of the phone along, near a gigabyte in the temp folder;
      // killed, it leaves it there. Its console closing with Gui is asking too.
      execFile(adb, ['-s', serial, 'emu', 'kill'], { env, timeout: KILL_GRACE_MS }, () => undefined)
      const timer = setTimeout(() => void endProcessGroups([pty], 'SIGKILL', 0), KILL_GRACE_MS)
      timer.unref()
      pty.onExit(() => clearTimeout(timer))
    },
  }
}

/**
 * Boots `avdId` headless (`-no-window`) on `port`, so that it ends when Gui does, crashed or not,
 * instead of leaving QEMU orphaned. Defaults to `-gpu host` and `-cores 2` to use host GPU
 * acceleration and avoid saturating CPU cores with software SwiftShader rendering. The phone is
 * the user's own: `-read-only` keeps nothing of what's done to it, and lets Gui's other windows
 * run it too. Android Studio's emulator can't meanwhile, nor Gui while that one runs.
 */
export function keepEmulator(
  binaries: AndroidBinaries,
  avdId: string,
  port: number,
  options: EmulatorOptions = {},
): EmulatorKeeper {
  const { env, gpu = 'host', cores = 2 } = options
  const serial = `emulator-${port}`
  const args = [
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
  const started = IS_WINDOWS
    ? startOnPty(binaries, serial, args, env)
    : startGuarded(binaries, serial, args, env)

  let output = ''
  let exited = false
  let released = false
  // Its errors are on stdout, along with everything else it says. What it says as it starts is
  // what can stop it.
  started.onOutput((text) => {
    if (output.length < MAX_OUTPUT) output += text
  })
  const over = new Promise<void>((resolve) => {
    started.onOver(() => {
      if (exited) return
      exited = true
      if (!released) console.error('[gui] android emulator exited', serial, emulatorProblem(output))
      resolve()
    })
  })

  return {
    port,
    serial,
    over,
    alive: () => !exited,
    problem: () => emulatorProblem(output),
    release: () => {
      if (released) return
      released = true
      if (!exited) started.stop()
    },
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
