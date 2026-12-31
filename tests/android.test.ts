import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer as createHttpServer } from 'node:http'
import { type AddressInfo, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { transformWithEsbuild } from 'vite'
import {
  Android,
  type AndroidDriverTools,
  adbShellQuote,
  initialUrlFromArgs,
  installedVersionOf,
  prepareAndroidUrl,
  type StreamHandle,
  streamSizeFor,
} from '../src/main/device/android'
import { codecFromSps, findStartCode, H264StreamParser } from '../src/main/device/android-h264'
import {
  AndroidFingers,
  androidUntypeable,
  type ConsoleConnection,
  connectEmulatorConsole,
  inputArgsForText,
  mapTouchPoint,
  parseTouchBounds,
} from '../src/main/device/android-input'
import {
  claimEmulatorPort,
  type EmulatorKeeper,
  friendlyAndroidName,
  keepEmulator,
  parseAdbDevices,
  parseWmDensity,
  parseWmSize,
} from '../src/main/device/android-process'
import {
  type AndroidSetupEnv,
  findAndroidTool,
  parseAvdList,
  pickAvd,
  readAvdDisplayName,
  resolveAndroidSetup,
} from '../src/main/device/android-setup'
import { DeviceError } from '../src/main/device/driver'
import { expoGoArgs } from '../src/main/device/expo'
import type { FramePort } from '../src/main/device/frames'
import { showDevice } from '../src/main/device/session'
import { RunError, run } from '../src/main/device/simulators'
import { findExecutable } from '../src/main/executables'
import { relayToSix } from '../src/main/ports'
import { ProjectResources } from '../src/main/project-resources'
import { devicePoint } from '../src/shared/coords'
import type { DeviceFrame, DeviceState } from '../src/shared/device'

const SPS = new Uint8Array([0, 0, 0, 1, 0x67, 0x42, 0xc0, 0x32, 0x8d, 0x68])
const PPS = new Uint8Array([0, 0, 0, 1, 0x68, 0xce, 0x01, 0xa8, 0x35])
const IDR = new Uint8Array([0, 0, 0, 1, 0x65, 0x88, 0x84, 0x21])
const DELTA = new Uint8Array([0, 0, 0, 1, 0x41, 0x9a, 0x22, 0x11])
const node = await findExecutable('node', process.env.PATH)

/** Streams that stop within a picture */
const SPLIT_KEY = concat(SPS, PPS, IDR.subarray(0, 6))
const SPLIT_DELTA = concat(SPS, PPS, IDR, DELTA.subarray(0, 6))
const VALID_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01])

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

const spies: ReturnType<typeof spyOn>[] = []
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore()
})

describe('android SDK and AVD discovery', () => {
  /** Where Gui finds each tool on a computer with only these files. */
  const tools = async (files: string[], options: AndroidSetupEnv) => {
    const exists = (path: string) => files.includes(path)
    return {
      adb: await findAndroidTool('adb', { ...options, exists }),
      emulator: await findAndroidTool('emulator', { ...options, exists }),
    }
  }

  test('prefers ANDROID_HOME over PATH on Linux, macOS, and Windows', async () => {
    const linuxAdb = join('/custom/sdk', 'platform-tools', 'adb')
    const linuxEmu = join('/custom/sdk', 'emulator', 'emulator')
    expect(
      await tools([linuxAdb, linuxEmu, join('/usr/bin', 'adb')], {
        env: { ANDROID_HOME: '/custom/sdk', PATH: '/usr/bin' },
        home: '/home/dev',
        platform: 'linux',
      }),
    ).toEqual({ adb: linuxAdb, emulator: linuxEmu })

    const macAdb = join('/Users/dev', 'Library', 'Android', 'sdk', 'platform-tools', 'adb')
    const macEmu = join('/Users/dev', 'Library', 'Android', 'sdk', 'emulator', 'emulator')
    expect(
      await tools([macAdb, macEmu], { env: {}, home: '/Users/dev', platform: 'darwin' }),
    ).toEqual({ adb: macAdb, emulator: macEmu })

    const winAdb = join('/win/local', 'Android', 'Sdk', 'platform-tools', 'adb.exe')
    const winEmu = join('/win/local', 'Android', 'Sdk', 'emulator', 'emulator.exe')
    expect(
      await tools([winAdb, winEmu], {
        env: { LOCALAPPDATA: '/win/local', PATH: '/win/bin' },
        home: '/win',
        platform: 'win32',
      }),
    ).toEqual({ adb: winAdb, emulator: winEmu })
  })

  test('finds them on the PATH where the SDK’s folder has none', async () => {
    const adb = join('/usr/bin', 'adb')
    const emulator = join('/opt/emulator', 'emulator')
    expect(
      await tools([adb, emulator], {
        env: { PATH: '/usr/bin:/opt/emulator' },
        home: '/home/dev',
        platform: 'linux',
      }),
    ).toEqual({ adb, emulator })
    expect(
      await tools([join('/win/bin', 'emulator.exe')], {
        env: { Path: '/win/sys; /win/bin' },
        home: '/win',
        platform: 'win32',
      }),
    ).toEqual({ adb: null, emulator: join('/win/bin', 'emulator.exe') })
  })

  test('parses AVD lists, ignores log lines, and prefers phone AVDs', () => {
    const raw = [
      'INFO    | Storing crashdata in: /tmp/emu',
      'Android_TV_1080p',
      'Wear_OS_Large_Round',
      'Pixel_9_Pro',
      'Medium_Phone',
      '',
    ].join('\n')
    const avds = parseAvdList(raw)
    expect(avds).toEqual(['Android_TV_1080p', 'Wear_OS_Large_Round', 'Pixel_9_Pro', 'Medium_Phone'])
    expect(pickAvd(avds)).toBe('Pixel_9_Pro')
    expect(pickAvd(['Android_TV_1080p'])).toBe('Android_TV_1080p')
    expect(pickAvd([])).toBeNull()
  })

  test('reads display name from AVD config.ini and falls back to id', () => {
    const configPath = join('/home/dev', '.android', 'avd', 'Medium_Phone.avd', 'config.ini')
    expect(
      readAvdDisplayName('Medium_Phone', {
        env: {},
        home: '/home/dev',
        readText: (p) =>
          p === configPath ? 'AvdId=Medium_Phone\navd.ini.displayname=Medium Phone API 35\n' : null,
      }),
    ).toBe('Medium Phone API 35')
    expect(
      readAvdDisplayName('Pixel_8_API_35', {
        env: {},
        home: '/home/dev',
        readText: () => null,
      }),
    ).toBe('Pixel 8 API 35')
  })

  test('reports clear needs_setup reasons when emulator, adb, or AVDs are missing', async () => {
    const { signal } = new AbortController()
    const sdkEmu = join('/sdk', 'emulator', 'emulator')
    const sdkAdb = join('/sdk', 'platform-tools', 'adb')

    const noEmu = await resolveAndroidSetup(async () => '', signal, {
      env: {},
      home: '/empty',
      platform: 'linux',
      exists: () => false,
    })
    expect(noEmu).toMatchObject({
      ok: false,
      problem: { status: 'needs_setup', reason: 'no_android_sdk' },
    })

    const noAdb = await resolveAndroidSetup(async () => '', signal, {
      env: { ANDROID_HOME: '/sdk' },
      home: '/empty',
      platform: 'linux',
      exists: (p) => p === sdkEmu,
    })
    expect(noAdb).toMatchObject({
      ok: false,
      problem: { status: 'needs_setup', reason: 'no_android_sdk' },
    })

    const noAvd = await resolveAndroidSetup(async () => '\n', signal, {
      env: { ANDROID_HOME: '/sdk' },
      home: '/empty',
      platform: 'linux',
      exists: (p) => p === sdkEmu || p === sdkAdb,
    })
    expect(noAvd).toMatchObject({
      ok: false,
      problem: { status: 'needs_setup', reason: 'no_avd' },
    })

    const ok = await resolveAndroidSetup(async () => 'Medium_Phone\n', signal, {
      env: { ANDROID_HOME: '/sdk' },
      home: '/home/dev',
      platform: 'linux',
      exists: (p) => p === sdkEmu || p === sdkAdb,
      readText: () => 'avd.ini.displayname=Medium Phone\n',
    })
    expect(ok).toEqual({
      ok: true,
      setup: {
        binaries: { adb: sdkAdb, emulator: sdkEmu },
        avd: { id: 'Medium_Phone', name: 'Medium Phone' },
      },
    })
  })
})

describe('Android Annex B H.264 stream parser', () => {
  const FLUSH_MS = 10
  // The parser's own timer is followed by an immediate, and on a busy machine both timers are late.
  const idle = (ms = FLUSH_MS * 3) =>
    new Promise<void>((resolve) => setTimeout(() => setImmediate(resolve), ms))

  /** A parser, what it sent, and how often it said a delta went out cut short. */
  function parse(flushMs = FLUSH_MS) {
    const frames: DeviceFrame[] = []
    const told = { cut: 0 }
    const parser = new H264StreamParser(
      { width: 1080, height: 2400 },
      (frame) => frames.push(frame),
      () => told.cut++,
      flushMs,
    )
    return { parser, frames, told, sent: () => frames.map((frame) => frame.data) }
  }

  test('extracts codec from SPS and emits SPS+PPS-prefixed key frames followed by deltas', async () => {
    expect(codecFromSps(SPS.subarray(4))).toBe('avc1.42c032')
    expect(findStartCode(new Uint8Array([0, 0, 1, 0x65]))).toEqual({ index: 0, length: 3 })
    expect(findStartCode(SPS)).toEqual({ index: 0, length: 4 })

    const { parser, frames } = parse()

    // Delta before any key frame is ignored.
    parser.push(DELTA)
    await idle()
    expect(frames).toHaveLength(0)

    // Feed SPS + PPS + IDR + DELTA split across arbitrary chunk boundaries.
    const stream = concat(SPS, PPS, IDR, DELTA)
    parser.push(stream.subarray(0, 11))
    parser.push(stream.subarray(11, 21))
    parser.push(stream.subarray(21))
    await idle()

    expect(frames).toHaveLength(2)
    expect(frames[0]).toMatchObject({
      kind: 'h264',
      key: true,
      config: { codec: 'avc1.42c032', width: 1080, height: 2400 },
    })
    if (frames[0]?.kind === 'h264') {
      expect(frames[0].data).toEqual(concat(SPS, PPS, IDR))
    }
    expect(frames[1]).toEqual({ kind: 'h264', key: false, data: DELTA })
    parser.dispose()
  })

  test('a still screen’s last picture is sent, once', async () => {
    const { parser, sent, told } = parse()
    parser.push(concat(SPS, PPS, IDR))
    expect(sent()).toEqual([])
    await idle()
    expect(sent()).toEqual([concat(SPS, PPS, IDR)])
    // It was whole: what comes after is all there is to send.
    parser.push(DELTA)
    await idle()
    expect(sent()).toEqual([concat(SPS, PPS, IDR), DELTA])
    // The same with the next start code in two pieces.
    parser.push(DELTA.subarray(0, 2))
    await idle()
    parser.push(DELTA.subarray(2))
    await idle()
    expect(sent()).toEqual([concat(SPS, PPS, IDR), DELTA, DELTA])
    expect(told.cut).toBe(0)
    parser.dispose()
  })

  test('a key frame that comes in pieces is sent again once it’s whole', async () => {
    const { parser, frames, sent, told } = parse()
    parser.push(concat(SPS, PPS, IDR.subarray(0, 6)))
    await idle()
    parser.push(IDR.subarray(6))
    await idle()
    expect(sent()).toEqual([concat(SPS, PPS, IDR.subarray(0, 6)), concat(SPS, PPS, IDR)])
    expect(frames[1]).toMatchObject({ key: true, config: { codec: 'avc1.42c032' } })
    parser.push(concat(DELTA, DELTA))
    await idle()
    expect(sent().slice(2)).toEqual([DELTA, DELTA])
    expect(told.cut).toBe(0)
    parser.dispose()
  })

  test('after a delta that went out in pieces, nothing comes before the next key frame', async () => {
    const { parser, sent, told } = parse()
    parser.push(concat(SPS, PPS, IDR, DELTA.subarray(0, 6)))
    await idle()
    expect(sent()).toEqual([concat(SPS, PPS, IDR), DELTA.subarray(0, 6)])
    parser.push(concat(DELTA.subarray(6), DELTA))
    await idle()
    expect(told.cut).toBe(1)
    expect(sent()).toHaveLength(2)
    parser.push(concat(IDR, DELTA))
    await idle()
    expect(sent().slice(2)).toEqual([concat(SPS, PPS, IDR), DELTA])
    parser.dispose()
  })

  test('a stream that pauses within a picture is waited for longer the next time', async () => {
    const { parser, sent } = parse(50)
    parser.push(concat(SPS, PPS, IDR.subarray(0, 6)))
    await idle(80)
    parser.push(concat(IDR.subarray(6), DELTA.subarray(0, 6)))
    await idle(60)
    parser.push(concat(DELTA.subarray(6), DELTA))
    expect(sent()).toEqual([concat(SPS, PPS, IDR.subarray(0, 6)), concat(SPS, PPS, IDR), DELTA])
    parser.dispose()
  })

  // In Node, which Gui is: Bun reads what has come in before its timers go off.
  test.skipIf(!node)('a picture whose rest came in while Gui was busy isn’t cut', async () => {
    const file = join(import.meta.dirname, '../src/main/device/android-h264.ts')
    const { code } = await transformWithEsbuild(await readFile(file, 'utf8'), file)
    const pieces = [concat(SPS, PPS, IDR.subarray(0, 6)), IDR.subarray(6)].map((p) => [...p])
    const script = `${code}
      import { spawn } from 'node:child_process'
      const sent = []
      const parser = new H264StreamParser({ width: 2, height: 2 }, (f) => sent.push(f.data.length))
      const adb = spawn(process.execPath, ['-e', \`
        const [first, rest] = ${JSON.stringify(pieces)}
        process.stdout.write(Buffer.from(first))
        setTimeout(() => process.stdout.write(Buffer.from(rest)), 10)
      \`])
      adb.stdout.on('data', (chunk) => parser.push(chunk))
      adb.stdout.once('data', () => {
        const until = Date.now() + 200
        while (Date.now() < until);
      })
      adb.once('close', () => setTimeout(() => console.log(JSON.stringify(sent)), 100))`
    const out = await run(node ?? 'node', ['--input-type=module', '-e', script])
    expect(JSON.parse(out)).toEqual([concat(SPS, PPS, IDR).length])
  })
})

describe('Android input translation and metadata parsing', () => {
  test('parses touch bounds, maps coordinates, and tracks multi-touch slots', () => {
    const getevent = [
      'add device 3: /dev/input/event2',
      '  name: "virtio_input_multi_touch_1"',
      '  ABS (0003): ABS_MT_POSITION_X : value 0, min 0, max 32767, fuzz 0',
      '              ABS_MT_POSITION_Y : value 0, min 0, max 32767, fuzz 0',
    ].join('\n')
    const bounds = parseTouchBounds(getevent)
    expect(bounds).toEqual({ x: 32767, y: 32767 })
    expect(parseTouchBounds('nothing')).toEqual({ x: 32767, y: 32767 })

    expect(mapTouchPoint(devicePoint(540, 1200), { width: 1080, height: 2400 }, bounds)).toEqual({
      x: 16384,
      y: 16384,
    })

    const fingers = new AndroidFingers({ width: 1080, height: 2400 }, bounds)
    expect(
      fingers.touch({ kind: 'touch', phase: 'down', pointer: 0, at: devicePoint(540, 1200) }),
    ).toBe('event send 3:47:0 3:57:1 3:53:16384 3:54:16384 3:48:5 3:58:50 0:0:0')
    expect(fingers.touch({ kind: 'touch', phase: 'down', pointer: 1, at: devicePoint(0, 0) })).toBe(
      'event send 3:47:1 3:57:2 3:53:0 3:54:0 3:48:5 3:58:50 0:0:0',
    )
    expect(
      fingers.touch({ kind: 'touch', phase: 'move', pointer: 0, at: devicePoint(540, 600) }),
    ).toBe('event send 3:47:0 3:53:16384 3:54:8192 0:0:0')
    expect(
      fingers.touch({ kind: 'touch', phase: 'up', pointer: 0, at: devicePoint(540, 600) }),
    ).toBe('event send 3:47:0 3:57:-1 0:0:0')
    expect(fingers.releaseAll()).toEqual(['event send 3:47:1 3:57:-1 0:0:0'])
  })

  test('signs in to the emulator’s console with the token of the environment it’s given', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gui-android-console-'))
    await writeFile(join(dir, '.emulator_console_auth_token'), 'a-token\n')
    const said: string[] = []
    const server = createServer((socket) => {
      socket.write('Android Console: Authentication required\r\nOK\r\n')
      socket.on('data', (data) => {
        said.push(data.toString().trim())
        socket.write('OK\r\n')
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const { port } = server.address() as AddressInfo
      const conn = await connectEmulatorConsole(port, { ANDROID_EMULATOR_HOME: dir })
      expect(said).toEqual(['auth a-token'])
      conn?.close()
    } finally {
      server.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('knows what to have Android type, and what it can’t', () => {
    expect(androidUntypeable('Hi! café 🚀🚀\n')).toEqual(['é', '🚀'])
    expect(inputArgsForText('Say "hi", é\n100%sure\b\b\t')).toEqual([
      ['text', 'Say "hi", '],
      ['keyevent', 'KEYCODE_ENTER'],
      ['text', '100%'],
      ['text', 'sure'],
      ['keyevent', 'KEYCODE_DEL', 'KEYCODE_DEL', 'KEYCODE_TAB'],
    ])
    expect(inputArgsForText('é')).toEqual([])
  })

  test('parses wm size, density, adb devices, device name, URLs, and ports', async () => {
    expect(parseWmSize('Physical size: 1080x2400\n')).toEqual({ width: 1080, height: 2400 })
    expect(parseWmSize('Physical size: 1080x2400\nOverride size: 720x1600\n')).toEqual({
      width: 720,
      height: 1600,
    })
    expect(parseWmDensity('Physical density: 420\n')).toBe(420)
    expect(parseWmDensity('Physical density: 420\nOverride density: 320\n')).toBe(320)
    expect(parseAdbDevices('List of devices attached\nemulator-5554\tdevice\n')).toEqual(
      new Set(['emulator-5554']),
    )
    expect(friendlyAndroidName('sdk_gphone64_x86_64', '15', '35', 'Medium Phone')).toBe(
      'sdk_gphone64_x86_64 - 15 - API 35',
    )
    expect(prepareAndroidUrl('http://127.0.0.1:5173/hello?a=1')).toEqual({
      targetUrl: 'http://localhost:5173/hello?a=1',
      reversePort: 5173,
    })
    expect(prepareAndroidUrl('exp://127.0.0.1:8081/--/tabs')).toEqual({
      targetUrl: 'exp://127.0.0.1:8081/--/tabs',
      reversePort: 8081,
    })
    expect(prepareAndroidUrl('https://example.com/page')).toEqual({
      targetUrl: 'https://example.com/page',
      reversePort: null,
    })
    expect(initialUrlFromArgs(expoGoArgs('http://localhost:8081/'))).toBe('exp://127.0.0.1:8081')
    expect(installedVersionOf('  versionCode=123\n  versionName=58.0.7\n')).toBe('58.0.7')
    expect(streamSizeFor({ width: 1080, height: 2400 })).toEqual({ width: 576, height: 1280 })
    expect(streamSizeFor({ width: 720, height: 1280 })).toEqual({ width: 720, height: 1280 })

    const first = await claimEmulatorPort(
      new Set(['emulator-5560']),
      async (_host, port) => port === 5562 || port === 5563,
    )
    expect(first.port).toBe(5564)
    first.release()
  })
})

describe('Android DeviceDriver lifecycle', () => {
  const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
  /** Waits for what has to happen, which on a busy machine takes longer than any fixed time. */
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 400 && !done(); i++) await wait(5)
  }

  function makeHarness(
    options: {
      installedVersion?: string | null
      installError?: string
      healthPollMs?: number
      healthWindowMs?: number
      systemServerPid?: () => string
      sdk?: string
      open?: (host: string, port: number) => boolean
      /** How often an app that was stopped is still seen */
      closing?: number
      refreshDebounceMs?: number
      /** What the nth stream begins with, empty for one that ends at once; else a picture and a delta */
      streams?: (n: number) => Uint8Array | undefined
    } = {},
  ) {
    const adbCalls: string[][] = []
    const consoleCommands: string[] = []
    const streamTimeLimits: string[] = []
    let installedVersion = options.installedVersion ?? null
    let closing = options.closing ?? 0
    let released = false
    let portReleased = false
    let consoleAlive = true
    let consoleConnects = 0
    let exitKeeper!: () => void
    const keeperOver = new Promise<void>((resolve) => {
      exitKeeper = resolve
    })
    let streamCount = 0
    const streams: Array<{
      push: (chunk: Uint8Array) => void
      exit: () => void
      killed: boolean
    }> = []

    const makeConsole = (): ConsoleConnection => ({
      send: async (command) => {
        if (!consoleAlive) return false
        consoleCommands.push(command)
        return true
      },
      settled: async () => true,
      alive: () => consoleAlive,
      close: () => {
        consoleAlive = false
      },
    })

    const tools: AndroidDriverTools = {
      run: async (_file, args) => {
        adbCalls.push(args)
        const joined = args.join(' ')
        if (args[0] === 'devices') return 'List of devices attached\n'
        if (joined.includes('wait-for-device')) return ''
        if (joined.includes('sys.boot_completed')) return '1\n'
        if (joined.includes('init.svc.bootanim')) return 'stopped\n'
        if (joined.includes('pidof system_server'))
          return `${options.systemServerPid?.() ?? '750'}\n`
        if (joined.includes('wm size')) return 'Physical size: 1080x2400\n'
        if (joined.includes('wm density')) return 'Physical density: 420\n'
        if (joined.includes('ro.product.model')) return 'sdk_gphone64_x86_64\n'
        if (joined.includes('ro.build.version.release')) return '15\n'
        if (joined.includes('ro.build.version.sdk')) return `${options.sdk ?? '35'}\n`
        if (joined.includes('getevent -pl')) {
          return `add device 3: /dev/input/event2\n  ABS_MT_POSITION_X : min 0, max 32767\n  ABS_MT_POSITION_Y : min 0, max 32767\n`
        }
        if (joined.includes('am stack list')) {
          return closing-- > 0 ? 'taskId=9: host.exp.exponent/.experience.ExperienceActivity\n' : ''
        }
        if (joined.includes('dumpsys package')) {
          return installedVersion ? `  versionName=${installedVersion}\n` : ''
        }
        if (args.includes('install')) {
          if (options.installError) throw new RunError(1, options.installError)
          installedVersion = '58.0.7'
          return 'Success\n'
        }
        return ''
      },
      resolveSetup: async () => ({
        ok: true,
        setup: {
          binaries: { adb: '/sdk/platform-tools/adb', emulator: '/sdk/emulator/emulator' },
          avd: { id: 'Medium_Phone', name: 'Medium Phone' },
        },
      }),
      claimPort: async () => ({
        port: 5560,
        release: () => {
          portReleased = true
        },
      }),
      keep: (_binaries, _avdId, port): EmulatorKeeper => ({
        port,
        serial: `emulator-${port}`,
        over: keeperOver,
        alive: () => !released,
        problem: () => null,
        release: () => {
          released = true
          exitKeeper()
        },
      }),
      connectConsole: async () => {
        consoleConnects++
        consoleAlive = true
        return makeConsole()
      },
      startStream: (_adb, _serial, _size, timeLimit): StreamHandle => {
        streamCount++
        streamTimeLimits.push(timeLimit)
        const dataListeners: Array<(chunk: Uint8Array) => void> = []
        const exitListeners: Array<() => void> = []
        const controller = {
          killed: false,
          push: (chunk: Uint8Array) => {
            for (const fn of dataListeners) fn(chunk)
          },
          exit: () => {
            for (const fn of exitListeners) fn()
          },
        }
        streams.push(controller)
        const first = options.streams?.(streamCount) ?? concat(SPS, PPS, IDR, DELTA)
        queueMicrotask(() => {
          if (first.length > 0) controller.push(first)
          else controller.exit()
        })
        return {
          onData: (fn) => dataListeners.push(fn),
          onExit: (fn) => exitListeners.push(fn),
          kill: () => {
            controller.killed = true
            controller.exit()
          },
        }
      },
      screenshot: async () => VALID_PNG,
      portOpen: async (host, port) => options.open?.(host, port) ?? false,
      relayToSix: async () => 40_001,
      bootPollMs: 5,
      bootTimeoutMs: 5000,
      screenTimeoutMs: 5000,
      refreshDebounceMs: options.refreshDebounceMs ?? 10,
      streamRetryMs: 5,
      healthPollMs: options.healthPollMs ?? 0,
      healthWindowMs: options.healthWindowMs ?? 5000,
    }

    return {
      tools,
      driver: new Android(tools),
      adbCalls,
      consoleCommands,
      streamTimeLimits,
      streams,
      dropConsole: () => {
        consoleAlive = false
      },
      get consoleConnects() {
        return consoleConnects
      },
      get streamCount() {
        return streamCount
      },
      get released() {
        return released
      },
      get portReleased() {
        return portReleased
      },
    }
  }

  test('boots, streams H.264, tunnels localhost via adb reverse, handles input, screenshots, and disposes cleanly', async () => {
    const h = makeHarness()
    expect(await h.driver.check()).toEqual({ status: 'off' })

    const states: DeviceState[] = []
    const frames: DeviceFrame[] = []
    await h.driver.start({
      state: (s) => states.push(s),
      frame: (f) => frames.push(f),
    })

    expect(states).toEqual([
      { status: 'starting', name: 'Medium Phone' },
      {
        status: 'running',
        name: 'Medium Phone',
        screen: { width: 1080, height: 2400 },
        scale: 420 / 160,
      },
    ])
    expect(frames[0]).toMatchObject({ kind: 'h264', key: true })
    expect(h.driver.named()).toBe('sdk_gphone64_x86_64 - 15 - API 35')
    expect(h.driver.identity()).toEqual({ name: 'Medium Phone', udid: 'emulator-5560' })

    // Open a loopback URL with query params: reverses port and shell-quotes URL safely.
    await h.driver.open('http://127.0.0.1:5173/dashboard?a=1&b=2')
    expect(h.adbCalls).toContainEqual(['-s', 'emulator-5560', 'reverse', 'tcp:5173', 'tcp:5173'])
    expect(h.adbCalls).toContainEqual([
      '-s',
      'emulator-5560',
      'shell',
      'am',
      'start',
      '-W',
      '-a',
      'android.intent.action.VIEW',
      '-d',
      "'http://localhost:5173/dashboard?a=1&b=2'",
      '--es',
      'com.android.browser.application_id',
      'dev.gui.app',
    ])
    expect(adbShellQuote("a'b&$(id)")).toBe("'a'\\''b&$(id)'")

    // A saved state can be of a phone asleep; and a tap on a field mustn't bring up "Try out
    // your stylus".
    const ready = h.adbCalls.find((call) => call[3]?.includes('KEYCODE_WAKEUP'))?.[3]
    expect(ready).toContain('settings put secure stylus_handwriting_enabled 0')

    // Touch, text, and Home input.
    h.driver.input({ kind: 'touch', phase: 'down', pointer: 0, at: devicePoint(540, 1200) })
    h.driver.input({ kind: 'touch', phase: 'up', pointer: 0, at: devicePoint(540, 1200) })
    h.driver.input({ kind: 'text', text: 'hi' })
    h.driver.input({ kind: 'key', key: 'home' })
    await h.driver.settled()
    expect(h.consoleCommands[0]).toContain('event send 3:47:0 3:57:1')
    expect(h.adbCalls.filter((call) => call[3] === 'input').map((call) => call.slice(4))).toEqual([
      ["'text'", "'hi'"],
      ["'keyevent'", "'KEYCODE_HOME'"],
    ])

    // Screenshot returns validated PNG bytes.
    expect(await h.driver.screenshot()).toEqual(VALID_PNG)

    // Asked for a key frame, it starts the stream again, once however often it's asked.
    h.driver.refresh()
    h.driver.refresh()
    await until(() => h.streamCount > 1)
    await wait(25)
    expect(h.streamCount).toBe(2)

    // API 35 uses continuous `--time-limit 0` screenrecord capture.
    expect(h.streamTimeLimits[0]).toBe('0')

    // Dispose shuts down the emulator and releases the claimed port.
    expect(h.portReleased).toBe(false)
    await h.driver.dispose()
    expect(h.released).toBe(true)
    expect(h.portReleased).toBe(true)
  })

  test('a key frame that couldn’t be drawn is asked for again unless its rest is on the way', async () => {
    const h = makeHarness({ refreshDebounceMs: 100, streams: () => SPLIT_KEY })
    const frames: DeviceFrame[] = []
    await h.driver.start({ state: () => {}, frame: (frame) => frames.push(frame) })
    expect(frames).toHaveLength(1)

    // The renderer couldn't decode the piece; its rest comes a moment later.
    h.driver.refresh()
    h.streams[0]?.push(concat(IDR.subarray(6), DELTA))
    expect(frames[1]?.data).toEqual(concat(SPS, PPS, IDR))
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(h.streamCount).toBe(1)

    // Nothing else came: a new stream.
    h.driver.refresh()
    expect(h.streamCount).toBe(2)
    await h.driver.dispose()
  })

  test('a delta that went out in pieces starts the stream again', async () => {
    const h = makeHarness({ streams: (n) => (n === 1 ? SPLIT_DELTA : undefined) })
    const frames: DeviceFrame[] = []
    await h.driver.start({ state: () => {}, frame: (frame) => frames.push(frame) })
    await until(() => frames.length > 1)
    // Not yet: that it was cut short only shows once the rest comes.
    await wait(40)
    expect(frames.map((frame) => frame.kind === 'h264' && frame.key)).toEqual([true, false])
    expect(h.streamCount).toBe(1)
    h.streams[0]?.push(DELTA.subarray(6))
    await until(() => frames.length > 2)
    await wait(20)
    expect(h.streamCount).toBe(2)
    expect(frames[2]).toMatchObject({ kind: 'h264', key: true })
    await h.driver.dispose()
  })

  test('a phone that adb loses for a while gets its screen back, and ends only if it stays lost', async () => {
    let lost = true
    const h = makeHarness({ streams: (n) => (n > 1 && lost ? new Uint8Array() : undefined) })
    const states: DeviceState[] = []
    const frames: DeviceFrame[] = []
    await h.driver.start({ state: (s) => states.push(s), frame: (frame) => frames.push(frame) })
    const { length } = frames
    h.streams[0]?.exit()
    for (let i = 0; i < 200 && h.streamCount < 12; i++) await new Promise((r) => setTimeout(r, 5))
    h.driver.refresh()
    lost = false
    for (let i = 0; i < 200 && frames.length === length; i++)
      await new Promise((r) => setTimeout(r, 5))
    expect(frames[length]).toMatchObject({ kind: 'h264', key: true })
    expect(states.at(-1)?.status).toBe('running')

    lost = true
    h.streams.at(-1)?.exit()
    for (let i = 0; i < 400 && states.at(-1)?.status === 'running'; i++)
      await new Promise((r) => setTimeout(r, 5))
    expect(states.at(-1)).toMatchObject({ status: 'failed', reason: 'stream_failed' })
    await h.driver.dispose()
  })

  test('uses 180s screenrecord time limit on API 33 and reconnects console after drop', async () => {
    const h = makeHarness({ sdk: '33' })
    await h.driver.start({ state: () => {}, frame: () => {} })
    expect(h.streamTimeLimits[0]).toBe('180')
    expect(h.consoleConnects).toBe(1)

    // Drop the console connection mid-session; next input reconnects and delivers.
    h.dropConsole()
    h.driver.input({ kind: 'touch', phase: 'down', pointer: 0, at: devicePoint(540, 1200) })
    await h.driver.settled()
    expect(h.consoleConnects).toBe(2)
    expect(h.consoleCommands).toHaveLength(1)
    await h.driver.dispose()
  })

  test.each([
    ['There’s no room.', 'The Android emulator stopped. It said: There’s no room.'],
    [
      'Another emulator instance is running. Please close it or run all emulators with -read-only flag.',
      'Your virtual phone is already open in another emulator. Close it there and try again.',
    ],
    [null, 'The Android emulator stopped.'],
  ])('says why the emulator stopped as it started, when it knows: %p', async (said, shown) => {
    const h = makeHarness()
    const tried: (string | undefined)[] = []
    const phone = new Android({
      ...h.tools,
      run: async (file, args, options) => {
        if (!args.includes('wait-for-device')) return h.tools.run(file, args, options)
        return new Promise((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => reject(new Error('Stopped')))
        })
      },
      keep: (_binaries, _avdId, port, options) => {
        tried.push(options?.gpu)
        return {
          port,
          serial: `emulator-${port}`,
          over: Promise.resolve(),
          alive: () => false,
          problem: () => said,
          release: () => {},
        }
      },
    })
    await expect(phone.start({ state: () => {}, frame: () => {} })).rejects.toThrow(
      new Error(shown),
    )
    expect(tried).toEqual(['host', 'swiftshader_indirect'])
    await phone.dispose()
  })

  test('closed while it looks for a port, gives the port back', async () => {
    const h = makeHarness()
    let given = 0
    const phone = new Android({
      ...h.tools,
      claimPort: async () => {
        await new Promise((resolve) => setTimeout(resolve, 10))
        return { port: 5560, release: () => void given++ }
      },
    })
    await phone.check()
    const started = phone.start({ state: () => {}, frame: () => {} }).catch(() => undefined)
    await new Promise((resolve) => setTimeout(resolve, 2))
    await phone.dispose()
    await started
    await until(() => given > 0)
    await wait(20)
    expect(given).toBe(1)
  })

  test('stops system_server health polling once the post-boot window expires', async () => {
    const h = makeHarness({ healthPollMs: 10, healthWindowMs: 35 })
    await h.driver.start({ state: () => {}, frame: () => {} })
    await new Promise((resolve) => setTimeout(resolve, 60))
    const countAfterWindow = h.adbCalls.filter((c) => c.join(' ').includes('system_server')).length
    await new Promise((resolve) => setTimeout(resolve, 50))
    const countLater = h.adbCalls.filter((c) => c.join(' ').includes('system_server')).length
    expect(countLater).toBe(countAfterWindow)
    await h.driver.dispose()
  })

  test('delivers a key frame to DeviceSession + FramePipe even when watch() attaches after start()', async () => {
    const h = makeHarness()
    const resources = new ProjectResources({ release: () => {}, retire: () => {} })
    const sent: DeviceFrame[] = []
    const port: FramePort = {
      postMessage: (frame) => sent.push(frame as DeviceFrame),
      on: () => {},
      start: () => {},
      close: () => {},
    }
    const session = showDevice(
      resources,
      'android',
      h.driver,
      () => {},
      () => {},
      async () => {},
    )
    for (let i = 0; i < 200 && session.state.status !== 'running'; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    expect(session.state.status).toBe('running')

    // Attaching watch() after start() calls driver.refresh() synchronously inside FramePipe's
    // constructor before DeviceSession assigns `this.pipe`; the key frame must still arrive.
    session.watch(port)
    for (let i = 0; i < 200 && sent.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    expect(sent.length).toBeGreaterThan(0)
    expect(sent[0]).toMatchObject({ kind: 'h264', key: true })
    await resources.dispose()
  })

  test('types in order with taps and Home, together what comes while Android is busy', async () => {
    const h = makeHarness()
    const { run, connectConsole } = h.tools
    const done: string[] = []
    h.tools.run = async (file, args, options) => {
      if (args[3] === 'input') {
        await new Promise((resolve) => setTimeout(resolve, 10))
        done.push(args.slice(4).join(' '))
      }
      return run(file, args, options)
    }
    h.tools.connectConsole = async (port, signal) => {
      const conn = await connectConsole(port, signal)
      return (
        conn && {
          ...conn,
          send: (command) => {
            done.push('touch')
            return conn.send(command)
          },
        }
      )
    }
    await h.driver.start({ state: () => {}, frame: () => {} })
    const type = (text: string) => {
      for (const char of text) h.driver.input({ kind: 'text', text: char })
    }
    const tap = (phase: 'down' | 'up') =>
      h.driver.input({ kind: 'touch', phase, pointer: 0, at: devicePoint(540, 1200) })
    type('a')
    await new Promise((resolve) => setTimeout(resolve, 2))
    type("t’s it's\n\b")
    tap('down')
    tap('up')
    type('xy')
    h.driver.input({ kind: 'key', key: 'home' })
    type('z')
    await h.driver.settled()
    expect(done).toEqual([
      "'text' 'a'",
      "'text' 'ts it'\\''s'",
      "'keyevent' 'KEYCODE_ENTER' 'KEYCODE_DEL'",
      'touch',
      'touch',
      "'text' 'xy'",
      "'keyevent' 'KEYCODE_HOME'",
      "'text' 'z'",
    ])
    tap('down')
    expect(done.at(-1)).toBe('touch')
    await h.driver.dispose()
  })

  test('leads the phone to where the server is, on 127.0.0.1 or only on ::1', async () => {
    let at = ['::1']
    const h = makeHarness({ open: (host, port) => port === 5173 && at.includes(host) })
    await h.driver.start({ state: () => {}, frame: () => {} })
    const led = async (url: string) => {
      h.adbCalls.length = 0
      await h.driver.open(url)
      return h.adbCalls.filter((call) => call[2] === 'reverse').map((call) => call[4])
    }
    expect(await led('http://localhost:5173/')).toEqual(['tcp:40001'])
    expect(await led('http://127.0.0.1:5173/')).toEqual(['tcp:5173'])
    expect(await led('http://[::1]:5173/')).toEqual(['tcp:40001'])
    at = ['127.0.0.1']
    expect(await led('http://localhost:5173/')).toEqual(['tcp:5173'])
    await h.driver.dispose()
  })

  test('the server is reached again after adb lost the phone for a moment', async () => {
    const h = makeHarness()
    await h.driver.start({ state: () => {}, frame: () => {} })
    await h.driver.open('http://localhost:5173/')
    h.adbCalls.length = 0
    h.driver.refresh()
    for (let i = 0; i < 200 && h.streamCount < 2; i++) await new Promise((r) => setTimeout(r, 5))
    await new Promise((r) => setTimeout(r, 20))
    expect(h.adbCalls.filter((call) => call[2] === 'reverse')).toEqual([])
    h.streams.at(-1)?.exit()
    await until(() => h.adbCalls.some((call) => call[2] === 'reverse'))
    await wait(20)
    expect(h.adbCalls.filter((call) => call[2] === 'reverse')).toEqual([
      ['-s', 'emulator-5560', 'reverse', 'tcp:5173', 'tcp:5173'],
    ])
    await h.driver.dispose()
  })

  test('a server on ::1 is reached by way of 127.0.0.1, until it’s over', async () => {
    const server = createHttpServer((_request, response) => response.end('hello from ::1'))
    await new Promise<void>((resolve) => server.listen(0, '::1', resolve))
    const over = new AbortController()
    try {
      const port = await relayToSix((server.address() as AddressInfo).port, over.signal)
      const get = () => fetch(`http://127.0.0.1:${port}/`).then((response) => response.text())
      expect(await Promise.all([get(), get()])).toEqual(['hello from ::1', 'hello from ::1'])
      over.abort()
      expect(await get().catch(() => 'nothing')).toBe('nothing')
    } finally {
      over.abort()
      server.closeAllConnections()
      server.close()
    }
  })

  test('opens Expo Go again only once the one before is gone', async () => {
    const h = makeHarness({ installedVersion: '58.0.7', closing: 2 })
    await h.driver.start({ state: () => {}, frame: () => {} })
    const apk = { id: 'host.exp.exponent', version: '58.0.7', path: '/go.apk', refused: '' }
    await h.driver.launch(apk, expoGoArgs('http://localhost:8081/'))
    expect(h.adbCalls.filter((call) => call[3] === 'am').map((call) => call[4])).toEqual([
      'force-stop',
      'stack',
      'stack',
      'stack',
      'start',
    ])
    await h.driver.dispose()
  })

  test('installs and launches Expo Go APK with adb reverse, skipping reinstall when version matches', async () => {
    const h = makeHarness({ installedVersion: null })
    await h.driver.start({ state: () => {}, frame: () => {} })

    const apk = {
      id: 'host.exp.exponent',
      version: '58.0.7',
      path: '/cache/58-58.0.7.apk',
      refused: 'Too new for emulator.',
    }
    await h.driver.launch(apk, expoGoArgs('http://localhost:8081/'))
    expect(h.adbCalls).toContainEqual([
      '-s',
      'emulator-5560',
      'install',
      '-r',
      '-d',
      '/cache/58-58.0.7.apk',
    ])
    expect(h.adbCalls).toContainEqual(['-s', 'emulator-5560', 'reverse', 'tcp:8081', 'tcp:8081'])
    expect(h.adbCalls).toContainEqual([
      '-s',
      'emulator-5560',
      'shell',
      'am',
      'start',
      '-W',
      '-a',
      'android.intent.action.VIEW',
      '-d',
      "'exp://127.0.0.1:8081'",
      '-p',
      "'host.exp.exponent'",
    ])

    // Launching again with the same installed version skips `adb install`.
    const installsBefore = h.adbCalls.filter((call) => call.includes('install')).length
    await h.driver.launch(apk, expoGoArgs('http://localhost:8081/profile'))
    expect(h.adbCalls.filter((call) => call.includes('install')).length).toBe(installsBefore)
    await h.driver.dispose()
  })

  test('translates incompatible APK install error to app.refused', async () => {
    spies.push(spyOn(console, 'error').mockImplementation(() => {}))
    const h = makeHarness({ installError: 'Failure [INSTALL_FAILED_OLDER_SDK]' })
    await h.driver.start({ state: () => {}, frame: () => {} })
    const apk = {
      id: 'host.exp.exponent',
      version: '58.0.7',
      path: '/cache/58-58.0.7.apk',
      refused: 'This Android emulator can’t run Expo Go for Expo SDK 58.',
    }
    await expect(h.driver.launch(apk, expoGoArgs('http://localhost:8081/'))).rejects.toEqual(
      new DeviceError('open_failed', apk.refused),
    )
    await h.driver.dispose()
  })

  test('restarts screenrecord and re-opens the URL when system_server soft-reboots after boot', async () => {
    let sysPid = '750'
    const h = makeHarness({ healthPollMs: 15, systemServerPid: () => sysPid })
    await h.driver.start({ state: () => {}, frame: () => {} })
    await h.driver.open('http://localhost:3000/')
    const opensBefore = h.adbCalls.filter(
      (call) => call.includes('am') && call.includes('start'),
    ).length
    expect(h.streamCount).toBe(1)

    // Simulate system_server restarting with a new PID.
    sysPid = '1847'
    for (let i = 0; i < 40 && h.streamCount < 2; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect(h.streamCount).toBe(2)
    for (let i = 0; i < 40; i++) {
      const opensAfter = h.adbCalls.filter(
        (call) => call.includes('am') && call.includes('start'),
      ).length
      if (opensAfter > opensBefore) break
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    const opensAfter = h.adbCalls.filter(
      (call) => call.includes('am') && call.includes('start'),
    ).length
    expect(opensAfter).toBeGreaterThan(opensBefore)
    await h.driver.dispose()
  })

  test('falls back to swiftshader_indirect when -gpu host exits before boot, aborting the first boot check and keeping the port claimed', async () => {
    const gpus: Array<string | undefined> = []
    let firstWaitAborted = false
    let waitCalls = 0
    let portReleased = false
    let releaseSecond!: () => void
    const secondOver = new Promise<void>((resolve) => {
      releaseSecond = resolve
    })
    let secondAlive = true
    const tools: AndroidDriverTools = {
      run: async (_file, args, options) => {
        const joined = args.join(' ')
        if (args[0] === 'devices') return 'List of devices attached\n'
        if (joined.includes('wait-for-device')) {
          waitCalls++
          if (waitCalls === 1) {
            return await new Promise<string>((_resolve, reject) => {
              options?.signal?.addEventListener('abort', () => {
                firstWaitAborted = true
                reject(new Error('aborted'))
              })
            })
          }
          return ''
        }
        if (joined.includes('sys.boot_completed')) return '1\n'
        if (joined.includes('init.svc.bootanim')) return 'stopped\n'
        if (joined.includes('wm size')) return 'Physical size: 1080x2400\n'
        if (joined.includes('wm density')) return 'Physical density: 420\n'
        return ''
      },
      resolveSetup: async () => ({
        ok: true,
        setup: {
          binaries: { adb: '/sdk/platform-tools/adb', emulator: '/sdk/emulator/emulator' },
          avd: { id: 'Medium_Phone', name: 'Medium Phone' },
        },
      }),
      claimPort: async () => ({
        port: 5560,
        release: () => {
          portReleased = true
        },
      }),
      keep: (_binaries, _avdId, port, opts): EmulatorKeeper => {
        gpus.push(opts?.gpu)
        if (gpus.length === 1) {
          return {
            port,
            serial: `emulator-${port}`,
            over: new Promise((resolve) => setTimeout(resolve, 10)),
            alive: () => false,
            problem: () => null,
            release: () => {},
          }
        }
        return {
          port,
          serial: `emulator-${port}`,
          over: secondOver,
          alive: () => secondAlive,
          problem: () => null,
          release: () => {
            secondAlive = false
            releaseSecond()
          },
        }
      },
      connectConsole: async () => null,
      startStream: (): StreamHandle => {
        const data: Array<(chunk: Uint8Array) => void> = []
        queueMicrotask(() => {
          for (const fn of data) fn(concat(SPS, PPS, IDR, DELTA))
        })
        return {
          onData: (fn) => data.push(fn),
          onExit: () => {},
          kill: () => {},
        }
      },
      screenshot: async () => VALID_PNG,
      portOpen: async () => false,
      relayToSix: async (port) => port,
      bootPollMs: 5,
      bootTimeoutMs: 5000,
      screenTimeoutMs: 5000,
      refreshDebounceMs: 10,
      streamRetryMs: 5,
      healthPollMs: 0,
      healthWindowMs: 0,
    }
    const driver = new Android(tools)
    await driver.start({ state: () => {}, frame: () => {} })
    expect(gpus).toEqual(['host', 'swiftshader_indirect'])
    expect(firstWaitAborted).toBe(true)
    expect(portReleased).toBe(false)
    await driver.dispose()
    expect(portReleased).toBe(true)
  })

  test.skipIf(process.platform === 'win32')(
    'keepEmulator stops the emulator via adb emu kill when stdin closes',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'gui-android-keeper-'))
      try {
        const pidFile = join(dir, 'emu.pid')
        const logFile = join(dir, 'adb.log')
        const fakeEmu = join(dir, 'emulator')
        const fakeAdb = join(dir, 'adb')
        const argsFile = join(dir, 'emu.args')
        await writeFile(
          fakeEmu,
          `#!/bin/sh\necho "$ANDROID_AVD_HOME $*" > "${argsFile}"\necho $$ > "${pidFile}"\nexec sleep 30\n`,
        )
        await writeFile(
          fakeAdb,
          `#!/bin/sh\necho "$*" >> "${logFile}"\nif [ -f "${pidFile}" ]; then kill -TERM "$(cat "${pidFile}")" 2>/dev/null || true; fi\n`,
        )
        await chmod(fakeEmu, 0o755)
        await chmod(fakeAdb, 0o755)

        const env = { ...process.env, ANDROID_AVD_HOME: '/phones' }
        const keeper = keepEmulator({ adb: fakeAdb, emulator: fakeEmu }, 'Test_AVD', 5584, { env })
        for (let i = 0; i < 100; i++) {
          const started = await readFile(pidFile, 'utf8').catch(() => '')
          if (started.trim()) break
          await new Promise((resolve) => setTimeout(resolve, 10))
        }
        // The user's own phone, where their environment says it is, and nothing of this is kept.
        const args = await readFile(argsFile, 'utf8')
        expect(args).toStartWith('/phones -avd Test_AVD ')
        expect(args.split(/\s+/)).toContain('-read-only')
        // Must stay alive while stdin stays open (adb emu kill must NOT fire prematurely).
        await new Promise((resolve) => setTimeout(resolve, 100))
        expect(keeper.alive()).toBe(true)
        expect(await readFile(logFile, 'utf8').catch(() => '')).toBe('')

        keeper.release()
        await keeper.over
        expect(keeper.alive()).toBe(false)
        const adbLog = await readFile(logFile, 'utf8')
        expect(adbLog.trim()).toBe('-s emulator-5584 emu kill')

        // Early emulator failure exits the guardian immediately without calling adb emu kill.
        const failingEmu = join(dir, 'failing-emulator')
        await writeFile(
          failingEmu,
          '#!/bin/sh\necho "ERROR        | No GPU"\necho "ERROR        | No such phone"\nexit 1\n',
        )
        await chmod(failingEmu, 0o755)
        const failed = keepEmulator({ adb: fakeAdb, emulator: failingEmu }, 'Test_AVD', 5584)
        await failed.over
        expect(failed.alive()).toBe(false)
        expect(failed.problem()).toBe('No such phone')
        expect((await readFile(logFile, 'utf8')).trim()).toBe('-s emulator-5584 emu kill')
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    },
  )
})
