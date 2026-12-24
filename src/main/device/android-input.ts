import { readFile } from 'node:fs/promises'
import { createConnection, type Socket } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { DevicePoint } from '../../shared/coords'
import type { DeviceInput } from '../../shared/device'

type Touch = Extract<DeviceInput, { kind: 'touch' }>

/** Linux input event types and codes (`<linux/input-event-codes.h>`). */
const EV_SYN = 0
const EV_ABS = 3
const SYN_REPORT = 0
const ABS_MT_SLOT = 47
const ABS_MT_TOUCH_MAJOR = 48
const ABS_MT_POSITION_X = 53
const ABS_MT_POSITION_Y = 54
const ABS_MT_TRACKING_ID = 57
const ABS_MT_PRESSURE = 58

const DEFAULT_TOUCH_MAX = 32767
const MAX_CONSOLE_REPLY_BYTES = 64 * 1024
const CONSOLE_CONNECT_MS = 5000
const CONSOLE_COMMAND_MS = 5000

/** Raw touchscreen axis bounds (`0..x`, `0..y`) reported by `getevent -pl`. */
export interface TouchBounds {
  x: number
  y: number
}

/** Parses touchscreen max X and Y from `adb shell getevent -pl`, defaulting to 32767. */
export function parseTouchBounds(output: string): TouchBounds {
  for (const block of output.split(/add device \d+:/)) {
    if (!block.includes('ABS_MT_POSITION_X') && !block.includes('ABS_X')) continue
    const xMatch = /ABS_(?:MT_POSITION_)?X\s*:[^\n]*\bmax\s+(\d+)/.exec(block)
    const yMatch = /ABS_(?:MT_POSITION_)?Y\s*:[^\n]*\bmax\s+(\d+)/.exec(block)
    const x = xMatch ? Number.parseInt(xMatch[1], 10) : 0
    const y = yMatch ? Number.parseInt(yMatch[1], 10) : 0
    if (x > 0 && y > 0) return { x, y }
  }
  return { x: DEFAULT_TOUCH_MAX, y: DEFAULT_TOUCH_MAX }
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))

/** Converts a device-pixel touch point to raw kernel touchscreen coordinates. */
export function mapTouchPoint(
  at: DevicePoint,
  screen: { width: number; height: number },
  bounds: TouchBounds = { x: DEFAULT_TOUCH_MAX, y: DEFAULT_TOUCH_MAX },
): { x: number; y: number } {
  const x = Math.round((clamp(at.x, 0, screen.width) / Math.max(1, screen.width)) * bounds.x)
  const y = Math.round((clamp(at.y, 0, screen.height) / Math.max(1, screen.height)) * bounds.y)
  return { x, y }
}

/**
 * Tracks active fingers as Linux multi-touch slots (Protocol B) and formats emulator console
 * `event send` commands.
 */
export class AndroidFingers {
  private readonly slots = new Map<number, { slot: number; trackingId: number }>()
  private nextTrackingId = 1

  constructor(
    private readonly screen: { width: number; height: number },
    private readonly bounds: TouchBounds = { x: DEFAULT_TOUCH_MAX, y: DEFAULT_TOUCH_MAX },
  ) {}

  touch({ phase, pointer, at }: Touch): string | null {
    if (phase === 'down') {
      if (this.slots.has(pointer)) return null
      const used = new Set([...this.slots.values()].map((entry) => entry.slot))
      let slot = -1
      for (let i = 0; i < 10; i++) {
        if (!used.has(i)) {
          slot = i
          break
        }
      }
      if (slot < 0) return null
      const trackingId = this.nextTrackingId++
      this.slots.set(pointer, { slot, trackingId })
      const { x, y } = mapTouchPoint(at, this.screen, this.bounds)
      return `event send ${EV_ABS}:${ABS_MT_SLOT}:${slot} ${EV_ABS}:${ABS_MT_TRACKING_ID}:${trackingId} ${EV_ABS}:${ABS_MT_POSITION_X}:${x} ${EV_ABS}:${ABS_MT_POSITION_Y}:${y} ${EV_ABS}:${ABS_MT_TOUCH_MAJOR}:5 ${EV_ABS}:${ABS_MT_PRESSURE}:50 ${EV_SYN}:${SYN_REPORT}:0`
    }

    const active = this.slots.get(pointer)
    if (!active) return null
    if (phase === 'move') {
      const { x, y } = mapTouchPoint(at, this.screen, this.bounds)
      return `event send ${EV_ABS}:${ABS_MT_SLOT}:${active.slot} ${EV_ABS}:${ABS_MT_POSITION_X}:${x} ${EV_ABS}:${ABS_MT_POSITION_Y}:${y} ${EV_SYN}:${SYN_REPORT}:0`
    }

    this.slots.delete(pointer)
    return `event send ${EV_ABS}:${ABS_MT_SLOT}:${active.slot} ${EV_ABS}:${ABS_MT_TRACKING_ID}:-1 ${EV_SYN}:${SYN_REPORT}:0`
  }

  /** Releases any still-pressed fingers (e.g. when the viewer disconnects). */
  releaseAll(): string[] {
    const commands: string[] = []
    for (const { slot } of this.slots.values()) {
      commands.push(
        `event send ${EV_ABS}:${ABS_MT_SLOT}:${slot} ${EV_ABS}:${ABS_MT_TRACKING_ID}:-1 ${EV_SYN}:${SYN_REPORT}:0`,
      )
    }
    this.slots.clear()
    return commands
  }
}

const TYPEABLE = /^[ -~\b\t\n]+$/

/** What in `text` can't be typed, each grapheme once; `input` leaves it out. */
export const androidUntypeable = (text: string) => [
  ...new Set(
    [...new Intl.Segmenter().segment(text)]
      .map(({ segment }) => segment)
      .filter((shown) => !TYPEABLE.test(shown)),
  ),
]

const INPUT_KEYS = new Map([
  ['\b', 'KEYCODE_DEL'],
  ['\t', 'KEYCODE_TAB'],
  ['\n', 'KEYCODE_ENTER'],
])

/**
 * What to give Android's own `input` to type `text`. The console's keys reach no app, not even
 * on a phone made with "Enable keyboard input".
 */
export function inputArgsForText(text: string): string[][] {
  const typeable = [...text].filter((char) => TYPEABLE.test(char)).join('')
  // Apart after each %, as `input` reads %s as a space.
  const parts = typeable.match(/[\b\t\n]+|[^\b\t\n%]*%|[^\b\t\n%]+/g) ?? []
  return parts.map((part) => {
    const keys = [...part].flatMap((char) => INPUT_KEYS.get(char) ?? [])
    return keys.length > 0 ? ['keyevent', ...keys] : ['text', part]
  })
}

/** Persistent connection to the Android emulator's authenticated local console. */
export interface ConsoleConnection {
  send(command: string): Promise<boolean>
  settled(): Promise<boolean>
  alive(): boolean
  close(): void
}

async function readConsoleToken(env: NodeJS.ProcessEnv): Promise<string | null> {
  const candidates = [
    env.ANDROID_EMULATOR_HOME
      ? join(env.ANDROID_EMULATOR_HOME, '.emulator_console_auth_token')
      : null,
    join(homedir(), '.emulator_console_auth_token'),
  ].filter((value): value is string => Boolean(value))

  for (const path of candidates) {
    try {
      const token = (await readFile(path, 'utf8')).trim()
      if (token) return token
    } catch {
      // Try next location.
    }
  }
  return null
}

/**
 * Connects directly from the main process to the emulator's console port (`127.0.0.1:<port>`),
 * authenticates with the user's `~/.emulator_console_auth_token`, and pipelines low-latency
 * `event send` commands (~0.03 ms/event).
 */
export async function connectEmulatorConsole(
  port: number,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<ConsoleConnection | null> {
  const token = await readConsoleToken(env)
  if (signal?.aborted) return null

  return new Promise((resolve) => {
    const socket: Socket = createConnection({ host: '127.0.0.1', port })
    let settledConnect = false
    let closed = false
    let buffer = ''
    let queue: Promise<boolean> = Promise.resolve(true)
    let pending: { resolve: (reply: string | null) => void; timer: NodeJS.Timeout } | null = null

    const finishConnect = (value: ConsoleConnection | null) => {
      if (settledConnect) return
      settledConnect = true
      clearTimeout(connectTimer)
      signal?.removeEventListener('abort', onAbort)
      if (!value) close()
      resolve(value)
    }

    const resolvePending = (reply: string | null) => {
      if (!pending) return
      const current = pending
      pending = null
      clearTimeout(current.timer)
      current.resolve(reply)
    }

    const close = () => {
      if (closed) return
      closed = true
      resolvePending(null)
      socket.destroy()
    }

    const onAbort = () => finishConnect(null)
    signal?.addEventListener('abort', onAbort, { once: true })

    const connectTimer = setTimeout(() => finishConnect(null), CONSOLE_CONNECT_MS)

    const takeReply = (): string | null => {
      const okIndex = buffer.indexOf('OK\r\n')
      const koMatch = /(?:^|\r\n)KO:[^\r\n]*\r\n/.exec(buffer)
      const koEnd = koMatch ? koMatch.index + koMatch[0].length : -1
      const okEnd = okIndex >= 0 ? okIndex + 4 : -1
      let end = -1
      if (okEnd >= 0 && koEnd >= 0) end = Math.min(okEnd, koEnd)
      else end = Math.max(okEnd, koEnd)
      if (end < 0) return null
      const reply = buffer.slice(0, end)
      buffer = buffer.slice(end)
      return reply
    }

    const waitForReply = (ms = CONSOLE_COMMAND_MS): Promise<string | null> => {
      if (closed) return Promise.resolve(null)
      const immediate = takeReply()
      if (immediate !== null) return Promise.resolve(immediate)
      return new Promise((done) => {
        const timer = setTimeout(() => {
          if (pending?.resolve === done) pending = null
          done(null)
        }, ms)
        pending = { resolve: done, timer }
      })
    }

    const exchange = async (command: string): Promise<boolean> => {
      if (closed || socket.destroyed) return false
      try {
        socket.write(`${command}\n`)
      } catch {
        close()
        return false
      }
      const reply = await waitForReply()
      return Boolean(reply?.trimEnd().endsWith('OK'))
    }

    socket.setNoDelay(true)
    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8')
      if (buffer.length > MAX_CONSOLE_REPLY_BYTES) {
        close()
        return
      }
      if (pending) {
        const reply = takeReply()
        if (reply !== null) resolvePending(reply)
      }
    })
    socket.on('error', () => {
      close()
      finishConnect(null)
    })
    socket.on('close', () => {
      close()
      finishConnect(null)
    })
    socket.once('connect', () => {
      void (async () => {
        const banner = await waitForReply(CONSOLE_CONNECT_MS)
        if (!banner || closed) return finishConnect(null)
        if (banner.includes('Authentication required')) {
          if (!token) return finishConnect(null)
          const authed = await exchange(`auth ${token}`)
          if (!authed) return finishConnect(null)
        }
        const connection: ConsoleConnection = {
          send: (command) => {
            const next = queue.then(() => exchange(command))
            queue = next.catch(() => false)
            return next
          },
          settled: () => queue,
          alive: () => !closed && !socket.destroyed,
          close,
        }
        finishConnect(connection)
      })()
    })
  })
}
