import { isAbsolute, resolve } from 'node:path'

export interface LaunchAttachArgs {
  url: string
  logFile: string | null
}

export interface ParsedLaunchArgs {
  folder: string | null
  attach: LaunchAttachArgs | null
  error: string | null
}

/**
 * Pure parser for Gui launch arguments (`argv`), using Gui-namespaced flags
 * (`--gui-url`, `--gui-log-file`) so Electron/Chromium's own `--log-file` never collides.
 * A folder named without them is `pathFromArgs`'s (open-args.ts).
 */
export function parseLaunchArgs(
  argv: readonly string[],
  cwd: string,
  isDirectory: (path: string) => boolean,
): ParsedLaunchArgs {
  let url: string | null = null
  let logFile: string | null = null
  const positionals: string[] = []
  let afterDoubleDash = false

  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]
    if (afterDoubleDash) {
      positionals.push(arg)
      continue
    }
    if (arg === '--') {
      afterDoubleDash = true
      continue
    }
    if (arg === '--gui-url') {
      const value = argv[++i]
      if (!value || value.startsWith('--')) {
        return { folder: null, attach: null, error: 'Missing value for --gui-url.' }
      }
      url = value
      continue
    }
    if (arg.startsWith('--gui-url=')) {
      const value = arg.slice('--gui-url='.length)
      if (!value) {
        return { folder: null, attach: null, error: 'Missing value for --gui-url.' }
      }
      url = value
      continue
    }
    if (arg === '--gui-log-file') {
      const value = argv[++i]
      if (!value || value.startsWith('--')) {
        return { folder: null, attach: null, error: 'Missing value for --gui-log-file.' }
      }
      logFile = value
      continue
    }
    if (arg.startsWith('--gui-log-file=')) {
      const value = arg.slice('--gui-log-file='.length)
      if (!value) {
        return { folder: null, attach: null, error: 'Missing value for --gui-log-file.' }
      }
      logFile = value
      continue
    }
    // Skip Chromium's own --log-file <path> so its value isn't mistaken for a folder.
    if (arg === '--log-file') {
      i++
      continue
    }
    if (arg.startsWith('-')) continue
    positionals.push(arg)
  }

  if (logFile !== null && url === null) {
    return { folder: null, attach: null, error: '--gui-log-file requires --gui-url.' }
  }

  let folder: string | null = null
  if (url !== null) {
    for (const arg of [...positionals].reverse()) {
      const candidate = resolve(cwd, arg)
      if (isDirectory(candidate)) {
        folder = candidate
        break
      }
    }
  }

  const resolvedLogFile =
    logFile !== null ? (isAbsolute(logFile) ? logFile : resolve(cwd, logFile)) : null

  return {
    folder,
    attach: url !== null ? { url, logFile: resolvedLogFile } : null,
    error: null,
  }
}
