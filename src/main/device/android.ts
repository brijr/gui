import type { DeviceFrame, DeviceInput, DeviceReason } from '../../shared/device'
import { portOpen, relayToSix } from '../ports'
import { type ChildProcess, spawnProcess } from '../process'
import { getShellEnv } from '../shell-env'
import { H264StreamParser } from './android-h264'
import {
  AndroidFingers,
  androidUntypeable,
  type ConsoleConnection,
  connectEmulatorConsole,
  inputArgsForText,
  parseTouchBounds,
  type TouchBounds,
} from './android-input'
import {
  claimEmulatorPort,
  type EmulatorKeeper,
  type EmulatorOptions,
  execOutBinary,
  friendlyAndroidName,
  keepEmulator,
  parseAdbDevices,
  parseWmDensity,
  parseWmSize,
} from './android-process'
import {
  type AndroidBinaries,
  type AndroidSetupResult,
  type AvdInfo,
  resolveAndroidSetup,
} from './android-setup'
import { type DeviceDriver, DeviceError, type DeviceEvents, type PhoneApp } from './driver'
import { type Run, run } from './simulators'

/** What the Android driver runs; tests inject fakes for every external tool. */
export interface AndroidDriverTools {
  run: Run
  resolveSetup(signal: AbortSignal): Promise<AndroidSetupResult>
  claimPort(attached: ReadonlySet<string>): Promise<{ port: number; release: () => void }>
  keep(
    binaries: AndroidBinaries,
    avdId: string,
    port: number,
    options?: EmulatorOptions,
  ): EmulatorKeeper
  connectConsole(port: number, signal?: AbortSignal): Promise<ConsoleConnection | null>
  startStream(
    adb: string,
    serial: string,
    size: { width: number; height: number },
    timeLimit: string,
  ): StreamHandle
  screenshot(adb: string, serial: string, signal?: AbortSignal): Promise<Uint8Array>
  portOpen(host: string, port: number): Promise<boolean>
  relayToSix(port: number, signal: AbortSignal): Promise<number>
  bootPollMs: number
  bootTimeoutMs: number
  screenTimeoutMs: number
  refreshDebounceMs: number
  streamRetryMs: number
  healthPollMs: number
  healthWindowMs: number
}

/** Running H.264 stream subprocess (`adb exec-out screenrecord`). */
export interface StreamHandle {
  onData(listener: (chunk: Uint8Array) => void): void
  onExit(listener: () => void): void
  kill(): void
}

/** A phone without a saved state starts cold each time, as nothing is kept: minutes on a slow PC. */
const BOOT_TIMEOUT_MS = 300_000
const BOOT_POLL_MS = 500
const SCREEN_TIMEOUT_MS = 45_000
/**
 * Awake, unlocked, and so it stays: a saved state can be of a phone asleep, whose screen shows
 * nothing. And as the emulator's screen says it takes a stylus too, a tap on a text field can
 * bring up "Try out your stylus" over the app, which then gets what's typed. None of it is kept.
 */
const GET_READY = [
  'input keyevent KEYCODE_WAKEUP',
  'wm dismiss-keyguard',
  'svc power stayon true',
  'settings put secure stylus_handwriting_enabled 0',
].join('; ')
const OPEN_TIMEOUT_MS = 60_000
const OPEN_RETRY_MS = 1000
const INSTALL_TIMEOUT_MS = 120_000
const CLOSE_TIMEOUT_MS = 5000
const CLOSE_POLL_MS = 100
const KEY_TIMEOUT_MS = 15_000
const REFRESH_DEBOUNCE_MS = 350
const HEALTH_POLL_MS = 3000
/** Soft-reboots of `system_server` only happen shortly after boot; stop polling afterwards. */
const HEALTH_WINDOW_MS = 90_000
const STALL_CHECK_MS = 1500
/** adb can lose a busy phone for a while: a stream that ends with nothing is tried for 20 s. */
const STREAM_RETRY_MS = 500
const MAX_EMPTY_STREAM_EXITS = 40
const STREAM_BITRATE = '2000000'
const STREAM_TIME_LIMIT = '180'
/** Android 14+ (API 34+) accepts `--time-limit 0` for continuous uninterrupted capture. */
const UNLIMITED_SCREENRECORD_API = 34
const STREAM_MAX_LONG_EDGE = 1280
const DEFAULT_SCREEN = { width: 1080, height: 2400 }
const DEFAULT_DENSITY = 420
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const
const INCOMPATIBLE_APK =
  /INSTALL_FAILED_(?:OLDER|NEWER)_SDK|INSTALL_FAILED_NO_MATCHING_ABIS|requires newer sdk/i
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '0.0.0.0'])

const ENDED = 'The Android emulator stopped.'
const IN_USE =
  'Your virtual phone is already open in another emulator. Close it there and try again.'
const STOPPED = 'The Android emulator’s screen stopped coming. Try again.'
const SLOW_SCREEN = 'The Android emulator took too long to show its screen. Try again.'
const SLOW_BOOT = 'The Android emulator took too long to boot. Try again.'

/** For an emulator that ended while it started. Android Studio's own can't share the phone. */
function whyItEnded(problem: string | null): string {
  if (!problem) return ENDED
  return /another emulator instance/i.test(problem) ? IN_USE : `${ENDED} It said: ${problem}`
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/**
 * Chooses an even-dimensioned stream size capped around 1280 px on the long edge (matching
 * iPhone's half-resolution preview stream) so `media.swcodec` encodes 4x fewer pixels.
 */
export function streamSizeFor(screen: { width: number; height: number }): {
  width: number
  height: number
} {
  const longEdge = Math.max(screen.width, screen.height)
  if (longEdge <= STREAM_MAX_LONG_EDGE) {
    return {
      width: Math.max(2, screen.width & ~1),
      height: Math.max(2, screen.height & ~1),
    }
  }
  const ratio = STREAM_MAX_LONG_EDGE / longEdge
  // Round to even numbers (H.264 YUV420 requires even width and height).
  const even = (n: number) => Math.max(2, Math.round(n / 2) * 2)
  return {
    width: even(screen.width * ratio),
    height: even(screen.height * ratio),
  }
}

function spawnScreenrecord(
  adb: string,
  serial: string,
  size: { width: number; height: number },
  timeLimit: string,
  env: NodeJS.ProcessEnv,
): StreamHandle {
  const child: ChildProcess = spawnProcess(
    adb,
    [
      '-s',
      serial,
      'exec-out',
      'screenrecord',
      '--output-format=h264',
      '--size',
      `${size.width}x${size.height}`,
      '--bit-rate',
      STREAM_BITRATE,
      '--time-limit',
      timeLimit,
      '-',
    ],
    { env, stdio: ['ignore', 'pipe', 'pipe'] },
  )
  // Drain stderr so screenrecord never blocks on pipe buffers.
  child.stderr?.on('data', () => undefined)
  let exited = false
  const exitListeners = new Set<() => void>()
  const notifyExit = () => {
    if (exited) return
    exited = true
    for (const listener of exitListeners) listener()
  }
  child.once('error', notifyExit)
  child.once('exit', notifyExit)
  return {
    onData: (listener) => {
      child.stdout?.on('data', (chunk: Buffer) => listener(chunk))
    },
    onExit: (listener) => {
      if (exited) queueMicrotask(listener)
      else exitListeners.add(listener)
    },
    kill: () => {
      if (exited) return
      try {
        child.kill('SIGKILL')
      } catch {
        // already exited
      }
    },
  }
}

/**
 * The Android tools, with the login shell's environment, which is where people say where the
 * SDK and its virtual phones are. It's read as the setup is looked for, before anything runs.
 */
function realTools(): AndroidDriverTools {
  let env = process.env
  const runTool: Run = (file, args, options) => run(file, args, { ...options, env })
  return {
    run: runTool,
    resolveSetup: async (signal) => {
      env = await getShellEnv()
      return resolveAndroidSetup(runTool, signal, { env })
    },
    claimPort: (attached) => claimEmulatorPort(attached),
    keep: (binaries, avdId, port, options) =>
      keepEmulator(binaries, avdId, port, { ...options, env }),
    connectConsole: (port, signal) => connectEmulatorConsole(port, env, signal),
    startStream: (adb, serial, size, timeLimit) =>
      spawnScreenrecord(adb, serial, size, timeLimit, env),
    screenshot: (adb, serial, signal) =>
      execOutBinary(adb, serial, ['screencap', '-p'], { env, signal }),
    portOpen,
    relayToSix,
    bootPollMs: BOOT_POLL_MS,
    bootTimeoutMs: BOOT_TIMEOUT_MS,
    screenTimeoutMs: SCREEN_TIMEOUT_MS,
    refreshDebounceMs: REFRESH_DEBOUNCE_MS,
    streamRetryMs: STREAM_RETRY_MS,
    healthPollMs: HEALTH_POLL_MS,
    healthWindowMs: HEALTH_WINDOW_MS,
  }
}

/** Single-quotes an argument for `adb shell`, which concatenates args into Android's `sh -c`. */
export function adbShellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

/** Extracts the loopback port (if any) and normalizes host for `adb reverse` forwarding. */
export function prepareAndroidUrl(url: string): { targetUrl: string; reversePort: number | null } {
  const parsed = new URL(url)
  if (!LOOPBACK_HOSTS.has(parsed.hostname)) {
    return { targetUrl: url, reversePort: null }
  }
  const port = Number(parsed.port) || (parsed.protocol === 'https:' ? 443 : 80)
  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    parsed.hostname = 'localhost'
  }
  return { targetUrl: parsed.toString(), reversePort: port }
}

/** Extracts the `--initialUrl` value passed by `expoGoArgs`, if any. */
export function initialUrlFromArgs(args: readonly string[]): string | null {
  const index = args.indexOf('--initialUrl')
  if (index < 0 || index + 1 >= args.length) return null
  return args[index + 1] ?? null
}

/** Parses `versionName=...` from `adb shell dumpsys package <id>`. */
export function installedVersionOf(dumpsys: string): string | null {
  const match = /^\s*versionName=([^\s]+)\s*$/m.exec(dumpsys)
  return match?.[1] ?? null
}

function isPng(data: Uint8Array): boolean {
  return data.length >= PNG_MAGIC.length && PNG_MAGIC.every((byte, index) => data[index] === byte)
}

/**
 * Headless Android Emulator driver (`-no-window`): streams H.264 via `adb exec-out screenrecord`,
 * forwards low-latency multi-touch over the authenticated local emulator console, and tunnels loopback dev servers into the emulator via `adb reverse`.
 */
export class Android implements DeviceDriver {
  private on: DeviceEvents | null = null
  private binaries: AndroidBinaries | null = null
  private avd: AvdInfo | null = null
  private keeper: EmulatorKeeper | null = null
  private console: ConsoleConnection | null = null
  private fingers: AndroidFingers | null = null
  private stream: StreamHandle | null = null
  private parser: H264StreamParser | null = null
  private screen: { width: number; height: number } = DEFAULT_SCREEN
  private streamSize: { width: number; height: number } = streamSizeFor(DEFAULT_SCREEN)
  private apiLevel = 0
  private scale = DEFAULT_DENSITY / 160
  private deviceName: string | null = null
  private consolePort: number | null = null
  private releasePort: (() => void) | null = null
  private reconnectingConsole: Promise<ConsoleConnection | null> | null = null
  private readonly reversedPorts = new Map<number, number>()
  private readonly relays = new Map<number, number>()
  private lastKeyFrameAt = 0
  private lastFrameAt = 0
  private lastRefreshAt = 0
  private refreshRestart = false
  private pendingRefreshTimer: NodeJS.Timeout | null = null
  private stallCheckTimer: NodeJS.Timeout | null = null
  private healthTimer: NodeJS.Timeout | null = null
  private healthDeadline = 0
  private systemServerPid: string | null = null
  private lastOpenedUrl: string | null = null
  private lastLaunched: { app: PhoneApp; args: readonly string[] } | null = null
  private emptyStreamExits = 0
  private streamLost = false
  private running = false
  private failed = false
  private disposed: Promise<void> | null = null
  private inputs: Promise<boolean> = Promise.resolve(true)
  private inputsWaiting = 0
  /** Typed while an earlier input was still being carried out; more joins it until its turn. */
  private typed: { text: string } | null = null
  private consoleRecovery: Promise<boolean> = Promise.resolve(true)
  private readonly ended = new AbortController()
  private broke!: (error: DeviceError) => void
  private readonly broken = new Promise<never>((_resolve, reject) => {
    this.broke = reject
  })
  private firstFrame!: () => void
  private readonly drawn = new Promise<void>((resolve) => {
    this.firstFrame = resolve
  })

  constructor(private readonly tools: AndroidDriverTools = realTools()) {
    this.broken.catch(() => undefined)
  }

  async check() {
    const result = await this.tools.resolveSetup(this.ended.signal)
    if (!result.ok) return result.problem
    this.binaries = result.setup.binaries
    this.avd = result.setup.avd
    return { status: 'off' } as const
  }

  async start(on: DeviceEvents) {
    this.on = on
    const { signal } = this.ended
    if (!this.binaries || !this.avd) {
      const resolved = await this.unlessBroken(this.tools.resolveSetup(signal))
      if (!resolved.ok) {
        throw new DeviceError(resolved.problem.reason, resolved.problem.message)
      }
      this.binaries = resolved.setup.binaries
      this.avd = resolved.setup.avd
    }
    const { binaries, avd } = this
    on.state({ status: 'starting', name: avd.name })

    const devicesOutput = await this.tools
      .run(binaries.adb, ['devices'], { signal, timeout: 10_000 })
      .catch(() => '')
    const attached = parseAdbDevices(devicesOutput)
    const claim = this.tools.claimPort(attached).then((claimed) => {
      // Closed while it was looked for, nobody else gives the port back.
      if (signal.aborted) claimed.release()
      return claimed
    })
    const { port, release } = await this.unlessBroken(claim)
    this.releasePort = release
    if (signal.aborted) {
      this.releaseClaimedPort()
      return
    }

    const bootWithGpu = async (gpu: 'host' | 'swiftshader_indirect') => {
      const attempt = new AbortController()
      const attemptSignal = AbortSignal.any([signal, attempt.signal])
      const candidate = this.tools.keep(binaries, avd.id, port, { gpu, cores: 2 })
      this.keeper = candidate
      const exitedEarly = candidate.over.then(() => {
        throw new DeviceError('boot_failed', whyItEnded(candidate.problem()))
      })
      exitedEarly.catch(() => undefined)
      try {
        await Promise.race([
          this.unlessBroken(
            this.waitForBoot(binaries.adb, candidate.serial, attemptSignal),
            this.tools.bootTimeoutMs,
            'boot_failed',
          ),
          exitedEarly,
        ])
      } finally {
        attempt.abort()
      }
      return candidate
    }

    let keeper: EmulatorKeeper
    try {
      try {
        keeper = await bootWithGpu('host')
      } catch (error) {
        // Headless machines without host OpenGL/Vulkan exit immediately with `-gpu host`; retry
        // once with software rendering while keeping the claimed port reserved.
        if (signal.aborted || this.disposed || this.keeper?.alive()) throw error
        keeper = await bootWithGpu('swiftshader_indirect')
      }
    } catch (error) {
      this.keeper?.release()
      void (this.keeper?.over ?? Promise.resolve()).then(() => this.releaseClaimedPort())
      throw error
    }

    void keeper.over.then(() => {
      this.releaseClaimedPort()
      this.fail('boot_failed', ENDED)
    })

    const { screen, scale, apiLevel, deviceName, touchBounds, systemServerPid } =
      await this.unlessBroken(this.readMetadata(binaries.adb, keeper.serial, avd.name))
    this.screen = screen
    this.streamSize = streamSizeFor(screen)
    this.apiLevel = apiLevel
    this.scale = scale
    this.deviceName = deviceName
    this.consolePort = port
    this.systemServerPid = systemServerPid
    this.fingers = new AndroidFingers(screen, touchBounds)
    this.console = await this.unlessBroken(this.tools.connectConsole(port, signal))

    this.parser = new H264StreamParser(
      this.streamSize,
      (frame) => this.handleFrame(frame),
      () => this.refresh(),
    )
    this.launchStream()
    await this.unlessBroken(this.drawn, this.tools.screenTimeoutMs, 'stream_failed')
    if (this.tools.healthPollMs > 0 && this.tools.healthWindowMs > 0) {
      this.healthDeadline = Date.now() + this.tools.healthWindowMs
      this.healthTimer = setInterval(() => void this.checkSystemServer(), this.tools.healthPollMs)
      this.healthTimer.unref()
    }
  }

  named() {
    return this.deviceName
  }

  async open(url: string) {
    this.lastOpenedUrl = url
    this.lastLaunched = null
    const { targetUrl, reversePort } = prepareAndroidUrl(url)
    const beforeFrameAt = this.lastFrameAt
    await this.untilTaken(async (adb, serial, signal) => {
      if (reversePort !== null) await this.ensureReverse(adb, serial, url, reversePort, signal)
      const out = await this.tools.run(
        adb,
        [
          '-s',
          serial,
          'shell',
          'am',
          'start',
          '-W',
          '-a',
          'android.intent.action.VIEW',
          '-d',
          adbShellQuote(targetUrl),
          // Chrome opens it in the tab it last did for Gui, not one more.
          '--es',
          'com.android.browser.application_id',
          'dev.gui.app',
        ],
        { signal, timeout: OPEN_TIMEOUT_MS },
      )
      if (/^Error:/m.test(out)) throw new Error(out.trim())
    })
    this.scheduleStallCheck(beforeFrameAt)
  }

  async launch(app: PhoneApp, args: readonly string[]) {
    this.lastLaunched = { app, args }
    this.lastOpenedUrl = null
    const { id, version, path, refused } = app
    const expUrl = initialUrlFromArgs(args)
    const prepared = expUrl ? prepareAndroidUrl(expUrl) : null
    const quotedId = adbShellQuote(id)
    const beforeFrameAt = this.lastFrameAt
    await this.untilTaken(async (adb, serial, signal) => {
      const installed = await this.tools
        .run(adb, ['-s', serial, 'shell', 'dumpsys', 'package', quotedId], {
          signal,
          timeout: 15_000,
        })
        .then(installedVersionOf)
        .catch(() => null)
      if (installed !== version) {
        await this.tools
          .run(adb, ['-s', serial, 'install', '-r', '-d', path], {
            signal,
            timeout: INSTALL_TIMEOUT_MS,
          })
          .catch((error: unknown) => {
            if (error instanceof Error && INCOMPATIBLE_APK.test(error.message)) {
              console.error('[gui] Android emulator didn’t install the app', error)
              throw new DeviceError('open_failed', refused)
            }
            throw error
          })
      }
      if (expUrl && prepared?.reversePort) {
        await this.ensureReverse(adb, serial, expUrl, prepared.reversePort, signal)
      }
      await this.tools
        .run(adb, ['-s', serial, 'shell', 'am', 'force-stop', quotedId], {
          signal,
          timeout: 15_000,
        })
        .catch(() => undefined)
      await this.untilClosed(adb, serial, id, signal)
      if (prepared) {
        const out = await this.tools.run(
          adb,
          [
            '-s',
            serial,
            'shell',
            'am',
            'start',
            '-W',
            '-a',
            'android.intent.action.VIEW',
            '-d',
            adbShellQuote(prepared.targetUrl),
            '-p',
            quotedId,
          ],
          { signal, timeout: OPEN_TIMEOUT_MS },
        )
        if (/^Error:/m.test(out)) throw new Error(out.trim())
      } else {
        await this.tools.run(
          adb,
          [
            '-s',
            serial,
            'shell',
            'monkey',
            '-p',
            quotedId,
            '-c',
            'android.intent.category.LAUNCHER',
            '1',
          ],
          { signal, timeout: OPEN_TIMEOUT_MS },
        )
      }
    })
    this.scheduleStallCheck(beforeFrameAt)
  }

  input(event: DeviceInput) {
    if (!this.running || this.disposed) return
    if (event.kind === 'key' && event.key === 'home') {
      this.typed = null
      this.queueInput(() => this.androidInput([['keyevent', 'KEYCODE_HOME']]))
      return
    }
    if (event.kind === 'touch') {
      const command = this.fingers?.touch(event)
      if (!command) return
      if (this.inputsWaiting === 0) {
        this.sendConsole([command])
        return
      }
      // After the typing before it, which else ends up in the field that's tapped next.
      this.typed = null
      this.queueInput(async () => {
        this.sendConsole([command])
        return true
      })
      return
    }
    if (event.kind === 'text') this.type(event.text)
  }

  async settled() {
    const { inputs } = this
    this.inputs = inputs.then(() => true)
    const inputsOk = await inputs
    const { consoleRecovery } = this
    this.consoleRecovery = Promise.resolve(true)
    const [consoleOk, recoveryOk] = await Promise.all([
      this.console ? this.console.settled() : Promise.resolve(true),
      consoleRecovery,
    ])
    if (!inputsOk || !consoleOk || !recoveryOk) {
      throw new DeviceError('other', 'The Android emulator may not have taken all of that.')
    }
  }

  untypeable(text: string) {
    return androidUntypeable(text)
  }

  async screenshot(): Promise<Uint8Array> {
    const adb = this.binaries?.adb
    const serial = this.keeper?.serial
    if (!adb || !serial || this.disposed) {
      throw new DeviceError('other', 'The Android emulator isn’t running.')
    }
    try {
      const png = await this.tools.screenshot(adb, serial, this.ended.signal)
      if (!isPng(png)) throw new Error('Not a PNG screenshot')
      return png
    } catch (error) {
      console.error('[gui] Android screenshot failed', error)
      throw new DeviceError('other', 'The Android emulator’s screen couldn’t be read.')
    }
  }

  /**
   * Only a new stream starts with a key frame. Right after one, the next may already be coming:
   * the picture that couldn't be drawn was cut short, and its whole self follows it.
   */
  refresh() {
    if (this.disposed || this.failed || !this.running || this.refreshRestart) return
    const since = Date.now() - Math.max(this.lastRefreshAt, this.lastKeyFrameAt)
    const waitMs = this.tools.refreshDebounceMs - since
    if (waitMs > 0) {
      this.pendingRefreshTimer ??= setTimeout(() => {
        this.pendingRefreshTimer = null
        this.refresh()
      }, waitMs)
      return
    }
    this.forceRestartStream()
  }

  identity() {
    return this.avd && this.keeper ? { name: this.avd.name, udid: this.keeper.serial } : null
  }

  dispose(): Promise<void> {
    if (this.disposed) return this.disposed
    const { keeper, stream, parser, console: conn } = this
    // Stop everything synchronously before awaiting so app quit leaves no orphan emulator.
    this.ended.abort()
    this.clearPendingRefresh()
    this.clearStallCheck()
    this.stopHealthPolling()
    stream?.kill()
    parser?.dispose()
    if (conn?.alive() && this.fingers) {
      for (const cmd of this.fingers.releaseAll()) void conn.send(cmd)
    }
    conn?.close()
    this.reversedPorts.clear()
    keeper?.release()
    this.broke(new DeviceError('other', 'The Android emulator was closed.'))
    this.disposed = (keeper?.over ?? Promise.resolve()).then(() => {
      this.releaseClaimedPort()
    })
    return this.disposed
  }

  private async waitForBoot(adb: string, serial: string, signal: AbortSignal) {
    await this.tools.run(adb, ['-s', serial, 'wait-for-device'], {
      signal,
      timeout: this.tools.bootTimeoutMs,
    })
    while (!signal.aborted) {
      const [booted, bootanim] = await Promise.all([
        this.tools
          .run(adb, ['-s', serial, 'shell', 'getprop', 'sys.boot_completed'], {
            signal,
            timeout: 10_000,
          })
          .catch(() => ''),
        this.tools
          .run(adb, ['-s', serial, 'shell', 'getprop', 'init.svc.bootanim'], {
            signal,
            timeout: 10_000,
          })
          .catch(() => ''),
      ])
      if (booted.trim() === '1' && bootanim.trim() !== 'running') {
        await this.tools
          .run(adb, ['-s', serial, 'shell', GET_READY], { signal, timeout: 15_000 })
          .catch((error) => console.error('[gui] Android wasn’t made ready', error))
        return
      }
      await sleep(this.tools.bootPollMs)
    }
  }

  private async readMetadata(
    adb: string,
    serial: string,
    fallbackName: string,
  ): Promise<{
    screen: { width: number; height: number }
    scale: number
    apiLevel: number
    deviceName: string
    touchBounds: TouchBounds
    systemServerPid: string | null
  }> {
    const { signal } = this.ended
    const prop = (key: string) =>
      this.tools
        .run(adb, ['-s', serial, 'shell', 'getprop', key], { signal, timeout: 10_000 })
        .catch(() => '')
    const [sizeOut, densityOut, model, release, sdk, eventsOut, sysPidOut] = await Promise.all([
      this.tools
        .run(adb, ['-s', serial, 'shell', 'wm', 'size'], { signal, timeout: 10_000 })
        .catch(() => ''),
      this.tools
        .run(adb, ['-s', serial, 'shell', 'wm', 'density'], { signal, timeout: 10_000 })
        .catch(() => ''),
      prop('ro.product.model'),
      prop('ro.build.version.release'),
      prop('ro.build.version.sdk'),
      this.tools
        .run(adb, ['-s', serial, 'shell', 'getevent', '-pl'], { signal, timeout: 10_000 })
        .catch(() => ''),
      this.tools
        .run(adb, ['-s', serial, 'shell', 'pidof', 'system_server'], { signal, timeout: 5000 })
        .catch(() => ''),
    ])
    const screen = parseWmSize(sizeOut) ?? DEFAULT_SCREEN
    const density = parseWmDensity(densityOut) ?? DEFAULT_DENSITY
    const apiLevel = Number.parseInt(sdk.trim(), 10) || 0
    const systemServerPid = sysPidOut.trim().split(/\s+/)[0] || null
    return {
      screen,
      scale: density / 160,
      apiLevel,
      deviceName: friendlyAndroidName(model, release, sdk, fallbackName),
      touchBounds: parseTouchBounds(eventsOut),
      systemServerPid,
    }
  }

  private launchStream() {
    if (this.disposed || this.failed || !this.binaries || !this.keeper) return
    const timeLimit = this.apiLevel >= UNLIMITED_SCREENRECORD_API ? '0' : STREAM_TIME_LIMIT
    const handle = this.tools.startStream(
      this.binaries.adb,
      this.keeper.serial,
      this.streamSize,
      timeLimit,
    )
    this.stream = handle
    let receivedFrames = false

    handle.onData((chunk) => {
      if (this.stream !== handle || this.disposed || this.failed) return
      if (this.streamLost) {
        this.streamLost = false
        this.restoreReversed()
      }
      receivedFrames = true
      this.emptyStreamExits = 0
      this.parser?.push(chunk)
    })

    handle.onExit(() => {
      if (this.stream !== handle) return
      this.stream = null
      const intentional = this.refreshRestart
      this.refreshRestart = false
      this.parser?.reset()
      if (this.disposed || this.failed || !this.keeper?.alive()) return
      if (!intentional) this.streamLost = true
      if (!intentional && !receivedFrames) {
        this.emptyStreamExits++
        if (this.emptyStreamExits >= MAX_EMPTY_STREAM_EXITS) {
          this.fail('stream_failed', STOPPED)
          return
        }
        setTimeout(() => this.launchStream(), this.tools.streamRetryMs)
        return
      }
      this.launchStream()
    })
  }

  private handleFrame(frame: DeviceFrame) {
    if (this.failed || this.disposed) return
    this.lastFrameAt = Date.now()
    if (frame.kind === 'h264' && frame.key) {
      this.lastKeyFrameAt = this.lastFrameAt
      this.clearPendingRefresh()
    }
    if (!this.running && this.avd) {
      this.running = true
      this.on?.state({
        status: 'running',
        name: this.avd.name,
        screen: this.screen,
        scale: this.scale,
      })
      this.firstFrame()
    }
    this.on?.frame(frame)
  }

  /**
   * Detects when Android's `system_server` soft-reboots right after initial boot (which can
   * deadlock an early `screenrecord` instance and drop the initial `am start` intent). When its
   * PID changes, restarts `screenrecord` and re-opens the app cleanly.
   */
  private async checkSystemServer() {
    if (this.disposed || this.failed || !this.running || !this.binaries || !this.keeper) return
    if (Date.now() >= this.healthDeadline) {
      this.stopHealthPolling()
      return
    }
    const { adb } = this.binaries
    const { serial } = this.keeper
    const pid = await this.tools
      .run(adb, ['-s', serial, 'shell', 'pidof', 'system_server'], {
        signal: this.ended.signal,
        timeout: 4000,
      })
      .then((out) => out.trim().split(/\s+/)[0] || null)
      .catch(() => null)
    if (!pid || this.disposed || this.failed) return
    if (this.systemServerPid === null) {
      this.systemServerPid = pid
      return
    }
    if (pid === this.systemServerPid) return
    this.systemServerPid = pid
    // Re-attach screen capture and re-open the active app on the fresh system_server.
    this.forceRestartStream()
    if (this.lastOpenedUrl) {
      void this.open(this.lastOpenedUrl).catch(() => undefined)
    } else if (this.lastLaunched) {
      void this.launch(this.lastLaunched.app, this.lastLaunched.args).catch(() => undefined)
    }
  }

  /** Restarts `screenrecord` if opening/launching an app produced zero new video frames. */
  private scheduleStallCheck(beforeFrameAt: number) {
    this.clearStallCheck()
    if (this.disposed || this.failed || !this.running) return
    this.stallCheckTimer = setTimeout(() => {
      this.stallCheckTimer = null
      if (this.disposed || this.failed || !this.running) return
      if (this.lastFrameAt <= beforeFrameAt) this.forceRestartStream()
    }, STALL_CHECK_MS)
  }

  private forceRestartStream() {
    // Without a stream, the next one is on its way.
    if (this.disposed || this.failed || !this.running || !this.stream) return
    this.clearPendingRefresh()
    this.lastRefreshAt = Date.now()
    this.refreshRestart = true
    this.stream.kill()
  }

  private clearPendingRefresh() {
    if (this.pendingRefreshTimer) {
      clearTimeout(this.pendingRefreshTimer)
      this.pendingRefreshTimer = null
    }
  }

  private clearStallCheck() {
    if (this.stallCheckTimer) {
      clearTimeout(this.stallCheckTimer)
      this.stallCheckTimer = null
    }
  }

  /**
   * Has the phone's own `port` lead to this computer's. adb goes to 127.0.0.1, and on Windows
   * nowhere else; a server on `localhost` is often only at ::1, as Vite's is.
   */
  private async ensureReverse(
    adb: string,
    serial: string,
    url: string,
    port: number,
    signal: AbortSignal,
  ) {
    const { hostname } = new URL(url)
    const six =
      hostname === '[::1]' ||
      (hostname === 'localhost' &&
        (this.relays.has(port) || !(await this.tools.portOpen('127.0.0.1', port))) &&
        (await this.tools.portOpen('::1', port)))
    let to = port
    if (six) {
      to = this.relays.get(port) ?? (await this.tools.relayToSix(port, signal))
      this.relays.set(port, to)
    }
    await this.reverse(adb, serial, port, to, signal)
    this.reversedPorts.set(port, to)
  }

  private reverse(adb: string, serial: string, port: number, to: number, signal: AbortSignal) {
    const args = ['-s', serial, 'reverse', `tcp:${port}`, `tcp:${to}`]
    return this.tools.run(adb, args, { signal, timeout: 15_000 })
  }

  /** adb forgets where the phone's ports lead when it loses the phone, if only for a moment. */
  private restoreReversed() {
    const { binaries, keeper } = this
    if (!binaries || !keeper) return
    const { signal } = this.ended
    for (const [port, to] of this.reversedPorts) {
      this.reverse(binaries.adb, keeper.serial, port, to, signal).catch((error) => {
        if (!signal.aborted) console.error('[gui] Android lost its way to the server', error)
      })
    }
  }

  private async untilTaken(
    act: (adb: string, serial: string, signal: AbortSignal) => Promise<void>,
  ) {
    const { signal } = this.ended
    const until = Date.now() + OPEN_TIMEOUT_MS
    while (!signal.aborted && this.binaries && this.keeper) {
      try {
        return await act(this.binaries.adb, this.keeper.serial, signal)
      } catch (error) {
        if (signal.aborted) return
        if (error instanceof DeviceError) throw error
        if (Date.now() > until) {
          console.error('[gui] Android emulator couldn’t open the app', error)
          throw new DeviceError(
            'open_failed',
            'The Android emulator couldn’t open the app. Try again.',
          )
        }
        await sleep(OPEN_RETRY_MS)
      }
    }
  }

  /**
   * Until nothing of the app `id` is left on the phone. What it had open stays a moment after
   * it's stopped, and Expo Go, started meanwhile, goes back to that, which then closes.
   */
  private async untilClosed(adb: string, serial: string, id: string, signal: AbortSignal) {
    const until = Date.now() + CLOSE_TIMEOUT_MS
    while (!signal.aborted && Date.now() < until) {
      const open = await this.tools
        .run(adb, ['-s', serial, 'shell', 'am', 'stack', 'list'], { signal, timeout: 5000 })
        .catch(() => '')
      if (!open.includes(`${id}/`)) return
      await sleep(CLOSE_POLL_MS)
    }
  }

  private stopHealthPolling() {
    if (this.healthTimer) {
      clearInterval(this.healthTimer)
      this.healthTimer = null
    }
  }

  private releaseClaimedPort() {
    const release = this.releasePort
    this.releasePort = null
    release?.()
  }

  private type(text: string) {
    if (this.typed) {
      this.typed.text += text
      return
    }
    const typed = { text }
    this.typed = typed
    this.queueInput(() => {
      if (this.typed === typed) this.typed = null
      return this.androidInput(inputArgsForText(typed.text))
    })
  }

  /** Does `act`, which says if it worked, once the inputs before it are done. */
  private queueInput(act: () => Promise<boolean>) {
    this.inputsWaiting++
    this.inputs = this.inputs.then(async (before) => {
      const ok = await act()
      this.inputsWaiting--
      return before && ok
    })
  }

  /** Android's own `input`, for what the console can't do. */
  private async androidInput(commands: readonly string[][]) {
    const { binaries, keeper } = this
    if (!binaries || !keeper) return false
    const { signal } = this.ended
    try {
      for (const command of commands) {
        const args = ['-s', keeper.serial, 'shell', 'input', ...command.map(adbShellQuote)]
        await this.tools.run(binaries.adb, args, { signal, timeout: KEY_TIMEOUT_MS })
      }
      return true
    } catch (error) {
      if (!signal.aborted) console.error('[gui] Android didn’t take the input', error)
      return false
    }
  }

  private sendConsole(commands: readonly string[]) {
    if (commands.length === 0) return
    if (this.console?.alive()) {
      for (const command of commands) void this.console.send(command)
      return
    }
    if (this.consolePort === null || this.disposed) return
    const queued = this.reconnectConsole().then(async (conn) => {
      if (!conn || this.disposed) return false
      let ok = true
      for (const command of commands) {
        if (!(await conn.send(command))) ok = false
      }
      return ok
    })
    this.consoleRecovery = this.consoleRecovery.then(
      (prev) => queued.then((next) => prev && next),
      () => queued,
    )
  }

  private reconnectConsole(): Promise<ConsoleConnection | null> {
    if (this.console?.alive()) return Promise.resolve(this.console)
    if (this.reconnectingConsole) return this.reconnectingConsole
    const port = this.consolePort
    if (port === null || this.disposed) return Promise.resolve(null)
    this.reconnectingConsole = this.tools
      .connectConsole(port, this.ended.signal)
      .then((conn) => {
        if (this.disposed) {
          conn?.close()
          return null
        }
        this.console = conn
        return conn
      })
      .catch(() => null)
      .finally(() => {
        this.reconnectingConsole = null
      })
    return this.reconnectingConsole
  }

  private fail(reason: DeviceReason, message: string) {
    if (this.failed || this.disposed) return
    this.failed = true
    if (this.running) this.on?.state({ status: 'failed', reason, message })
    this.broke(new DeviceError(reason, message))
  }

  private unlessBroken<T>(
    work: Promise<T>,
    ms?: number,
    reason: 'boot_failed' | 'stream_failed' = 'boot_failed',
  ) {
    if (!ms) return Promise.race([work, this.broken])
    let timer: NodeJS.Timeout | undefined
    const late = new Promise<never>((_resolve, reject) => {
      const message = reason === 'boot_failed' ? SLOW_BOOT : SLOW_SCREEN
      timer = setTimeout(() => reject(new DeviceError(reason, message)), ms)
    })
    return Promise.race([work, this.broken, late]).finally(() => clearTimeout(timer))
  }
}
