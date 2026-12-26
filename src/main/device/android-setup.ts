import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import type { DeviceProblem, DeviceReason } from '../../shared/device'
import { folders } from '../path-folders'
import { type Run, RunError } from './simulators'

/** The Android SDK tools Gui uses to run and talk to an emulator. */
export interface AndroidBinaries {
  adb: string
  emulator: string
}

/** One Android Virtual Device: its CLI id and the human-readable name shown to the user. */
export interface AvdInfo {
  id: string
  name: string
}

/** Everything needed on this machine to boot an Android emulator. */
export interface AndroidSetup {
  binaries: AndroidBinaries
  avd: AvdInfo
}

export type AndroidSetupResult =
  | { ok: true; setup: AndroidSetup }
  | { ok: false; problem: DeviceProblem }

export interface AndroidSetupEnv {
  env?: NodeJS.ProcessEnv
  home?: string
  platform?: NodeJS.Platform
  exists?: (path: string) => boolean | Promise<boolean>
  readText?: (path: string) => string | null
}

export const NO_EMULATOR =
  'Android previews need Android Studio and its emulator. Install Android Studio, create a phone virtual device, and try again.'
const NO_ADB =
  'Android previews need Android SDK Platform-Tools (adb). Install it in Android Studio’s SDK Manager and try again.'
const NO_AVD =
  'No Android Virtual Device was found. Open Android Studio’s Device Manager, create a phone emulator, and try again.'
const LIST_FAILED =
  'Android’s emulator didn’t answer. Open Android Studio’s Device Manager once, then try again.'

const LIST_TIMEOUT_MS = 15_000
const AVD_ID = /^[A-Za-z0-9._-]+$/
const NON_PHONE_AVD = /(?:^|[_-])(?:tv|wear|watch|auto|automotive|car|tablet|desktop)(?:$|[_-])/i

const problem = (reason: DeviceReason, message: string): AndroidSetupResult => ({
  ok: false,
  problem: { status: 'needs_setup', reason, message },
})

const defaultReadText = (path: string): string | null => {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}

/** Candidate Android SDK roots on this machine, env variables first. */
export function sdkCandidates(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
  platform: NodeJS.Platform = process.platform,
): string[] {
  const roots: string[] = []
  const add = (value: string | undefined) => {
    const trimmed = value?.trim()
    if (trimmed && !roots.includes(trimmed)) roots.push(trimmed)
  }
  add(env.ANDROID_HOME)
  add(env.ANDROID_SDK_ROOT)
  if (platform === 'darwin') {
    add(join(home, 'Library', 'Android', 'sdk'))
  } else if (platform === 'win32') {
    const local = env.LOCALAPPDATA ?? env.LocalAppData ?? join(home, 'AppData', 'Local')
    add(join(local, 'Android', 'Sdk'))
  } else {
    add(join(home, 'Android', 'Sdk'))
    add('/opt/android-sdk')
    add('/usr/lib/android-sdk')
  }
  return roots
}

/** The SDK folder each tool is in. */
const SDK_FOLDERS = { adb: 'platform-tools', emulator: 'emulator' } as const

/** Never on the main thread: a folder on the PATH can be on a disk that doesn't answer. */
const isThere = async (path: string) =>
  (await folders.find(dirname(path), [basename(path)])) !== null

/** Finds an Android tool, in the SDK's folder before PATH (`PATH` or Windows `Path`). */
export async function findAndroidTool(
  tool: keyof AndroidBinaries,
  {
    env = process.env,
    home = homedir(),
    platform = process.platform,
    exists = isThere,
  }: Omit<AndroidSetupEnv, 'readText'> = {},
): Promise<string | null> {
  const windows = platform === 'win32'
  const name = windows ? `${tool}.exe` : tool
  const path = (env.PATH ?? env.Path ?? '').split(windows ? ';' : ':').map((dir) => dir.trim())
  const dirs = [
    ...sdkCandidates(env, home, platform).map((root) => join(root, SDK_FOLDERS[tool])),
    ...path.filter(Boolean),
  ]
  for (const dir of dirs) if (await exists(join(dir, name))) return join(dir, name)
  return null
}

/** Parses `emulator -list-avds`, skipping diagnostic lines and blanks. */
export function parseAvdList(output: string): string[] {
  const avds: string[] = []
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || !AVD_ID.test(trimmed)) continue
    if (!avds.includes(trimmed)) avds.push(trimmed)
  }
  return avds
}

/** Picks the first phone-like AVD, falling back to the first AVD if none look like phones. */
export function pickAvd(avds: readonly string[]): string | null {
  return avds.find((id) => !NON_PHONE_AVD.test(id)) ?? avds[0] ?? null
}

/** Reads the human-friendly name from the AVD's `config.ini`, falling back to its id. */
export function readAvdDisplayName(
  id: string,
  { env = process.env, home = homedir(), readText = defaultReadText }: AndroidSetupEnv = {},
): string {
  const dirs = [
    env.ANDROID_AVD_HOME?.trim(),
    env.ANDROID_USER_HOME?.trim() ? join(env.ANDROID_USER_HOME.trim(), 'avd') : undefined,
    join(home, '.android', 'avd'),
  ].filter((value): value is string => Boolean(value))

  for (const dir of dirs) {
    const content = readText(join(dir, `${id}.avd`, 'config.ini'))
    if (!content) continue
    const match = /^\s*avd\.ini\.displayname\s*=\s*(.+?)\s*$/m.exec(content)
    if (match?.[1]) return match[1].trim()
  }
  return id.replaceAll('_', ' ')
}

/**
 * Checks that Android Studio's emulator, `adb`, and at least one AVD are ready on this machine.
 */
export async function resolveAndroidSetup(
  run: Run,
  signal: AbortSignal,
  options: AndroidSetupEnv = {},
): Promise<AndroidSetupResult> {
  const emulator = await findAndroidTool('emulator', options)
  if (!emulator) return problem('no_android_sdk', NO_EMULATOR)
  const adb = await findAndroidTool('adb', options)
  if (!adb) return problem('no_android_sdk', NO_ADB)

  let output: string
  try {
    output = await run(emulator, ['-list-avds'], { signal, timeout: LIST_TIMEOUT_MS })
  } catch (error) {
    if (signal.aborted) throw error
    if (error instanceof RunError && error.code === 'ENOENT') {
      return problem('no_android_sdk', NO_EMULATOR)
    }
    console.error('[gui] android emulator -list-avds failed', error)
    return problem('no_android_sdk', LIST_FAILED)
  }

  const avdId = pickAvd(parseAvdList(output))
  if (!avdId) return problem('no_avd', NO_AVD)

  return {
    ok: true,
    setup: {
      binaries: { adb, emulator },
      avd: { id: avdId, name: readAvdDisplayName(avdId, options) },
    },
  }
}
