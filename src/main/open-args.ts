import { statSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isManifestPath } from './board'

/**
 * What Gui was started with, on Windows and Linux: the folder the `gui` command names, or the
 * `canvas.json` a file manager's "Open with" does. The last one there is; null for neither.
 * Linux desktops pass a file as its `file://` address (the `%U` in Gui's .desktop file).
 */
export function pathFromArgs(argv: readonly string[], cwd: string): string | null {
  for (const arg of argv.slice(1).reverse()) {
    if (arg.startsWith('-')) continue
    try {
      const path = arg.startsWith('file://') ? fileURLToPath(arg) : resolve(cwd, arg)
      const info = statSync(path)
      if (info.isDirectory() || (info.isFile() && isManifestPath(path))) return path
    } catch {}
  }
  return null
}
