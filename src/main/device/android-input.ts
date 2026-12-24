import { readFile } from 'node:fs/promises'
import { createConnection, type Socket } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { DevicePoint } from '../../shared/coords'
import type { DeviceInput } from '../../shared/device'

type Touch = Extract<DeviceInput, { kind: 'touch' }>

/** Linux input event types and codes (`<linux/input-event-codes.h>`). */
const EV_SYN = 0
const EV_KEY = 1
const EV_ABS = 3
const SYN_REPORT = 0
const ABS_MT_SLOT = 47
const ABS_MT_TOUCH_MAJOR = 48
const ABS_MT_POSITION_X = 53
const ABS_MT_POSITION_Y = 54
const ABS_MT_TRACKING_ID = 57
const ABS_MT_PRESSURE = 58
const KEY_LEFTSHIFT = 42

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

/** Linux `EV_KEY` codes on a standard US keyboard layout, matching `iphone-input.ts`'s set. */
const LINUX_KEYS = new Map<string, { code: number; shift: boolean }>([
  ['1', { code: 2, shift: false }],
  ['!', { code: 2, shift: true }],
  ['2', { code: 3, shift: false }],
  ['@', { code: 3, shift: true }],
  ['3', { code: 4, shift: false }],
  ['#', { code: 4, shift: true }],
  ['4', { code: 5, shift: false }],
  ['$', { code: 5, shift: true }],
  ['5', { code: 6, shift: false }],
  ['%', { code: 6, shift: true }],
  ['6', { code: 7, shift: false }],
  ['^', { code: 7, shift: true }],
  ['7', { code: 8, shift: false }],
  ['&', { code: 8, shift: true }],
  ['8', { code: 9, shift: false }],
  ['*', { code: 9, shift: true }],
  ['9', { code: 10, shift: false }],
  ['(', { code: 10, shift: true }],
  ['0', { code: 11, shift: false }],
  [')', { code: 11, shift: true }],
  ['-', { code: 12, shift: false }],
  ['_', { code: 12, shift: true }],
  ['=', { code: 13, shift: false }],
  ['+', { code: 13, shift: true }],
  ['\b', { code: 14, shift: false }],
  ['\t', { code: 15, shift: false }],
  ['q', { code: 16, shift: false }],
  ['Q', { code: 16, shift: true }],
  ['w', { code: 17, shift: false }],
  ['W', { code: 17, shift: true }],
  ['e', { code: 18, shift: false }],
  ['E', { code: 18, shift: true }],
  ['r', { code: 19, shift: false }],
  ['R', { code: 19, shift: true }],
  ['t', { code: 20, shift: false }],
  ['T', { code: 20, shift: true }],
  ['y', { code: 21, shift: false }],
  ['Y', { code: 21, shift: true }],
  ['u', { code: 22, shift: false }],
  ['U', { code: 22, shift: true }],
  ['i', { code: 23, shift: false }],
  ['I', { code: 23, shift: true }],
  ['o', { code: 24, shift: false }],
  ['O', { code: 24, shift: true }],
  ['p', { code: 25, shift: false }],
  ['P', { code: 25, shift: true }],
  ['[', { code: 26, shift: false }],
  ['{', { code: 26, shift: true }],
  [']', { code: 27, shift: false }],
  ['}', { code: 27, shift: true }],
  ['\n', { code: 28, shift: false }],
  ['a', { code: 30, shift: false }],
  ['A', { code: 30, shift: true }],
  ['s', { code: 31, shift: false }],
  ['S', { code: 31, shift: true }],
  ['d', { code: 32, shift: false }],
  ['D', { code: 32, shift: true }],
  ['f', { code: 33, shift: false }],
  ['F', { code: 33, shift: true }],
  ['g', { code: 34, shift: false }],
  ['G', { code: 34, shift: true }],
  ['h', { code: 35, shift: false }],
  ['H', { code: 35, shift: true }],
  ['j', { code: 36, shift: false }],
  ['J', { code: 36, shift: true }],
  ['k', { code: 37, shift: false }],
  ['K', { code: 37, shift: true }],
  ['l', { code: 38, shift: false }],
  ['L', { code: 38, shift: true }],
  [';', { code: 39, shift: false }],
  [':', { code: 39, shift: true }],
  ["'", { code: 40, shift: false }],
  ['"', { code: 40, shift: true }],
  ['`', { code: 41, shift: false }],
  ['~', { code: 41, shift: true }],
  ['\\', { code: 43, shift: false }],
  ['|', { code: 43, shift: true }],
  ['z', { code: 44, shift: false }],
  ['Z', { code: 44, shift: true }],
  ['x', { code: 45, shift: false }],
  ['X', { code: 45, shift: true }],
  ['c', { code: 46, shift: false }],
  ['C', { code: 46, shift: true }],
  ['v', { code: 47, shift: false }],
  ['V', { code: 47, shift: true }],
  ['b', { code: 48, shift: false }],
  ['B', { code: 48, shift: true }],
  ['n', { code: 49, shift: false }],
  ['N', { code: 49, shift: true }],
  ['m', { code: 50, shift: false }],
  ['M', { code: 50, shift: true }],
  [',', { code: 51, shift: false }],
  ['<', { code: 51, shift: true }],
  ['.', { code: 52, shift: false }],
  ['>', { code: 52, shift: true }],
  ['/', { code: 53, shift: false }],
  ['?', { code: 53, shift: true }],
  [' ', { code: 57, shift: false }],
])

/** The Linux key event for `char`; undefined when the US keyboard has no direct key for it. */
export const linuxKeyFor = (char: string) => LINUX_KEYS.get(char)

/** What in `text` has no key, each grapheme once; `input` leaves it out. */
export const androidUntypeable = (text: string) => [
  ...new Set(
    [...new Intl.Segmenter().segment(text)]
      .map(({ segment }) => segment)
      .filter((shown) => [...shown].some((char) => !linuxKeyFor(char))),
  ),
]

/** Builds emulator console `event send` commands to type `text`, skipping untypeable chars. */
export function keyCommandsForText(text: string): string[] {
  const commands: string[] = []
  for (const char of text) {
    const key = linuxKeyFor(char)
    if (!key) continue
    if (key.shift) {
      commands.push(`event send ${EV_KEY}:${KEY_LEFTSHIFT}:1 ${EV_SYN}:${SYN_REPORT}:0`)
      commands.push(`event send ${EV_KEY}:${key.code}:1 ${EV_SYN}:${SYN_REPORT}:0`)
      commands.push(`event send ${EV_KEY}:${key.code}:0 ${EV_SYN}:${SYN_REPORT}:0`)
      commands.push(`event send ${EV_KEY}:${KEY_LEFTSHIFT}:0 ${EV_SYN}:${SYN_REPORT}:0`)
    } else {
      commands.push(`event send ${EV_KEY}:${key.code}:1 ${EV_SYN}:${SYN_REPORT}:0`)
      commands.push(`event send ${EV_KEY}:${key.code}:0 ${EV_SYN}:${SYN_REPORT}:0`)
    }
  }
  return commands
}

/**
 * Whether the phone has the keyboard the console's keys go to. A virtual phone can be made
 * without one ("Enable keyboard input", off for those made with `avdmanager`).
 */
export const parseHasKeyboard = (output: string) =>
  output
    .split(/add device \d+:/)
    .some((device) => device.includes('"qwerty2"') && /\bKEY_Q\b/.test(device))

const INPUT_KEYS = new Map([
  ['\b', 'KEYCODE_DEL'],
  ['\t', 'KEYCODE_TAB'],
  ['\n', 'KEYCODE_ENTER'],
])

/** What to give Android's own `input` to type `text` on a phone without a keyboard. */
export function inputArgsForText(text: string): ['keyevent' | 'text', string][] {
  const typeable = [...text].filter(linuxKeyFor).join('')
  // Apart after each %, as `input` reads %s as a space.
  const parts = typeable.match(/[\b\t\n]|[^\b\t\n%]*%|[^\b\t\n%]+/g) ?? []
  return parts.map((part) => {
    const key = INPUT_KEYS.get(part)
    return key ? ['keyevent', key] : ['text', part]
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
