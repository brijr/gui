import { basename, delimiter, join } from 'node:path'
import type { BrowserWindowConstructorOptions } from 'electron'
import { TRAFFIC_LIGHTS } from '../shared/layout'
import { IS_LINUX, IS_MAC, IS_WINDOWS } from '../shared/platform'
import { findExecutable } from './executables'
import { comSpec } from './windows-cmd'
import { runsInWsl } from './wsl'

export const DEFAULT_SHELL = IS_MAC ? '/bin/zsh' : '/bin/bash'

const systemRoot = () => process.env.SystemRoot ?? 'C:\\Windows'

/** bsdtar: macOS's and Windows 10's (System32\tar.exe, which also unpacks .zip). */
export const tarPath = () => (IS_WINDOWS ? `${systemRoot()}\\System32\\tar.exe` : '/usr/bin/tar')

/** A program and its arguments for spawnPty. Windows takes a command line as one string. */
export interface ShellLaunch {
  file: string
  args: string[] | string
}

/**
 * The shell for a terminal in the drawer: the user's login shell on a Mac and Linux. On
 * Windows, PowerShell 7 when it's installed, else the Windows PowerShell every Windows has.
 * $SHELL is not used there: Git Bash sets it to a path only its own programs understand.
 */
export async function terminalShell(env: NodeJS.ProcessEnv): Promise<ShellLaunch> {
  if (!IS_WINDOWS) return { file: env.SHELL || DEFAULT_SHELL, args: ['-l'] }
  // The terminal opens at once: it doesn't wait for a slow disk PowerShell 7 may be on.
  const pwsh = await findExecutable('pwsh.exe', env.PATH, { wait: false })
  const file = pwsh ?? join(systemRoot(), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return { file, args: ['-NoLogo'] }
}

/** What `commandShell` puts first on a command's PATH. */
export interface PathFirst {
  /** A `bin` folder ahead of everything: Gui's Node.js, for a project that runs on it. */
  dir?: string | null
  /** The PATH the login shell gave Gui (`loginShellPath`), as the user's terminal has it. */
  path?: string | null
}

/** A shell launch and the variables to set (or, undefined, drop) in its environment. */
export interface CommandLaunch<Args = string[] | string> {
  file: string
  args: Args
  env: Record<string, string | undefined>
}

/**
 * sh's syntax for: PATH is `GUI_PATH_FIRST`, then what else the profile put on it, each
 * folder once. An empty entry (the current folder) is dropped.
 */
const SH_PATH_FIRST = [
  '__gui_p="$GUI_PATH_FIRST"; __gui_r="$PATH";',
  `while [ -n "$__gui_r" ]; do __gui_d="\${__gui_r%%:*}";`,
  `case "$__gui_r" in *:*) __gui_r="\${__gui_r#*:}";; *) __gui_r=;; esac;`,
  'if [ -n "$__gui_d" ]; then case ":$__gui_p:" in *:"$__gui_d":*) ;; *) __gui_p="$__gui_p:$__gui_d";; esac; fi;',
  'done; export PATH="$__gui_p"; unset __gui_p __gui_r __gui_d GUI_PATH_FIRST',
].join(' ')
/** fish 3 joins a quoted PATH with colons, and splits what's set on them. */
const FISH_PATH_FIRST = 'export PATH="$GUI_PATH_FIRST:$PATH"'
/** Login shells that read sh's syntax, by name (a version after it is dropped: `ksh93`). */
const SH_LIKE = new Set(['sh', 'ash', 'dash', 'bash', 'zsh', 'ksh', 'mksh', 'oksh', 'yash'])

/** `dirs` as one PATH, each once. */
const onePath = (dirs: (string | null | undefined)[]) =>
  [...new Set(dirs.filter((dir): dir is string => !!dir))].join(delimiter)

/**
 * The login shell that runs `command` on a Mac and Linux. `-lc` runs the profile again,
 * and a profile can reorder PATH (macOS's path_helper puts the system's folders first) or
 * set it outright (Debian's /etc/profile), so a command could find other tools than the
 * terminal does. A shell that reads sh's syntax gets `first` back first once the profile
 * has run, and keeps what the profile added after it. fish gets only Gui's Node.js back;
 * other shells (nushell, csh) can't read that line, so the folder goes first on the PATH
 * they're given. The PATH goes through the env rather than the text, so it needs no quoting.
 */
export function loginShell(
  env: NodeJS.ProcessEnv,
  command: string,
  { dir = null, path = null }: PathFirst = {},
): CommandLaunch<string[]> {
  const file = env.SHELL || DEFAULT_SHELL
  const name = basename(file).replace(/-?[\d.]+$/, '')
  const sh = SH_LIKE.has(name)
  const first = sh ? onePath([dir, ...(path ?? '').split(delimiter)]) : name === 'fish' ? dir : ''
  if (first) {
    const line = sh ? SH_PATH_FIRST : FISH_PATH_FIRST
    return { file, args: ['-lc', `${line}; ${command}`], env: { GUI_PATH_FIRST: first } }
  }
  const front = dir ? { PATH: onePath([dir, ...(env.PATH ?? '').split(delimiter)]) } : {}
  return { file, args: ['-lc', command], env: { GUI_PATH_FIRST: undefined, ...front } }
}

/**
 * The shell that runs a project's command (its dev server, an install): the user's login
 * shell on a Mac and Linux (`loginShell`). On Windows cmd.exe, which is what npm runs
 * scripts with, and what `npm run dev` and the like expect; it reads no profile, so `dir`
 * just goes first on its PATH. The command is the user's own, shell syntax and all, so it
 * is passed on as written; `/s` keeps cmd.exe from changing its quotes.
 */
export function commandShell(
  env: NodeJS.ProcessEnv,
  command: string,
  first: PathFirst = {},
): CommandLaunch {
  if (!IS_WINDOWS) return loginShell(env, command, first)
  const { dir } = first
  const path = dir ? { PATH: env.PATH ? `${dir}${delimiter}${env.PATH}` : dir } : {}
  return { file: comSpec(env), args: `/d /s /c "${command}"`, env: path }
}

/**
 * For a project inside WSL, where cmd.exe can't work (it takes C:\\Windows instead): wsl.exe
 * itself, which starts in the project's folder and hands all that follows to Linux. Only for a
 * command that is WSL's own; throws for any other, so that none runs on Windows.
 */
export function wslShell(command: string): CommandLaunch {
  if (!runsInWsl(command)) throw new Error('Gui can’t start apps in WSL yet.')
  const file = join(systemRoot(), 'System32', 'wsl.exe')
  return { file, args: command.trim().replace(/^\S+\s+/, ''), env: {} }
}

export function windowChrome(
  platform: { mac: boolean; linux: boolean } = { mac: IS_MAC, linux: IS_LINUX },
): BrowserWindowConstructorOptions {
  if (platform.mac) return { titleBarStyle: 'hiddenInset', trafficLightPosition: TRAFFIC_LIGHTS }
  if (platform.linux) return { titleBarStyle: 'hidden' }
  return { autoHideMenuBar: true }
}

/**
 * Which platform title-bar controls sit in the chat header: macOS traffic lights when popped out
 * or docked on the left, or Linux window controls when popped out or docked on the right (outside
 * full screen). Windows keeps the system title bar.
 */
export function chatTitleBarChrome({
  docked,
  side,
  popped,
  fullScreen,
  platform = { mac: IS_MAC, linux: IS_LINUX },
}: {
  docked: boolean
  side: 'left' | 'right'
  popped: boolean
  fullScreen: boolean
  platform?: { mac: boolean; linux: boolean }
}): { trafficLights: boolean; windowControls: boolean } {
  return {
    trafficLights: platform.mac && (popped || (docked && side === 'left' && !fullScreen)),
    windowControls: platform.linux && (popped || (docked && side === 'right' && !fullScreen)),
  }
}
