import { homedir } from 'node:os'
import { dirname, resolve as resolvePath } from 'node:path'
import { shell } from 'electron'
import { IS_MAC, IS_WINDOWS } from '../shared/platform'
import { spawnProcess } from './process'

const ALLOWED_EXTERNAL_PROTOCOLS = new Set(['http:', 'https:', 'mailto:'])

/**
 * Validates a URL before passing it to the OS opener (`shell.openExternal` / `xdg-open`).
 * Only `http:`, `https:`, and `mailto:` are permitted; control characters and empty hosts are
 * rejected so untrusted links cannot invoke arbitrary OS protocol handlers.
 */
export function validateExternalUrl(url: string): string {
  if (!url || /[\r\n\0]/.test(url)) throw new Error('Invalid external URL.')
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new Error('Invalid external URL.')
  }
  if (!ALLOWED_EXTERNAL_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(`Unsupported URL protocol: ${parsed.protocol}`)
  }
  if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && !parsed.hostname) {
    throw new Error('Invalid external URL.')
  }
  return url
}

/**
 * Opening a web page or file in the user's own app. On Linux, Electron's `shell.openExternal`
 * and `shell.openPath` run xdg-open with Gui's process.env as it is, so the browser or editor
 * they start keeps the AppImage's ARGV0, APPDIR and mount paths, and passes them on to its own
 * terminals (zsh then runs every command as "Gui.AppImage"). There Gui runs xdg-open itself,
 * through `spawnProcess`, which drops them. On the Mac and Windows, Electron's `shell` is used
 * as is (it calls the system's own LaunchServices or ShellExecute, no AppImage involved).
 */

/** Which opener a platform uses. Linux, and any other Unix, gets xdg-open run by Gui. */
export function opener(
  platform: { mac: boolean; windows: boolean } = { mac: IS_MAC, windows: IS_WINDOWS },
): 'shell' | 'xdg-open' {
  return platform.mac || platform.windows ? 'shell' : 'xdg-open'
}

/** Opens a URL in the user's browser (or the app it belongs to); rejects if nothing could start. */
export async function openExternal(url: string): Promise<void> {
  const safeUrl = validateExternalUrl(url)
  return opener() === 'shell'
    ? shell.openExternal(safeUrl)
    : xdgOpen(safeUrl, { wait: false, cwd: homedir() })
}

/** Opens a file in its default app. Like `shell.openPath`: '' once it opened, else why not. */
export async function openPath(path: string): Promise<string> {
  if (opener() === 'shell') return shell.openPath(path)
  try {
    const resolved = resolvePath(path)
    await xdgOpen(resolved, { wait: true, cwd: dirname(resolved) })
    return ''
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

/**
 * Runs `xdg-open target` in its own process group with no stdio, so what it starts doesn't go
 * when Gui quits. `wait` resolves on its exit status (as Electron's openPath does), otherwise
 * once it started (as openExternal does).
 */
export function xdgOpen(
  target: string,
  { wait, cwd }: { wait: boolean; cwd: string },
  spawn: typeof spawnProcess = spawnProcess,
): Promise<void> {
  if (!target || target.startsWith('-') || /[\r\n\0]/.test(target)) {
    return Promise.reject(new Error('Refused unsafe xdg-open target.'))
  }
  return new Promise((resolve, reject) => {
    const child = spawn('xdg-open', [target], {
      cwd,
      detached: true,
      stdio: 'ignore',
      // What Chromium sets: a mailcap fallback must open its own terminal, there is no tty.
      extra: { MM_NOTTTY: '1' },
    })
    child.once('error', (error) => reject(new Error(`Couldn’t run xdg-open: ${error.message}`)))
    if (wait) {
      child.once('exit', (code, signal) => {
        if (code === 0) resolve()
        else reject(new Error(`xdg-open couldn’t open it (${code ?? signal}).`))
      })
    } else {
      child.once('spawn', () => resolve())
    }
    child.unref()
  })
}
