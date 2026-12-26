import { posix } from 'node:path'
import { IS_WINDOWS } from '../shared/platform'
import type { ProjectInfo } from '../shared/types'

/**
 * Projects inside WSL (Linux on Windows), which Windows shows as a network folder. Their Node.js
 * and packages are Linux's. cmd.exe can't work in such a folder and quietly takes C:\Windows
 * instead, so nothing of theirs is installed or started through it: Gui says what to run in WSL,
 * and connects to it.
 */

/** A folder inside WSL: which Linux it's in ("Ubuntu-24.04"), and its path there. */
export interface WslFolder {
  distro: string
  path: string
}

const WSL_FOLDER =
  /^(?:[\\/]{2}[?.][\\/]UNC[\\/]|[\\/]{2})(?:wsl\.localhost|wsl\$)[\\/]+([^\\/]+)(.*)$/is

/** `path` as WSL has it, when it's Windows' name for a folder in there; null for any other. */
export function wslFolder(path: string, windows = IS_WINDOWS): WslFolder | null {
  const [, distro, rest = ''] = (windows && WSL_FOLDER.exec(path)) || []
  if (!distro) return null
  return {
    distro,
    path: linuxName(
      `/${rest
        .split(/[\\/]+/)
        .filter(Boolean)
        .join('/')}`,
    ),
  }
}

/** What Windows can't have in a name (`"`, `:`, `?`) it shows as U+F000 and up. */
const linuxName = (name: string) =>
  name.replace(/[\uf001-\uf07f]/g, (char) => String.fromCharCode(char.charCodeAt(0) - 0xf000))

/** A start command of the user's own that WSL runs: `wsl -d Ubuntu --cd ~/app -- npm run dev`. */
export const runsInWsl = (command: string) => /^\s*wsl(?:\.exe)?\s+\S/i.test(command)

/** A name as a shell reads it back. Control characters are spelled out: a terminal acts on them. */
function quote(name: string) {
  if (/^[\w@%+=:,./-]+$/.test(name)) return name
  const quoted = `'${name.replaceAll("'", "'\\''")}'`
  // biome-ignore lint/suspicious/noControlCharactersInRegex: those are the ones
  return quoted.replace(/[\u0000-\u001f\u007f]/g, (char) => {
    return `'$'\\x${char.charCodeAt(0).toString(16).padStart(2, '0')}''`
  })
}

/** The one line that installs what's needed and starts the app, for a terminal in WSL. */
export function startInWsl(
  root: string,
  { devCommand, appDir }: Pick<ProjectInfo, 'devCommand' | 'appDir'>,
  installs: { dir: string; command: string }[],
) {
  const steps: string[] = []
  let at: string | null = null
  const run = (dir: string, command: string) => {
    const folder = posix.join(root, linuxName(dir))
    if (folder !== at) steps.push(`cd ${quote(folder)}`)
    at = folder
    steps.push(command)
  }
  for (const { dir, command } of installs) run(dir, command)
  if (devCommand) run(appDir ?? '', devCommand)
  return steps.join(' && ')
}
