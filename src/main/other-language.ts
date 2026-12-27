import { opendir } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

/** What a project that runs on Node.js has, in whichever of its folders */
const NODE_FILE =
  /^(?:package\.json|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-.+\.yaml|bun\.lockb?|node_modules|\.nvmrc|\.node-version|.+\.(?:[jt]sx|vue|svelte|astro))$/i
/** At the root it's likely a program (`server.js`), or Deno's; further in, a page's own script. */
const ROOT_SCRIPT = /\.[cm]?[jt]s$/i
const DENO = /^deno\.jsonc?$/i
/** Source code, or a list of packages, of something else */
const OTHER_FILE =
  /^(?:requirements.*\.txt|pyproject\.toml|pipfile|gemfile|composer\.json|go\.mod|cargo\.toml|pom\.xml|build\.gradle(?:\.kts)?|hugo\.toml|deno\.jsonc?|.+\.(?:py|php|rb|go|rs|java|kt|cs|csproj|ex|exs|swift|dart))$/i
/** Packages and builds of other languages, which may hold JavaScript of their own */
const SKIPPED = /^(?:\..*|vendor|target|site-packages|__pycache__)$/i
/** A Python environment, whatever its folder is called */
const ENVIRONMENT = /^(?:pyvenv\.cfg|conda-meta)$/

const MAX_ENTRIES = 5000
const MAX_MS = 1000

/**
 * Whether the project in `root` is written in another language, with nothing in it for Node.js.
 * False when that isn't sure: an empty folder, one with too much in it, a disk that's slow.
 */
export async function isOtherLanguage(root: string): Promise<boolean> {
  const done = new AbortController()
  const late = sleep(MAX_MS, false, { signal: done.signal }).catch(() => false)
  try {
    return await Promise.race([look(root, done.signal), late])
  } catch {
    return false
  } finally {
    done.abort()
  }
}

async function look(root: string, stopped: AbortSignal) {
  let entries = 0
  let other = false
  let script = false
  let deno = false
  const folders = [root]
  for (let folder = folders.pop(); folder !== undefined; folder = folders.pop()) {
    const inside: string[] = []
    let environment = false
    for await (const entry of await opendir(folder)) {
      if (stopped.aborted || ++entries > MAX_ENTRIES) return false
      if (ENVIRONMENT.test(entry.name)) {
        environment = true
        break
      }
      if (NODE_FILE.test(entry.name)) return false
      if (entry.isDirectory()) {
        if (!SKIPPED.test(entry.name)) inside.push(join(folder, entry.name))
        continue
      }
      other ||= OTHER_FILE.test(entry.name)
      if (folder !== root) continue
      script ||= ROOT_SCRIPT.test(entry.name)
      deno ||= DENO.test(entry.name)
    }
    if (!environment) folders.push(...inside)
  }
  return other && (deno || !script)
}
