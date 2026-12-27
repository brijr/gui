import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'
import { app } from 'electron'
import { IS_LINUX, IS_WINDOWS } from '../shared/platform'
import { nodeBinDir, nodeExecutable } from './node-paths'
import { DEFAULT_SHELL } from './os'
import { endInput, execFile, isElectronFlag, scrubInheritedEnv } from './process'
import { readRegistryPath } from './windows-processes'

const MARKER = '__GUI_ENV__'
/** Printed after the env, and a NUL, which a shell that echoes its commands doesn't print. */
const END = '__GUI_ENV_END__'
/** Most login shells answer in well under a second; this long and Gui goes on without. */
const WAIT_MS = 8000
/** What a slow shell gets in all (first run of nvm, oh-my-zsh), in the background after that. */
const READ_MS = 60_000
/** `refresh` as the user comes back to Gui: not again this soon after the last read. */
const AGAIN_MS = 3000
const FALLBACK_PATHS = [
  '/opt/homebrew/bin',
  // Not on a Mac: there `/home` is an automount point, and looking for a file in it takes 10 ms+.
  ...(IS_LINUX ? ['/home/linuxbrew/.linuxbrew/bin'] : []),
  '/usr/local/bin',
  '/usr/bin',
  '/bin',
  '/usr/sbin',
  '/sbin',
]
/**
 * Where installers put tools for one user (the Claude Code installer, bun, Volta, pnpm, npm's
 * own global folder, asdf and mise shims): added, when they exist, only while the login
 * shell's PATH couldn't be read.
 */
const USER_BIN_DIRS = [
  '.local/bin',
  '.bun/bin',
  '.volta/bin',
  '.npm-global/bin',
  'Library/pnpm',
  '.local/share/pnpm',
  '.asdf/shims',
  '.local/share/mise/shims',
]

/** Envs whose PATH the login shell gave, rather than the fallback (`loginShellPath`). */
const fromLoginShell = new WeakSet<NodeJS.ProcessEnv>()

/**
 * Runs the login shell and resolves with its output, or null if it failed or hit the limit. On
 * Windows, reads the PATH new programs get (`readRegistryPath`).
 */
export type ShellRead = (timeoutMs: number) => Promise<string | null>

/** Whether an environment has the program that's looked for. */
type HasProgram = (env: NodeJS.ProcessEnv) => Promise<boolean>

/**
 * The user's login-shell environment, read once, and again only for a program that's missing
 * (`refresh`). When the shell doesn't answer in time, a
 * fallback (Gui's own environment and the usual tool folders) stands in while the shell goes
 * on in the background: ended there, it could leave a first run's setup half done. One that
 * failed is read again. When the answer comes, the same env object becomes the real one, so
 * everything started from then on gets it, and `onArrived` listeners run. What's already
 * running keeps what it started with.
 */
export function shellEnvLoader(read: ShellRead, home = homedir()) {
  let cached: Promise<NodeJS.ProcessEnv> | null = null
  const listeners = new Set<() => void>()
  /** Folders `addToPath` added, kept when the real env replaces the fallback. */
  const added: string[] = []
  /** The read in the background, if any: never two at once. */
  let reading: Promise<void> | null = null
  let readAt = Number.NEGATIVE_INFINITY
  /** What that read is for (`refresh`) */
  const wanted = new Set<HasProgram>()

  async function load() {
    if (IS_WINDOWS) return buildEnv(null, home)
    const first = read(READ_MS)
    let timer: NodeJS.Timeout | undefined
    const late = new Promise<undefined>((resolve) => {
      timer = setTimeout(resolve, WAIT_MS, undefined)
    })
    const output = await Promise.race([first, late])
    clearTimeout(timer)
    readAt = performance.now()
    if (typeof output === 'string') {
      const env = buildEnv(output, home)
      fromLoginShell.add(env)
      return env
    }
    console.warn(
      output === null
        ? '[gui] the login shell failed; using a fallback PATH while it is read again'
        : `[gui] the login shell didn't answer within ${WAIT_MS / 1000}s; using a fallback PATH until it does`,
    )
    const env = buildEnv(null, home)
    void replaceOnce(env, output === null ? read(READ_MS) : first)
    return env
  }

  function replaceOnce(env: NodeJS.ProcessEnv, answer: Promise<string | null>) {
    reading = replace(env, answer).finally(() => {
      reading = null
      readAt = performance.now()
      wanted.clear()
    })
    return reading
  }

  /**
   * Makes `env` the real one once `answer` has it: whole when `env` is a fallback. A real one
   * only changes for a program that's wanted, and loses nothing: a profile that's being edited,
   * or failed halfway, can give less than it did.
   */
  async function replace(env: NodeJS.ProcessEnv, answer: Promise<string | null>) {
    const real = IS_WINDOWS || fromLoginShell.has(env)
    const output = await answer
    if (output === null) {
      console.warn("[gui] the login shell didn't answer; keeping the PATH there was")
      return
    }
    const next = buildEnv(output, home)
    if (real) {
      const found = await Promise.all([...wanted].map((has) => has(next).catch(() => false)))
      if (!found.includes(true)) return
    }
    const path = (next.PATH ?? '').split(delimiter)
    const before = real ? (env.PATH ?? '').split(delimiter) : []
    // Gui's own Node.js stays behind every folder of the user's.
    const own = path.filter((dir) => dir !== nodeBinDir())
    next.PATH = [...new Set([...own, ...before, ...path, ...added])].filter(Boolean).join(delimiter)
    if (!real) for (const key of Object.keys(env)) delete env[key]
    Object.assign(env, next)
    if (!IS_WINDOWS) fromLoginShell.add(env)
    console.log("[gui] read the login shell's environment; using it from now on")
    for (const listener of listeners) {
      try {
        listener()
      } catch (error) {
        console.error('[gui] a shell env listener failed', error)
      }
    }
  }

  return {
    get(): Promise<NodeJS.ProcessEnv> {
      cached ??= load()
      return cached
    },
    /**
     * Reads the environment again for a program that isn't on the PATH, which its installer may
     * have changed since. It's taken only when `has` finds the program in it; then the
     * `onArrived` listeners run. `soon`: not when it was read a moment ago.
     */
    async refresh(has: HasProgram, soon: boolean) {
      const env = await this.get()
      if (!reading && soon && performance.now() - readAt < AGAIN_MS) return
      wanted.add(has)
      await (reading ??
        replaceOnce(
          env,
          read(READ_MS).catch(() => null),
        ))
    },
    /** Runs `listener` when another env replaces the one there was; returns how to stop. */
    onArrived(listener: () => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    async addToPath(dir: string) {
      const env = await this.get()
      if (!added.includes(dir)) added.push(dir)
      const path = (env.PATH ?? '').split(delimiter)
      if (!path.includes(dir)) env.PATH = [...path, dir].filter(Boolean).join(delimiter)
    },
  }
}

/**
 * Unpackaged builds (e2e) can add to the env of everything Gui starts (GUI_E2E_AGENT_ENV, a
 * JSON object), over the profile's and past the scrub of a parent agent's variables: that's how
 * a test's agents get empty settings folders (CODEX_HOME) rather than the developer's own.
 * Packaged builds never do.
 */
function testEnv(): Record<string, string> {
  const text = !app.isPackaged ? process.env.GUI_E2E_AGENT_ENV : undefined
  return text ? (JSON.parse(text) as Record<string, string>) : {}
}

/** `$SHELL -ilc`: an interactive login shell, as Terminal opens, printing its env. */
export function readLoginShell(timeoutMs: number): Promise<string | null> {
  const shell = process.env.SHELL || DEFAULT_SHELL
  const base = scrubInheritedEnv(process.env)
  return new Promise((resolve) => {
    let output = ''
    const child = execFile(
      shell,
      ['-ilc', `printf '${MARKER}'; /usr/bin/env -0; printf '\\0${END}'`],
      {
        timeout: timeoutMs,
        // An interactive shell ignores SIGTERM.
        killSignal: 'SIGKILL',
        maxBuffer: 8 * 1024 * 1024,
        env: { ...base, ...testEnv(), DISABLE_AUTO_UPDATE: 'true' },
      },
      // Ended well without the end mark: a shell whose printf can't print it. With an env, it's whole.
      (error, stdout) => {
        const start = stdout.lastIndexOf(MARKER)
        resolve(!error && start >= 0 && stdout.includes('\0', start) ? stdout : null)
      },
    )
    // A profile that asks something hears at once that no answer comes, rather than wait for one.
    endInput(child)
    // Not when its output closes: something a profile leaves running can hold that open.
    child.stdout?.on('data', (chunk: string) => {
      const from = output.length - END.length
      output += chunk
      const end = output.indexOf(`\0${END}`, from)
      if (end >= 0) resolve(output.slice(0, end))
    })
  })
}

/**
 * Windows: a program started from the Start menu already has the user's whole environment,
 * and there is no login shell to ask. Its PATH is named `Path`; Gui reads and sets `PATH`,
 * so it's renamed (process.ts keeps one spelling for children).
 */
function windowsEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  let path: string | undefined
  for (const [key, value] of Object.entries(base)) {
    const upper = key.toUpperCase()
    if (upper === 'PATH') path ??= value
    else if (upper !== 'NODEFAULTCURRENTDIRECTORYINEXEPATH') env[key] = value
  }
  if (path !== undefined) env.PATH = path
  env.NoDefaultCurrentDirectoryInExePath = '1'
  return env
}

/** The env Gui gives what it starts: the shell's (`output`), or the fallback when null. */
function buildEnv(output: string | null, home: string): NodeJS.ProcessEnv {
  const base = scrubInheritedEnv(process.env)
  const env: NodeJS.ProcessEnv = IS_WINDOWS ? windowsEnv(base) : { ...base }
  if (output !== null && IS_WINDOWS) env.PATH = output
  else if (output !== null) {
    const start = output.lastIndexOf(MARKER)
    for (const entry of output.slice(start + MARKER.length).split('\0')) {
      const eq = entry.indexOf('=')
      if (eq > 0) env[entry.slice(0, eq)] = entry.slice(eq + 1)
    }
  }
  Object.assign(env, testEnv())

  // Unpackaged builds (dev, e2e) can stand in for a Mac without some tool (GUI_PATH, used
  // as the whole PATH, with no fallbacks); packaged builds never do.
  const testPath = !app.isPackaged ? process.env.GUI_PATH : undefined
  // A relative entry (`./node_modules/.bin`, or an empty one, which means `.`) would find
  // `git` or `gh` inside whatever project a command runs in.
  const path = new Set((testPath ?? env.PATH ?? '').split(delimiter).filter((p) => isAbsolute(p)))
  if (testPath === undefined && !IS_WINDOWS) {
    if (output === null && isAbsolute(home)) {
      for (const dir of USER_BIN_DIRS) {
        const full = join(home, dir)
        if (existsSync(full)) path.add(full)
      }
    }
    for (const p of FALLBACK_PATHS) path.add(p)
  }
  // Gui's own Node.js, for Macs without one (node-runtime.ts). Last, so the user's wins.
  if (existsSync(nodeExecutable())) path.add(nodeBinDir())
  env.PATH = [...path].join(delimiter)

  for (const key of Object.keys(env)) if (isElectronFlag(key)) delete env[key]
  return env
}

const loader = shellEnvLoader(IS_WINDOWS ? readRegistryPath : readLoginShell)

/**
 * Apps launched from Finder get a minimal PATH. Resolve the user's login-shell
 * environment once so dev servers and agents find bun/node/git like in Terminal.
 */
export function getShellEnv(): Promise<NodeJS.ProcessEnv> {
  return loader.get()
}

/** Reads the environment again for a program that's missing (`shellEnvLoader`). */
export function refreshShellEnv(has: HasProgram, soon: boolean) {
  return loader.refresh(has, soon)
}

/**
 * Runs `listener` once the login shell's environment arrives after a fallback stood in, or
 * brings a program that was missing (`shellEnvLoader`): what found nothing can look again.
 */
export function onShellEnvArrived(listener: () => void) {
  return loader.onArrived(listener)
}

/**
 * `env`'s PATH when the login shell gave it (`getShellEnv`), as the user's terminal has it:
 * what `commandShell` puts back once a profile has run again. Null for the fallback's, which
 * knows less than the profile does.
 */
export function loginShellPath(env: NodeJS.ProcessEnv): string | null {
  return fromLoginShell.has(env) ? (env.PATH ?? null) : null
}

/**
 * Adds `dir` to the end of the PATH everything Gui starts from now on gets: dev servers,
 * installs, agents and terminals. For a runtime Gui installed after the env was read.
 */
export function addToPath(dir: string) {
  return loader.addToPath(dir)
}
