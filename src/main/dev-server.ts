import { EventEmitter } from 'node:events'
import { constants as fsConstants } from 'node:fs'
import { open, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import type { IPty } from 'node-pty'
import type { OutputChunk } from '../shared/ipc'
import { IS_WINDOWS } from '../shared/platform'
import type { DevServerState, ExpoStart } from '../shared/types'
import type { AppStartCause } from './analytics-queue'
import {
  type AddressCandidate,
  betterNamed,
  findInterval,
  namedPrint,
  onlyWords,
  ownPath,
  type PageKind,
  pickAddress,
  portOf,
  probeAnswer,
  probeKey,
  probePage,
  RECENT_OUTPUT_MS,
  SETTLE_MS,
  SLOW_START_MS,
} from './app-address'
import { isOwnContainer } from './containers'
import { expoEnv, expoServerAt, takeExpoPort } from './expo-server'
import { isForOtherSystem } from './installed-packages'
import { isLoopback } from './loopback'
import { onMappedDrive } from './mapped-drive'
import { NextBasePath, nextBasePath } from './next-base-path'
import { commandShell, wslShell } from './os'
import { Output } from './output'
import { nameIn } from './own-names'
import { answerPortQuestion } from './port-question'
import {
  expectListeners,
  listenersOf,
  listenersOn,
  loopbackBeside,
  loopbackFor,
  type PortListener,
  portOpen,
  processGroups,
} from './ports'
import { spawnPty } from './process'
import { endProcessGroups } from './process-groups'
import { realRelative } from './project'
import { appRunningIn, isOwnApp, RefusalReader } from './running-app'
import { getShellEnv, loginShellPath } from './shell-env'
import { causeOfExit, causeOfLine } from './start-cause'
import { assertSafeLogPath, validateStartCommandUrl } from './start-commands'
import { CauseReader } from './startup'
import { StaticServer } from './static-server'
import { wslFolder } from './wsl'

const PROBE_TIMEOUT_MS = 120_000
/** A port that isn't a web page yet is asked again after this long. */
const REPROBE_MS = 1500
/** One that says it's still starting (Nuxt) is asked again at the next look. */
const REPROBE_STARTING_MS = 350
/** Addresses a server prints that are kept as candidates; the first ones count. */
const MAX_PRINTED = 10
/** After this long, accept any listener on the port even if we can't prove it's ours. */
const OWNERSHIP_GRACE_MS = 20_000
/** Laravel's Vite plugin prints the app's address 100 ms after Vite's own; more if it's busy. */
const APP_URL_MS = 500
/** How long a failed start waits to hear whether its port is taken by the app itself. */
const IN_THE_WAY_MS = 5000
/** How often a slower front end's address is tried: a connection, which starts no program. */
const LATER_TRY_MS = 1000
/** A line about a page beside the app, not the app's own. */
const BESIDE_THE_APP = /\b(?:storybook|\w*studio|mail\w*)\b|:6006\b/i
/**
 * What the tools that come with an app say before their own page's address: Prisma Studio 6, 7 and
 * 8, Supabase's Studio and mailbox (a line each, or a row of its table since) and Convex's
 * dashboard. Not a Storybook or any other studio: that may well be the project.
 */
const SIDE_TOOL_LABEL =
  /(?:\bPrisma Studio(?: is up on| is running at)?:?|\bConvex dashboard at|\b(?:Studio|Mailpit|Inbucket) URL:|│ (?:Studio|Mailpit) +│)\s+$/
/** How long a stopped server and what it started get to exit before what's left is killed. */
const STOP_GRACE_MS = 3000
/** Attached-server health polling cadence (ms). */
const ATTACH_POLL_STARTING_MS = 400
const ATTACH_POLL_RUNNING_MS = 1500
/** Bounded tail window read from an attached server's optional log file (bytes). */
const ATTACH_LOG_TAIL_BYTES = 64 * 1024
/** Polling cadence for an attached server's optional log file (ms). */
const ATTACH_LOG_POLL_MS = 500
const ESC = '\u001b'
const ANSI = new RegExp(
  `${ESC}\\[[0-?]*[ -/]*[@-~]|${ESC}\\][^\u0007${ESC}]*(?:\u0007|${ESC}\\\\)`,
  'g',
)
const LOCAL_URL =
  /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]|[\w-]+\.localhost)(?::\d{2,5})?[^\s'"]*/g
/**
 * What comes before the address in a dev server's banner: `➜  Local:   `, `┃ Local    `, Hugo's
 * `Web Server is available at `, Jekyll's `Server address: `.
 */
const LOCAL_LABEL = /\b(?:Local:?|Web Server is available at|Server address:)\s+$/
/** An address in brackets, up to the one that closes them: Laravel's `[http://127.0.0.1:8000].` */
const IN_BRACKETS = /^(https?:\/\/(?:\[::1?\])?[^[\]]*)\].*$/

/** The log's last line after a stop that was asked for: quiet, as nothing went wrong. */
const STOPPED = `\r\n${ESC}[2mStopped${ESC}[0m\r\n`

/** The log's last line after any other exit (a crash, a task finishing), with its code. */
const exitedLine = (code: number) => `\r\n${ESC}[2m[process exited with code ${code}]${ESC}[0m\r\n`

type PtyExit = { exitCode: number; signal?: number }

/** Windows: the window title a one-off command sets once it has worked, and how it arrives. */
const DONE_TITLE = 'gui-command-worked'
const DONE = new RegExp(`${DONE_TITLE}(?:\u0007|${ESC}\\\\)`)
/**
 * Windows: a program and plain words, as every install command is. Nothing in it means anything
 * to cmd.exe, so `call` can't read it differently. (`call if` isn't a thing.)
 */
const PLAIN_COMMAND = /^(?!if )[\w@.:\\/-]+( [\w@.:\\/-]+)*$/i

/** The frames of npm's progress spinner, which it leaves in front of the next line. */
const SPINNER = /^[\s\u2800-\u28ff]+/

/** Spaces, as a Windows terminal prints several in a row: it moves the cursor over them. */
const MOVED_OVER = new RegExp(`${ESC}\\[\\d*C`, 'g')
const stripAnsi = (text: string) => text.replace(MOVED_OVER, ' ').replace(ANSI, '')

let lastLogsId = 0

/** A `LOCAL_URL` as an address to open; null for another host that only begins like one. */
function normalizeUrl(raw: string) {
  try {
    const url = new URL(raw.replace(IN_BRACKETS, '$1').replace(/[).,;]+$/, ''))
    if (url.hostname === '0.0.0.0' || url.hostname === '[::]' || url.hostname === '[::1]') {
      url.hostname = 'localhost'
    }
    return isLoopback(url.href) ? url.href : null
  } catch {
    return null
  }
}

/**
 * Names such as myapp.test, which a proxy Gui didn't start answers for (own-names.ts), as the tab
 * knows them for the open project.
 */
export interface AppNames {
  /** The user said the address's name is their own app */
  own(url: string): boolean
  /** Where on this computer the name leads right now, or why it doesn't */
  at(url: string): Promise<{ host: string } | { refused: string }>
  /** Asks the user about an address this run printed, once; true if it's their app */
  ask(url: string): Promise<boolean>
}

export interface DevServerEvents {
  /** Output for the drawer's logs, while they're on screen */
  data: [chunk: OutputChunk]
  change: [state: DevServerState]
  /** One complete line of output, escape codes stripped */
  line: [line: string]
  /** A visible file in a static HTML project changed; the preview can reload. */
  staticChange: []
  /**
   * An address that's the app's if it turns out to serve a page, which takes it a while: the
   * status says `running`, with the address, once that's known, or null comes once it isn't one.
   * At most once a run.
   */
  likely: [url: string | null]
}

/**
 * Runs the project's dev script in a real PTY and detects when its URL is reachable.
 * One-off setup commands (installing dependencies) run in the same terminal before it.
 */
export class DevServer extends EventEmitter<DevServerEvents> {
  state: DevServerState = {
    status: 'idle',
    command: null,
    url: null,
    exitCode: null,
    lastLine: '',
    errorLine: '',
    slow: false,
    cameUp: false,
    attached: false,
    alreadyRunning: null,
  }
  /** This run's output, read for the app being up already outside Gui */
  private refusal = new RefusalReader()
  /** The first cause of a failure this run's or install's output named, for usage data */
  private sign: AppStartCause | null = null
  /** Whether this run's output says a package is installed for another system */
  private otherSystem = false
  /**
   * Asked when a start failed on its own, before anyone sees that it did: what to do about it
   * (install what's missing, and start again), or null when there's nothing Gui can do.
   */
  repair: ((otherSystem: boolean) => Promise<(() => void) | null>) | null = null
  /** This run's output, read for the line that says why it failed */
  private cause = new CauseReader()
  private proc: IPty | null = null
  /** Built-in loopback server for plain HTML folders without a package.json dev script. */
  private staticServer: StaticServer | null = null
  /** Settles once an in-flight `startStatic` has either attached or closed its server. */
  private staticPending: Promise<void> | null = null
  /** Settles when `proc` has exited and its exit has been handled. */
  private exited: Promise<void> = Promise.resolve()
  /** What to do when a PTY ends (`onEnd`), until it has. */
  private readonly endings = new Map<IPty, ((exit: PtyExit) => void)[]>()
  private disposed = false
  /** Settles once a disposed server's processes have exited */
  private ended: Promise<void> | null = null
  /** Its output and Gui's notes in between, kept to draw again; never held up by the drawer */
  readonly output = new Output(`logs-${++lastLogsId}`, {
    send: (chunk) => this.emit('data', chunk),
  })
  /** Incomplete last line of output; URLs and escape codes can span PTY reads. */
  private partial = ''
  private lastLineTimer: NodeJS.Timeout | null = null
  private slowTimer: NodeJS.Timeout | null = null
  private pendingLastLine: string | null = null
  private size = { cols: 120, rows: 30 }
  private run = 0
  /** Looks for an app that runs already (`offerRunning`) */
  private looks = 0
  private stopping = false
  /** A one-off command is running; its output isn't the dev server's. */
  private task = false
  /** The app's address when it's set rather than read from the output */
  private fixedUrl: string | null = null
  /** Gui's own look at the app's address got a page there, rather than an error or no answer yet */
  gotPage = false
  /** Local addresses this run printed, in order: candidates for the app's address */
  private printed: string[] = []
  /** Those after a `LOCAL_LABEL`: a dev server's own banner, not a link in what an app logs */
  private readonly local = new Set<string>()
  /** The ports that came after a `SIDE_TOOL_LABEL` first */
  private readonly sideTools = new Set<number>()
  /**
   * An address for each port printed that may turn out to have the app's page, while one is waited
   * for behind what's shown (`findPage`), and whether it's on a "Local" line. Kept apart from
   * `printed`: an agent may act on those, and by now the app itself decides what's logged.
   */
  private later: Map<number, { url: string; banner: boolean; next: number; gap: number }> | null =
    null
  /** The HTTP status of what the preview opened by itself; null once anyone did anything. */
  untouched: (() => number | null) | null = null
  /** What the tab knows of names such as myapp.test; without it only this computer's own count. */
  names: AppNames | null = null
  /** The address with a name that this run printed as the app's, and since when */
  private named: {
    url: string
    kind: 'app' | 'dev'
    since: number
    said: 'nothing' | 'asked' | 'no'
  } | null = null
  /** Cuts `findApp`'s wait short: there's something new to look at, or nothing left to find. */
  private wakeFind = () => {}
  /** Cuts the attached health-poll wait short on detach/dispose/new run. */
  private wakeAttach = () => {}
  /** Timer polling an attached server's optional log file. */
  private attachLogTimer: NodeJS.Timeout | null = null
  /** Tracks the attached log file's inode and byte offset for append/truncate/rotate handling. */
  private attachLogState: { ino: number | null; offset: number; notice: string | null } = {
    ino: null,
    offset: 0,
    notice: null,
  }
  /** When the starting server last printed anything (or was started) */
  private lastOutput = 0
  /** See `setPathFirst` */
  private pathFirst: string | null = null

  /** `cwd` is where the dev script runs: the project root, or a monorepo app's folder. */
  constructor(public cwd: string) {
    super()
  }

  logs() {
    return this.output.snapshot().data
  }

  /** Takes effect on the next start. */
  setCwd(cwd: string) {
    this.cwd = cwd
  }

  /**
   * A `bin` folder to put first on the PATH of what runs from now on (installs and the
   * server), after the login shell's profile: Gui's Node.js for a project the user's is too
   * old for. Null runs everything on the user's own PATH (`commandShell`).
   */
  setPathFirst(dir: string | null) {
    this.pathFirst = dir
  }

  /** The origins of the local addresses this run printed, in order (see `printed`). */
  printedOrigins(): string[] {
    const origins: string[] = []
    for (const url of this.printed) {
      try {
        const { origin } = new URL(url)
        if (!origins.includes(origin)) origins.push(origin)
      } catch {
        // Only parsed addresses are kept; nothing to add.
      }
    }
    return origins
  }

  /** An address on this computer, or with a name the user said is their app. */
  private checkedUrl(url: string) {
    return validateStartCommandUrl(url, (named) => this.names?.own(named) ?? false)
  }

  /**
   * `url` is where the app will answer, for a server that doesn't print its address. `expo` is
   * an Expo app's server.
   */
  async start(command: string, url: string | null = null, expo: ExpoStart | null = null) {
    // A restart or app switch can still be waiting on the old server when its tab closes.
    if (this.proc || this.staticServer || this.staticPending || this.disposed) return
    this.stopAttachTimers()
    if (url && !expo) {
      const checked = this.checkedUrl(url)
      if ('error' in checked) {
        this.fail(checked.error)
        return
      }
      url = checked.url
    }
    this.fixedUrl = url
    const run = ++this.run
    const [env, cwd] = await Promise.all([getShellEnv(), onMappedDrive(this.cwd)])
    const taken = expo?.portArg ? await takeExpoPort().catch(() => null) : null
    const own = expo?.port ?? null
    // The CLI would ask for another port, and nobody answers it.
    if (own && (await anyLoopbackOpen(own)) && !(await expoServerAt(own, this.cwd))) {
      if (run === this.run)
        this.fail(
          `Port ${own} is in use. Stop what is using it, or take the port out of the start script.`,
        )
      return
    }
    if (run !== this.run) return taken?.release()
    const expoPort = taken?.port ?? expo?.port ?? null
    if (taken) command = `${command}${expo?.portArg} ${taken.port}`
    if (expoPort) {
      url = `http://localhost:${expoPort}/`
      this.fixedUrl = url
    }

    // The last line so far belongs to an earlier run or the install.
    this.pendingLastLine = null
    this.stopping = false
    this.partial = ''
    this.printed = []
    this.named = null
    this.local.clear()
    this.sideTools.clear()
    this.cause = new CauseReader()
    this.refusal = new RefusalReader()
    this.otherSystem = false
    this.lastOutput = Date.now()
    this.update({
      status: 'starting',
      command,
      url: null,
      exitCode: null,
      lastLine: '',
      errorLine: '',
      slow: false,
      cameUp: false,
      attached: false,
    })
    if (this.slowTimer) clearTimeout(this.slowTimer)
    this.slowTimer = setTimeout(() => {
      if (run === this.run && this.state.status === 'starting') this.update({ slow: true })
    }, SLOW_START_MS).unref()

    expectListeners()
    let proc: IPty
    try {
      proc = this.spawn(command, cwd, env, run, false, expo ? expoEnv(env) : {})
    } catch (error) {
      taken?.release()
      const message = error instanceof Error ? error.message : String(error)
      this.write(`${ESC}[31mCouldn’t start the dev server: ${message}${ESC}[0m\r\n`)
      this.update({
        status: 'exited',
        exitCode: null,
        lastLine: `Couldn’t start: ${message}`,
        errorLine: message,
      })
      return
    }
    if (taken) this.onEnd(proc, () => taken.release())
    // An address set in Gui is where the app has to be.
    if (!url) answerPortQuestion(proc, () => this.looking(run) && !this.stopping)
    if (expoPort && url) void this.waitForExpo(url, expoPort, run)
    else if (url) {
      this.update({ url })
      if (nameIn(url)) void this.waitForNamed(url, run)
      else void this.waitUntilReachable(url, run)
    } else void this.findApp(run)
    this.onEnd(proc, ({ exitCode: code, signal }) => {
      if (run !== this.run) return
      this.proc = null
      // Killed by a signal (a crash, the OOM killer) is a failure too: 128 + the signal, as a
      // shell reports it. node-pty says exit code 0 then.
      const exitCode = signal ? 128 + signal : code
      this.write(this.stopping ? STOPPED : exitedLine(exitCode))
      if (this.stopping) return this.update({ status: 'idle', url: null, exitCode: null })
      const ended: Partial<DevServerState> = {
        status: 'exited',
        url: null,
        exitCode,
        // Before the app came up, a clean exit is a failed start too: say why.
        errorLine: exitCode || !this.state.cameUp ? this.causeLine() : '',
      }
      const { url: other, taken: port } = this.refusal
      // Ended by a signal is something outside, and by itself is what its command does.
      const repair = exitCode > 0 && exitCode < 128 ? this.repair : null
      if (this.state.cameUp || (!other && port === null && !repair)) return this.update(ended)
      // Still starting as far as anyone sees, for the moment it takes to look at why: the card
      // then says it all at once.
      this.wakeFind()
      void this.afterFailedStart(run, exitCode, ended, repair)
    })
  }

  private async afterFailedStart(
    run: number,
    exitCode: number,
    ended: Partial<DevServerState>,
    repair: DevServer['repair'],
  ) {
    const current = () => run === this.run && !this.disposed
    const other = this.refusal.url ?? (await this.ownAppInTheWay())
    if (!current()) return
    const alreadyRunning = other ? await this.runningAt(other, exitCode) : null
    if (!current()) return
    const again = alreadyRunning ? null : await repair?.(this.otherSystem).catch(() => null)
    if (!current()) return
    if (!again) return this.update({ ...ended, alreadyRunning })
    this.update({ status: 'idle', url: null, exitCode: null })
    again()
  }

  /**
   * The port this run wanted was taken: the address of what has it, when that's this folder's own
   * app. Another project's isn't, and the start failed as it says.
   */
  private async ownAppInTheWay() {
    const { taken } = this.refusal
    if (taken === null) return null
    const url = await appRunningIn(this.cwd, IN_THE_WAY_MS).catch(() => null)
    return url && (!taken || portOf(url) === taken) ? url : null
  }

  /** The app that was in this run's way, if it still answers at `url`. */
  private async runningAt(url: string, exitCode: number) {
    if (!(await anyLoopbackOpen(portOf(url)))) return null
    // A command that ended well put its server in the background itself (`astro dev
    // --background`), and would again: stopping that one to start here changes nothing.
    return { url, canStop: exitCode !== 0 && (await isOwnApp(url, this.cwd)) }
  }

  /**
   * Serves a plain static HTML project (`index.html` at the root, or `page`, no dev script) directly
   * from Gui's built-in loopback HTTP server, and emits `staticChange` on file edits. `root` may be
   * a folder of the `project`.
   */
  async startStatic(root = this.cwd, page?: string, project = root) {
    if (this.proc || this.staticServer || this.staticPending || this.disposed) return
    this.stopAttachTimers()
    const run = ++this.run
    this.fixedUrl = null
    this.pendingLastLine = null
    this.stopping = false
    this.partial = ''
    this.printed = []
    this.named = null
    this.local.clear()
    this.sideTools.clear()
    this.cause = new CauseReader()
    this.lastOutput = Date.now()
    this.update({
      status: 'starting',
      command: 'Built-in static server',
      url: null,
      exitCode: null,
      lastLine: '',
      errorLine: '',
      slow: false,
      cameUp: false,
      attached: false,
    })
    const pending = (async () => {
      let server: StaticServer
      try {
        server = await StaticServer.start(root, {
          page,
          project,
          onChange: () => {
            if (run === this.run && !this.disposed) this.emit('staticChange')
          },
        })
      } catch (error) {
        if (run !== this.run || this.disposed) return
        const message = error instanceof Error ? error.message : String(error)
        this.write(`${ESC}[31mCouldn’t start the static server: ${message}${ESC}[0m\r\n`)
        this.update({
          status: 'exited',
          exitCode: null,
          lastLine: `Couldn’t start: ${message}`,
          errorLine: message,
        })
        return
      }
      if (run !== this.run || this.disposed) {
        await server.close().catch(() => undefined)
        return
      }
      this.staticServer = server
      const message = `Serving static files at ${server.url}`
      this.write(`\r\n${ESC}[2m${message}${ESC}[0m\r\n`)
      this.update({ status: 'running', url: server.url, lastLine: message })
    })().finally(() => {
      if (this.staticPending === pending) this.staticPending = null
    })
    this.staticPending = pending
    await pending
  }

  /**
   * There's nothing to start here, but this app runs already; null once it doesn't any more. The
   * look can take seconds: what it found counts only if it's `still` wanted, and never after that
   * of a look begun later, as the app may have ended in between.
   */
  async offerRunning(look: Promise<string | null>, still: () => boolean) {
    const looks = ++this.looks
    const url = await look
    if (looks !== this.looks || !still()) return
    if (this.state.status !== 'idle' || (this.state.alreadyRunning?.url ?? null) === url) return
    const alreadyRunning = url === null ? null : { url, canStop: false }
    this.update({ status: 'idle', alreadyRunning })
  }

  /**
   * Attaches to an already-running loopback dev server without spawning or owning a process.
   * Continuously health-polls the exact loopback host/port and optionally tails a log file.
   * `found`: one that was in the way of a start (`alreadyRunning`), not one the user set up.
   */
  async attach(url: string, logFile: string | null = null, found = false) {
    if (this.proc || this.staticServer || this.staticPending || this.disposed) return
    const checked = this.checkedUrl(url)
    if ('error' in checked) {
      this.fail(checked.error)
      return
    }
    const targetUrl = checked.url
    this.stopAttachTimers()
    const run = ++this.run
    this.fixedUrl = targetUrl
    this.pendingLastLine = null
    this.stopping = false
    this.partial = ''
    this.printed = []
    this.named = null
    this.local.clear()
    this.sideTools.clear()
    this.cause = new CauseReader()
    this.attachLogState = { ino: null, offset: 0, notice: null }
    this.update({
      status: 'starting',
      command: null,
      url: targetUrl,
      exitCode: null,
      lastLine: `Waiting for your app at ${targetUrl}…`,
      errorLine: '',
      slow: false,
      cameUp: false,
      attached: true,
    })
    if (this.slowTimer) clearTimeout(this.slowTimer)
    this.slowTimer = setTimeout(() => {
      if (run === this.run && this.state.status === 'starting' && !this.state.cameUp) {
        this.update({ slow: true })
      }
    }, SLOW_START_MS).unref()

    if (!logFile) {
      const note = found
        ? 'This app was started outside Gui, so its output shows where it was started.'
        : 'You run this dev server yourself. Set its log file to see its output here.'
      this.write(`\r\n${ESC}[2m${note}${ESC}[0m\r\n`)
    } else {
      const relative = !isAbsolute(logFile)
      const logPath = relative ? join(this.cwd, logFile) : logFile
      this.startAttachLogTail(logPath, relative, run)
    }

    void this.pollAttached(targetUrl, run)
  }

  /**
   * Runs a one-off command (e.g. `bun install`) in `cwd` while the dev server is stopped,
   * streaming into the same log. Resolves with its exit code; 'timeout' when it ran past
   * `timeoutMs` and was stopped; null if it couldn't start, was stopped, or was superseded.
   */
  async runTask(
    command: string,
    cwd: string,
    timeoutMs: number | null = null,
  ): Promise<number | 'timeout' | null> {
    if (
      this.proc ||
      this.staticServer ||
      this.staticPending ||
      this.disposed ||
      this.state.attached
    )
      return null
    const run = ++this.run
    const [env, dir] = await Promise.all([getShellEnv(), onMappedDrive(cwd)])
    if (run !== this.run) return null
    this.cause = new CauseReader()
    if (this.state.errorLine) this.update({ errorLine: '' })

    let proc: IPty
    try {
      proc = this.spawn(command, dir, env, run, true)
    } catch (error) {
      this.print(`Couldn’t run ${command}: ${error instanceof Error ? error.message : error}`)
      return null
    }
    let timedOut = false
    const timer =
      timeoutMs === null
        ? null
        : setTimeout(() => {
            timedOut = true
            void this.stop()
          }, timeoutMs)
    if (IS_WINDOWS) this.endWhenDone(proc)
    // The app starts right after its install: what finds its address is ready by then.
    expectListeners()
    return new Promise((resolve) => {
      this.onEnd(proc, ({ exitCode, signal }) => {
        if (timer) clearTimeout(timer)
        if (run !== this.run) return resolve(null)
        this.proc = null
        // Stopped for running too long, Gui says so in its own words (tab.ts).
        if (!timedOut) this.write(this.stopping ? STOPPED : exitedLine(exitCode))
        if (timedOut) return resolve('timeout')
        if (!signal && !this.stopping && exitCode !== 0)
          this.update({ errorLine: this.causeLine() })
        resolve(signal || this.stopping ? null : exitCode)
      })
    })
  }

  /** Why the last start or install failed, as usage data names it: nothing of what it printed. */
  failureCause(exitCode = this.state.exitCode): AppStartCause {
    return causeOfExit(exitCode, this.state.alreadyRunning ? 'already_running' : this.sign)
  }

  /** The server can't start (`message` says why): stopped, with the reason as its last line. */
  fail(message: string) {
    if (this.proc || this.staticServer || this.staticPending || this.disposed) return
    this.stopAttachTimers()
    this.run++
    this.write(`${ESC}[31m${message}${ESC}[0m\r\n`)
    this.sign = causeOfLine(message)
    this.pendingLastLine = null
    this.update({
      status: 'exited',
      url: null,
      exitCode: null,
      lastLine: message,
      errorLine: message,
      attached: false,
    })
  }

  /** Restarting: an exit (a crash) is over, though nothing is running yet. */
  clearExit() {
    if (
      this.proc ||
      this.staticServer ||
      this.staticPending ||
      this.disposed ||
      this.state.status !== 'exited'
    )
      return
    this.update({ status: 'idle', url: null, exitCode: null, attached: false })
  }

  /** A message from Gui itself, shown in the log and as the status line. */
  print(message: string) {
    this.write(`${ESC}[33m${message}${ESC}[0m\r\n`)
    // Output coalesced before it must not replace it; Gui's word is the cause from here on.
    this.pendingLastLine = null
    this.update({ lastLine: message, errorLine: '' })
  }

  /**
   * Asks the server and everything it started to stop, and kills what's left after a grace
   * period. Resolves once they're all gone. The package manager the PTY runs often exits on
   * SIGTERM first while the server it started lingers, so this follows every group, not it.
   */
  stop(): Promise<void> {
    if (this.staticPending) {
      const pending = this.staticPending
      this.run++
      this.stopping = true
      return pending.then(async () => {
        const server = this.staticServer
        this.staticServer = null
        if (server) await server.close().catch(() => undefined)
        if (this.disposed) return
        this.write(STOPPED)
        this.update({ status: 'idle', url: null, exitCode: null })
      })
    }
    if (this.staticServer) {
      const server = this.staticServer
      this.staticServer = null
      this.run++
      this.stopping = true
      return server.close().then(() => {
        if (this.disposed) return
        this.write(STOPPED)
        this.update({ status: 'idle', url: null, exitCode: null })
      })
    }
    const proc = this.proc
    if (!proc) {
      if (this.state.attached) this.detach()
      // Its command has ended, and what was in its way is still being looked at.
      else if (this.state.status === 'starting') {
        this.run++
        this.update({ status: 'idle', url: null, exitCode: null })
      }
      return Promise.resolve()
    }
    this.stopping = true
    return endProcessGroups([proc], 'SIGTERM', STOP_GRACE_MS).then((gone) => {
      // node-pty waits a second for more output first, which a stopped server's log leaves out.
      if (gone) this.end(proc, { exitCode: 0 })
    })
  }

  /** Calls `handler` once when `proc` ends: on its exit, or as soon as `stop` knows it's gone. */
  private onEnd(proc: IPty, handler: (exit: PtyExit) => void) {
    const handlers = this.endings.get(proc)
    if (handlers) return void handlers.push(handler)
    this.endings.set(proc, [handler])
    proc.onExit((exit) => this.end(proc, exit))
  }

  private end(proc: IPty, exit: PtyExit) {
    const handlers = this.endings.get(proc) ?? []
    this.endings.delete(proc)
    for (const handler of handlers) handler(exit)
  }

  /**
   * Windows: ends a one-off command that worked as soon as it says so (`DONE_TITLE`), a second
   * before node-pty does. The title comes after everything the command printed. One that
   * failed sets none, and node-pty tells its exit, as it does for one that can't say so.
   */
  private endWhenDone(proc: IPty) {
    let tail = ''
    proc.onData((chunk) => {
      tail += chunk
      const done = DONE.test(tail)
      tail = tail.slice(-DONE_TITLE.length - 2)
      if (done && !this.stopping) this.end(proc, { exitCode: 0 })
    })
  }

  /** Stops whatever is running and resolves once it and everything it started have exited. */
  async stopAndWait() {
    if (this.staticServer || this.staticPending) {
      await this.stop()
      return
    }
    if (!this.proc) {
      await this.stop()
      return
    }
    const exited = this.exited
    await Promise.all([this.stop(), exited])
  }

  /** Stops attached health polling and log tailing without signaling any external process. */
  private detach() {
    this.run++
    this.stopAttachTimers()
    if (this.slowTimer) {
      clearTimeout(this.slowTimer)
      this.slowTimer = null
    }
    this.pendingLastLine = null
    this.write(`\r\n${ESC}[2mDisconnected${ESC}[0m\r\n`)
    this.update({
      status: 'idle',
      attached: false,
      url: null,
      exitCode: null,
      lastLine: '',
      errorLine: '',
    })
  }

  private stopAttachTimers() {
    this.wakeAttach()
    this.wakeAttach = () => {}
    if (this.attachLogTimer) {
      clearTimeout(this.attachLogTimer)
      this.attachLogTimer = null
    }
  }

  resize(cols: number, rows: number) {
    if (cols < 2 || rows < 2) return
    this.size = { cols, rows }
    try {
      this.proc?.resize(cols, rows)
    } catch {
      // The process exited and onExit hasn't fired yet.
    }
  }

  /**
   * Kills the server and everything it started. Settles once they've exited, so the project
   * isn't opened again while they still run.
   */
  dispose(): Promise<void> {
    if (this.ended) return this.ended
    this.disposed = true
    this.run++
    this.wakeFind()
    this.stopAttachTimers()
    this.output.dispose()
    if (this.lastLineTimer) clearTimeout(this.lastLineTimer)
    if (this.slowTimer) clearTimeout(this.slowTimer)
    const staticServer = this.staticServer
    const staticPending = this.staticPending
    this.staticServer = null
    this.staticPending = null
    this.ended = Promise.all([
      endProcessGroups(this.proc ? [this.proc] : [], 'SIGKILL', 0),
      staticServer ? staticServer.close().catch(() => undefined) : Promise.resolve(),
      staticPending ? staticPending.catch(() => undefined) : Promise.resolve(),
    ]).then(() => undefined)
    this.proc = null
    this.removeAllListeners()
    return this.ended
  }

  /** Runs `command` in the user's login shell on a fresh PTY; throws if it can't start. */
  private spawn(
    command: string,
    cwd: string,
    env: NodeJS.ProcessEnv,
    run: number,
    task: boolean,
    extra: Record<string, string | undefined> = {},
  ) {
    this.stopping = false
    this.task = task
    this.partial = ''
    this.sign = null
    this.write(`\r\n${ESC}[2m$ ${command}${ESC}[0m\r\n`)
    // `call`, since without it a launcher with a line after its program (`@endlocal`, `echo`,
    // `goto :eof`) ends with 0 even when the program failed.
    const line =
      task && IS_WINDOWS && PLAIN_COMMAND.test(command)
        ? `call ${command} && title ${DONE_TITLE}`
        : command
    const shell = wslFolder(cwd)
      ? wslShell(command)
      : commandShell(env, line, { dir: this.pathFirst, path: loginShellPath(env) })
    const proc = spawnPty(shell.file, shell.args, {
      name: 'xterm-256color',
      cols: this.size.cols,
      rows: this.size.rows,
      cwd,
      // Turborepo streams its tasks' output rather than drawing its full-screen UI, so the
      // logs read as lines (addresses, errors) like any other dev server's.
      env,
      extra: {
        FORCE_COLOR: '1',
        TERM: 'xterm-256color',
        TURBO_UI: '0',
        // `dotnet watch` doesn't know BROWSER, and would open the app in the user's own.
        DOTNET_WATCH_SUPPRESS_LAUNCH_BROWSER: '1',
        ...shell.env,
        ...extra,
      },
      browser: 'none',
      questions: 'none',
    })
    this.proc = proc
    // Registered before the caller's exit handler, which has run by the time this settles.
    this.exited = new Promise((resolve) => this.onEnd(proc, () => resolve()))
    proc.onData((chunk) => {
      if (run === this.run) this.onData(chunk)
    })
    return proc
  }

  private onData(chunk: string) {
    // Asked to stop, what it prints on the way out is noise, often in red (bun's "script
    // "dev" exited with code 143"): the log ends at STOPPED instead.
    if (this.stopping) return
    this.write(chunk)
    const parts = (this.partial + chunk).split(/\r\n|\n|\r/)
    this.partial = (parts.pop() ?? '').slice(-8000)
    const lines = parts.map((line) => stripAnsi(line).replace(SPINNER, '').trim()).filter(Boolean)
    for (const line of lines) {
      this.sign ??= causeOfLine(line)
      this.cause.read(line)
    }
    // Install output isn't a problem with the app.
    if (!this.task) {
      for (const line of lines) {
        this.refusal.read(line)
        this.otherSystem ||= isForOtherSystem(line)
        this.emit('line', line)
      }
    }
    const last = lines.at(-1)
    if (last) this.setLastLine(last)

    if (this.later) {
      for (const line of lines) {
        if (BESIDE_THE_APP.test(line)) continue
        for (const match of line.matchAll(LOCAL_URL)) {
          const url = normalizeUrl(match[0])
          const label = line.slice(0, match.index)
          if (url && !SIDE_TOOL_LABEL.test(label)) this.noteLater(url, LOCAL_LABEL.test(label))
        }
      }
    }
    if (this.state.status !== 'starting' || this.fixedUrl) return
    // Output almost always comes before or with the port: after a quiet spell, when the
    // looking has slowed down, look at once.
    const now = Date.now()
    if (now - this.lastOutput >= RECENT_OUTPUT_MS) this.wakeFind()
    this.lastOutput = now
    for (const line of lines) {
      for (const match of line.matchAll(LOCAL_URL)) {
        const url = normalizeUrl(match[0])
        const label = line.slice(0, match.index)
        if (url && this.local.size < MAX_PRINTED && LOCAL_LABEL.test(label)) {
          this.local.add(url)
        }
        if (!url || this.printed.includes(url) || this.printed.length >= MAX_PRINTED) continue
        const port = portOf(url)
        if (SIDE_TOOL_LABEL.test(label) && !this.printed.some((known) => portOf(known) === port)) {
          this.sideTools.add(port)
        }
        this.printed.push(url)
        this.wakeFind()
        // The first address it printed, until the app is found: what "nothing answers at"
        // messages name.
        if (!this.state.url) this.update({ url })
      }
      if (this.names && !BESIDE_THE_APP.test(line)) {
        const found = namedPrint(line)
        if (!found) continue
        // Vite's Local banner on the app's name is often :5173 (assets, not the site). APP_URL
        // a moment later takes its place, until the user has been asked.
        if (!this.named) this.named = { ...found, since: now, said: 'nothing' }
        else if (this.named.said === 'nothing' && betterNamed(this.named, found)) {
          this.named = { ...this.named, url: found.url, kind: found.kind }
        }
      }
    }
  }

  /**
   * An address with a name of its own that this run printed (`named`): the app's once the user has
   * said so. Asked only while the server has had no page itself for a moment, as Vite behind
   * Laravel hasn't, and once that's `known`. True while it isn't settled, so nothing else is
   * picked meanwhile.
   */
  private namedWaits(run: number, known: boolean): boolean {
    const { named, names } = this
    if (!named || !names || named.said === 'no') return false
    if (named.said === 'asked') return true
    const waited = Date.now() - named.since
    // The user's yes is to the name at any port, so also to that of Vite's own files: the app's
    // address, which comes a moment after, goes first.
    const sure = names.own(named.url) && (named.kind === 'app' || waited >= APP_URL_MS)
    if (!sure && (!known || waited < SETTLE_MS)) return true
    named.said = 'asked'
    void names.ask(named.url).then((own) => {
      if (!this.looking(run) || this.named !== named) return
      named.said = 'no'
      if (own) {
        this.fixedUrl = named.url
        this.update({ url: named.url })
        void this.waitForNamed(named.url, run, true)
      }
      this.wakeFind()
    })
    return true
  }

  /**
   * The app at a name of its own, which another program answers for: Herd's or DDEV's proxy, not
   * this run's, so whose port it is says nothing. What counts instead is the user's yes for
   * exactly this name, that the name leads to this computer, and that something answers for it
   * there. A page is the app at once; anything else once it's had a moment, and a proxy that says
   * the app behind it isn't up only after longer, as the command may still be starting it.
   * `printed`: by the command, which leaves out a Next.js app's own path here too.
   */
  private async waitForNamed(url: string, run: number, printed = false) {
    const { pathname, search } = new URL(url)
    const live = () => this.looking(run)
    /** What a Next.js app has at the path in its config, once `/` turned out to have no page */
    let base: { path: string | null; kind: PageKind | null } | null = null
    const started = Date.now()
    let noted = false
    while (live()) {
      const at = await this.names?.at(url)
      const host = at && 'host' in at ? at.host : null
      const open = host !== null && (await portOpen(host, portOf(url)))
      const answer = open ? await probeAnswer(url, host, pathname + search) : null
      if (!live()) return
      const waited = Date.now() - started
      const behind = answer?.status === 502 || answer?.status === 503 || answer?.status === 504
      const enough = behind ? OWNERSHIP_GRACE_MS : SETTLE_MS
      if (answer && host !== null) {
        const { kind } = answer
        // Slow, `/` may have no page either: Next.js takes long to say so at first.
        const lost = kind === 'error-page' || kind === 'not-found' || kind === 'slow'
        if (printed && pathname === '/' && lost && !behind && !base) {
          const asked = { path: await nextBasePath(this.cwd), kind: null as PageKind | null }
          if (!live()) return
          base = asked
          if (asked.path) {
            void probePage(url, host, asked.path, undefined, SLOW_START_MS).then((there) => {
              asked.kind = there
            })
          }
        }
        const shown = base?.path && base.kind === 'page' ? new URL(base.path, url).href : url
        const page = kind === 'page' || shown !== url
        const asking = !!base?.path && !base.kind
        const waits = kind === 'socket' || waited <= enough || asking
        if (page || !waits) {
          this.gotPage = page
          this.update({ status: 'running', url: shown })
          return
        }
      }
      if (at && 'refused' in at && waited > SETTLE_MS && !noted) {
        noted = true
        this.update({ lastLine: at.refused })
      }
      await new Promise((resolve) => setTimeout(resolve, 400))
    }
  }

  private noteLater(url: string, banner: boolean) {
    const { later } = this
    const port = portOf(url)
    const known = later?.get(port)
    if (!later || later.size >= MAX_PRINTED || (known && (known.banner || !banner))) return
    later.set(port, { url, banner, next: 0, gap: LATER_TRY_MS })
    this.wakeFind()
  }

  /**
   * What was opened may not be the app: the 404 of the Vite behind Rails, an API's JSON or its
   * "API is running", Prisma Studio. The front end may only be slower, so for a while the addresses
   * the server prints are asked too, and the first page of its own is shown instead: once, and only
   * if nobody has done anything yet (`untouched`). Nobody reads a 404. Anything else may be what
   * they came to see, so that makes way only for a front end's own banner (`standsIn`); a page
   * that is one stays, whatever else comes up.
   * A port that wasn't printed may be a debugger's, and isn't looked for.
   */
  private async findPage(run: number, shown: string) {
    const page = this.gotPage
    const until = Date.now() + SLOW_START_MS
    const status = () =>
      run === this.run && this.proc && !this.stopping && Date.now() < until
        ? (this.untouched?.() ?? null)
        : null
    const later: typeof this.later = new Map()
    this.later = later
    for (const url of this.printed) this.noteLater(url, this.local.has(url))
    while (status() !== null) {
      for (const [port, found] of later) {
        if (port === portOf(shown) || Date.now() < found.next || (page && !found.banner)) continue
        if (!(await anyLoopbackOpen(port))) continue
        // Most often it's a second app of the project's: that isn't even asked.
        if (page && !(await this.standsIn(shown, page))) {
          if (this.later === later) this.later = null
          return
        }
        // Ever more rarely: each look at whose port it is starts programs.
        found.next = Date.now() + found.gap
        found.gap *= 2
        const url = await this.pinnedUrl(found.url, port, this.proc?.pid)
        if ((await this.ownAnswer(url, probePage)) !== 'page') continue
        const other = status() === 200 && found.banner && (await this.standsIn(shown, page))
        if (status() !== (other ? 200 : 404) || (page && !other)) continue
        this.later = null
        this.gotPage = true
        return this.update({ url })
      }
      await this.nap(LATER_TRY_MS)
    }
    if (this.later === later) this.later = null
  }

  /** Whether what's shown is a tool's page, or an API's: no page, or a `page` of only words. */
  private async standsIn(shown: string, page: boolean) {
    if (this.sideTools.has(portOf(shown))) return true
    if (page) return this.ownAnswer(shown, onlyWords)
    return (await this.ownAnswer(shown, probePage)) === 'other'
  }

  /** What answers at `url`, if that's a port of this server's own. */
  private async ownAnswer<T>(
    url: string,
    ask: (url: string, host: string, path: string) => Promise<T>,
  ) {
    const pid = this.proc?.pid
    const own = pid && (await listenersOf(pid))?.find((l) => l.port === portOf(url))
    if (!own) return null
    const { hostname, pathname, search } = new URL(url)
    const host = /^[\d.]+$|^\[/.test(hostname) ? hostname : loopbackFor(own.host)
    return ask(url, host, pathname + search)
  }

  /** Whether `run` is still starting: its command runs, and its app hasn't been found. */
  private looking(run: number) {
    return run === this.run && this.state.status === 'starting' && this.proc !== null
  }

  /**
   * Finds the app while the server starts: the addresses it printed, and every port it (or
   * anything it started) listens on, so a server that only says "listening on port 3000",
   * or prints nothing, is found too. With several, the one serving a web page wins over an
   * API's (see `pickAddress`).
   */
  private async findApp(run: number) {
    const started = Date.now()
    const live = () => this.looking(run)
    const candidates = new Map<number, AddressCandidate>()
    /** How and when each port was last asked what it serves, and whether that's still in flight */
    const probes = new Map<
      number,
      { asks: string; at: number; busy: boolean; own: boolean; late: boolean }
    >()
    /** The ports asked at the path they printed too, once each: there's no page at `/`. */
    const paths = new Map<number, { asks: string }>()
    /** Ports no address was printed of and that don't speak http: whether there's a page over https */
    const secure = new Map<number, boolean>()
    const askSecure = (port: number, host: string) => {
      if (secure.has(port)) return
      secure.set(port, false)
      void probePage(`https://localhost:${port}/`, host).then((kind) => {
        if (kind !== 'page' || !secure.has(port)) return
        secure.set(port, true)
        this.wakeFind()
      })
    }
    /** The page of a Next.js app that has only an error at `/`, where its config says it is */
    const base = new NextBasePath(this.cwd, live, (port, page) => {
      const current = candidates.get(port)
      if (page && current) current.kind = 'page'
      this.wakeFind()
    })
    /** Next.js on a host with a name of its own (`next dev -H myapp.test`) prints only that. */
    const named = (port: number) => this.named !== null && portOf(this.named.url) === port
    /**
     * Next.js takes long to answer at first, also that it has no page: its path is asked meanwhile,
     * or `/` would be taken for a page that's only slow.
     */
    const askBase = (port: number, host: string) => {
      const found = candidates.get(port)
      const undecided = !found?.kind || found.kind === 'slow'
      if (!found || !undecided || ownPath(found.url, this.printed, this.local)) return
      if (named(port) || this.local.has(found.url)) void base.ask(found.url, host)
    }
    const askPath = (port: number, host: string) => {
      const url = candidates.get(port)?.url
      const own = () => url && ownPath(url, this.printed, this.local)
      const path = own()
      if (url && !path && (named(port) || this.local.has(url))) void base.ask(url, host)
      if (!url || !path) return
      const asks = `${probeKey(url, host)} ${path}`
      if (paths.get(port)?.asks === asks) return
      const ask = { asks }
      paths.set(port, ask)
      void probePage(url, host, path).then((kind) => {
        const current = candidates.get(port)
        // Only a page changes anything: until then the port counts as what `/` answered.
        if (kind !== 'page' || !current || paths.get(port) !== ask || own() !== path) return
        current.kind = kind
        this.wakeFind()
      })
    }
    /** The processes of this server's that have listened on a port */
    const ours = new Set<number>()
    /** Where to ask what listens on each port that more than one program can have on a Mac */
    const hosts = new Map<number, string>()
    const hostOf = (own: PortListener) => {
      if (!own.six) return loopbackFor(own.host)
      const host = hosts.get(own.port) ?? loopbackFor(own.host)
      if (!hosts.has(own.port)) {
        hosts.set(own.port, host)
        // Asked meanwhile where it usually is: hardly ever is anyone else there.
        void listenersOn(own.port).then((all) => {
          const others = all?.filter((l) => !ours.has(l.pid)) ?? []
          hosts.set(own.port, loopbackBeside(own, others))
          if (hosts.get(own.port) !== host) this.wakeFind()
        })
      }
      return host
    }
    /**
     * Printed ports that answer with a page and are a container's this command runs (`docker
     * compose up`): as good as its own. Docker opens a port before anything answers there, so
     * only a page counts, and each is asked again, more and more rarely.
     */
    const contained = new Set<number>()
    const containers = new Map<number, { ours: boolean; next: number; gap: number }>()
    const askContainer = async (port: number, url: string, pid: number) => {
      const { ours, next, gap } = containers.get(port) ?? { ours: false, next: 0, gap: 400 }
      if (Date.now() < next) return
      containers.set(port, { ours, next: Number.POSITIVE_INFINITY, gap })
      const open = await anyLoopbackOpen(port)
      const own = open && (ours || (await isOwnContainer(port, pid, this.cwd, getShellEnv)))
      if (own && (await probePage(url, '127.0.0.1')) === 'page') {
        contained.add(port)
        this.wakeFind()
      } else if (open) {
        const longer = own ? Math.min(gap * 2, 2000) : gap * 2
        containers.set(port, { ours: own, next: Date.now() + gap, gap: longer })
      } else containers.delete(port)
    }
    /** The look that says whether the address foretold is the app's */
    let foretold: object | null = null
    /**
     * The first address printed that's still making its first answer (a page that reads a
     * database first): a page there would be the app, so the preview may ask for it meanwhile
     * (`likely`). Once a run, and only at a port of the server's own.
     */
    const foretell = async () => {
      const [first] = [...candidates.values()]
        .filter(({ port, kind, printed }) => {
          const probe = probes.get(port)
          return printed !== null && kind === null && probe?.late && probe.own
        })
        .sort((a, b) => (a.printed ?? 0) - (b.printed ?? 0))
      if (!first || foretold) return
      const probe = probes.get(first.port)
      foretold = probe ?? null
      const url = await this.pinnedUrl(first.url, first.port, this.proc?.pid)
      if (live() && probe?.busy && probes.get(first.port) === probe) this.emit('likely', url)
    }
    /** Nothing it listens on could be a web page: no port yet, or only one for websockets. */
    const nothingToAsk = () => [...candidates.values()].every(({ kind }) => kind === 'socket')
    let noted = false
    while (live()) {
      // The app is at a name of its own (`namedWaits`), which is waited for instead.
      if (this.fixedUrl) return
      const pid = this.proc?.pid
      const listeners = pid ? await listenersOf(pid) : null
      if (!live()) return
      for (const listener of listeners ?? []) ours.add(listener.pid)
      const now = Date.now()
      const elapsed = now - started
      const seen = new Map<number, { url: string; printed: number | null; host: string }>()
      for (const [index, url] of this.printed.entries()) {
        const port = portOf(url)
        if (seen.has(port)) continue
        const own = listeners?.find((l) => l.port === port)
        // Ours, or (after a while, or without lsof) anything answering there.
        const trusted = listeners === null || elapsed > OWNERSHIP_GRACE_MS || contained.has(port)
        if (own) seen.set(port, { url, printed: index, host: hostOf(own) })
        else if (trusted && (await anyLoopbackOpen(port))) {
          seen.set(port, { url, printed: index, host: '127.0.0.1' })
        } else if (!trusted && pid && listeners?.length === 0) void askContainer(port, url, pid)
      }
      for (const listener of listeners ?? []) {
        if (seen.has(listener.port)) continue
        const url = `${secure.get(listener.port) ? 'https' : 'http'}://localhost:${listener.port}/`
        seen.set(listener.port, { url, printed: null, host: hostOf(listener) })
      }
      if (!live()) return

      for (const port of candidates.keys()) {
        if (seen.has(port)) continue
        // Its server restarts, and may yet finish what it was asked.
        if (foretold && foretold === probes.get(port)) this.emit('likely', null)
        candidates.delete(port)
        probes.delete(port)
        paths.delete(port)
        secure.delete(port)
        base.forget(port)
      }
      for (const [port, found] of seen) {
        const known = candidates.get(port)
        const asks = probeKey(found.url, found.host)
        const last = probes.get(port)
        // A port is often seen listening a moment before its address is printed. What it
        // answered, or is about to, still counts if the printed address would be asked the
        // same way; any other address is asked itself, at once.
        const same = last?.asks === asks
        const kind = (same && known?.kind) || null
        candidates.set(port, { ...found, port, kind, since: known?.since ?? now })
        if (kind === 'error-page' || kind === 'not-found') askPath(port, found.host)
        // Late before its address was printed, or once more
        if (same && (last.late || kind === 'slow')) askBase(port, found.host)
        const again = kind === 'starting' ? REPROBE_STARTING_MS : REPROBE_MS
        if (kind === 'page' || (same && (last.busy || now - last.at < again))) continue
        const own = listeners?.some((l) => l.port === port) ?? false
        if (foretold && foretold === last && !same) this.emit('likely', null)
        const probe = { asks, at: now, busy: true, own, late: false }
        probes.set(port, probe)
        const late = () => {
          probe.late = true
          if (probes.get(port) === probe) askBase(port, found.host)
          void foretell()
        }
        void probePage(found.url, found.host, '/', late).then((kind: PageKind) => {
          // The port closed since, or another address is asked there now.
          if (probes.get(port) !== probe) return
          probe.at = Date.now()
          probe.busy = false
          const current = candidates.get(port)
          // Its path turned out to be a page while `/` was asked again.
          if (current?.kind === 'page') return
          if (current) current.kind = kind
          if (kind === 'page') this.wakeFind()
          if (kind === 'error-page' || kind === 'not-found') askPath(port, found.host)
          if (kind === 'other' && found.printed === null) askSecure(port, found.host)
          if (foretold === probe && kind !== 'page' && kind !== 'slow') this.emit('likely', null)
        })
      }

      const chosen = pickAddress([...candidates.values()], Date.now(), this.printed.length > 0)
      const host = (chosen && seen.get(chosen.port)?.host) ?? ''
      const page = chosen?.kind === 'page'
      // What's no page waits while one may still come at the app's own path (`base`), and while a
      // name it printed may be the app (`namedWaits`). The two run side by side, and nobody is
      // asked about the name before it's known what the server has itself.
      const atPath = chosen !== null && !page && base.asking(chosen.url, host)
      const known = !atPath && (chosen ? chosen.kind !== null : nothingToAsk())
      const named = !page && chosen?.kind !== 'slow' && this.namedWaits(run, known)
      if (chosen && !atPath && !named) {
        const url = await this.pinnedUrl(base.at(chosen.url, host), chosen.port, pid)
        this.gotPage = chosen.kind === 'page'
        if (!live()) return
        this.update({ status: 'running', url })
        // A page that's only slow is the app's.
        if (chosen.kind !== 'slow') void this.findPage(run, url)
        return
      }
      // An address printed after its port was asked.
      void foretell()
      if (!noted && this.printed[0] && candidates.size === 0 && elapsed > PROBE_TIMEOUT_MS) {
        noted = true
        this.update({ lastLine: `No response from ${this.printed[0]} yet. Check the logs.` })
      }
      const wait = findInterval(elapsed, now - this.lastOutput, candidates.size > 0)
      // An address printed or a page found goes on at once, not a whole interval later; so
      // does the end of the run, which leaves no timer behind.
      await this.nap(wait)
    }
  }

  /** Waits `ms`, or until `wakeFind`. */
  private nap(ms: number) {
    return new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms)
      this.wakeFind = () => {
        clearTimeout(timer)
        resolve()
      }
    })
  }

  /**
   * Another project's server can hold the same port on the other address family
   * (e.g. [::1]:3000 vs 0.0.0.0:3000), and `localhost` may resolve to it: then the
   * address names the loopback host our listener answers at instead.
   */
  private async pinnedUrl(url: string, port: number, pid: number | undefined) {
    const parsed = new URL(url)
    if (!pid || parsed.hostname !== 'localhost') return url
    const listeners = await listenersOn(port, { contested: true })
    if (!listeners) return url
    const groups = await processGroups([...new Set(listeners.map((l) => l.pid))])
    const ours = listeners.find((l) => groups.get(l.pid) === pid)
    const others = listeners.filter((l) => groups.get(l.pid) !== pid)
    if (!ours || others.length === 0) return url
    parsed.hostname = loopbackBeside(ours, others)
    return parsed.toString()
  }

  /** What a failed run says went wrong (`DevServerState.errorLine`), cut short. */
  private causeLine() {
    return this.cause.line.slice(0, 300)
  }

  /** Chatty servers print constantly; coalesce status-line updates. */
  private setLastLine(line: string) {
    this.pendingLastLine = line.slice(0, 300)
    this.lastLineTimer ??= setTimeout(() => {
      this.lastLineTimer = null
      if (this.pendingLastLine !== null && this.pendingLastLine !== this.state.lastLine) {
        this.update({ lastLine: this.pendingLastLine })
      }
      this.pendingLastLine = null
    }, 100)
  }

  /** For an Expo server whose port is known: running once it says so, and for this project. */
  private async waitForExpo(url: string, port: number, run: number) {
    const started = Date.now()
    const live = () => this.looking(run)
    while (live()) {
      // One of ours there that names the project some other way is this project's too.
      const late = Date.now() - started > OWNERSHIP_GRACE_MS
      const ours = late && (await this.ownListenerUrl(new URL(url), port)) !== null
      if (await expoServerAt(port, ours ? undefined : this.cwd)) {
        if (live()) this.update({ status: 'running', url })
        return
      }
      await new Promise((resolve) => setTimeout(resolve, 400))
    }
  }

  /** For an address set in Gui: running once something of ours answers there. */
  private async waitUntilReachable(url: string, run: number) {
    const parsed = new URL(url)
    const port = portOf(url)
    const started = Date.now()
    const live = () => this.looking(run)
    while (live() && Date.now() - started < PROBE_TIMEOUT_MS) {
      let ready = await this.ownListenerUrl(parsed, port)
      if (!ready && Date.now() - started > OWNERSHIP_GRACE_MS && (await anyLoopbackOpen(port))) {
        ready = url
      }
      if (ready) {
        if (live()) this.update({ status: 'running', url: ready })
        return
      }
      await new Promise((resolve) => setTimeout(resolve, 400))
    }
    if (live()) {
      // Forget the URL so a later one in the output can still be picked up.
      this.update({ url: null, lastLine: `No response from ${url} yet. Check the logs.` })
    }
  }

  /**
   * Another project's server can hold the same port on the other address family
   * (e.g. [::1]:3000 vs 0.0.0.0:3000), and `localhost` may resolve to it. Only
   * trust listeners in our process group, and pin the loopback host on conflict.
   */
  private async ownListenerUrl(url: URL, port: number): Promise<string | null> {
    const pid = this.proc?.pid
    const listeners = await listenersOn(port)
    if (!pid || listeners === null) return (await anyLoopbackOpen(port)) ? url.toString() : null
    const groups = await processGroups([...new Set(listeners.map((l) => l.pid))])
    const ours = listeners.find((l) => groups.get(l.pid) === pid)
    if (!ours) return null
    const others = listeners.filter((l) => groups.get(l.pid) !== pid)
    if (url.hostname !== 'localhost' || others.length === 0) return url.toString()
    const pinned = new URL(url)
    pinned.hostname = loopbackBeside(ours, others)
    return pinned.toString()
  }

  private write(chunk: string) {
    this.output.append(chunk)
  }

  private update(patch: Partial<DevServerState>) {
    // Only a server that's still starting can be slow to start.
    const slow =
      (patch.status ?? this.state.status) === 'starting' && (patch.slow ?? this.state.slow)
    const wasStarting = this.state.status === 'starting'
    const cameUp = patch.status === 'running' || (patch.cameUp ?? this.state.cameUp)
    // Found by a run that ended for it: whatever comes after is about something else.
    const alreadyRunning = patch.status ? (patch.alreadyRunning ?? null) : this.state.alreadyRunning
    this.state = { ...this.state, ...patch, slow, cameUp, alreadyRunning }
    // It exited or was found: `findApp` has nothing left to wait for.
    if (wasStarting && this.state.status !== 'starting') this.wakeFind()
    this.emit('change', this.state)
  }

  private async pollAttached(url: string, run: number) {
    const live = () => run === this.run && !this.disposed && this.state.attached
    while (live()) {
      // A name is looked up each time: it may lead somewhere else by now.
      const at = nameIn(url) ? await this.names?.at(url) : null
      const reachable =
        at && 'host' in at ? await portOpen(at.host, portOf(url)) : await probeAttachedUrl(url)
      const why = at && 'refused' in at ? at.refused : ''
      if (!live()) return
      if (reachable && this.state.status !== 'running') {
        this.update({
          status: 'running',
          url,
          attached: true,
          cameUp: true,
          errorLine: '',
          lastLine: '',
        })
      } else if (!reachable && this.state.status === 'running') {
        this.update({
          status: 'starting',
          url,
          attached: true,
          cameUp: true,
          errorLine: why,
          lastLine: why || `Waiting for your app at ${url}…`,
        })
      } else if (!reachable && why !== this.state.errorLine) {
        this.update({ errorLine: why, lastLine: why || `Waiting for your app at ${url}…` })
      }
      const wait =
        this.state.status === 'running' ? ATTACH_POLL_RUNNING_MS : ATTACH_POLL_STARTING_MS
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, wait)
        timer.unref()
        this.wakeAttach = () => {
          clearTimeout(timer)
          resolve()
        }
      })
    }
  }

  private startAttachLogTail(logPath: string, relative: boolean, run: number) {
    const tick = async () => {
      if (run !== this.run || this.disposed || !this.state.attached) return
      await this.readAttachLogChunk(logPath, relative, run)
      if (run !== this.run || this.disposed || !this.state.attached) return
      this.attachLogTimer = setTimeout(() => void tick(), ATTACH_LOG_POLL_MS)
      this.attachLogTimer.unref()
    }
    void tick()
  }

  private noteAttachLog(message: string) {
    if (this.attachLogState.notice === message) return
    this.attachLogState.notice = message
    this.write(`\r\n${ESC}[2m${message}${ESC}[0m\r\n`)
  }

  private async readAttachLogChunk(logPath: string, relative: boolean, run: number) {
    const live = () => run === this.run && !this.disposed && this.state.attached
    let handle: Awaited<ReturnType<typeof open>> | null = null
    try {
      const realLogPath = await realpath(logPath)
      if (!live()) return
      if (relative && (await realRelative(this.cwd, realLogPath)) === null) {
        if (!live()) return
        this.noteAttachLog(`Log file isn’t in this project: ${logPath}`)
        this.attachLogState.ino = null
        this.attachLogState.offset = 0
        return
      }
      const safe = await assertSafeLogPath(realLogPath, logPath).then(
        () => true,
        () => false,
      )
      if (!live()) return
      if (!safe) {
        this.noteAttachLog(`Log path can’t be read: ${logPath}`)
        this.attachLogState.ino = null
        this.attachLogState.offset = 0
        return
      }
      const flags =
        fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0) | (fsConstants.O_NOFOLLOW ?? 0)
      handle = await open(realLogPath, flags)
      if (!live()) return
      const info = await handle.stat()
      if (!live()) return
      // The path may have been swapped since it was checked: read only the file that was.
      const [realNow, checked] = await Promise.all([realpath(logPath), stat(realLogPath)])
      if (!live()) return
      if (realNow !== realLogPath || checked.ino !== info.ino) return
      if (!info.isFile()) {
        this.noteAttachLog(`Log path isn’t a regular file: ${logPath}`)
        return
      }
      this.attachLogState.notice = null
      const firstSeen = this.attachLogState.ino === null
      const rotated = !firstSeen && this.attachLogState.ino !== info.ino
      const truncated = info.size < this.attachLogState.offset
      if (firstSeen || rotated || truncated) {
        this.attachLogState.ino = info.ino
        this.attachLogState.offset = Math.max(0, info.size - ATTACH_LOG_TAIL_BYTES)
        this.partial = ''
      }
      if (info.size === this.attachLogState.offset) return
      const jumped = info.size - this.attachLogState.offset > ATTACH_LOG_TAIL_BYTES
      const startOffset = jumped ? info.size - ATTACH_LOG_TAIL_BYTES : this.attachLogState.offset
      const toRead = Math.min(info.size - startOffset, ATTACH_LOG_TAIL_BYTES)
      if (jumped) this.partial = ''
      const buffer = Buffer.allocUnsafe(toRead)
      const { bytesRead } = await handle.read(buffer, 0, toRead, startOffset)
      if (!live() || bytesRead === 0) return
      this.attachLogState.offset = startOffset + bytesRead
      let text = buffer.subarray(0, bytesRead).toString('utf8')
      // When starting mid-file on a bounded tail, drop the first partial line.
      if ((firstSeen || rotated || truncated || jumped) && startOffset > 0) {
        const nl = text.indexOf('\n')
        if (nl >= 0) text = text.slice(nl + 1)
      }
      const normalized = text.replace(/\r?\n/g, '\r\n')
      this.write(normalized)
      const parts = (this.partial + normalized).split(/\r\n|\n|\r/)
      this.partial = (parts.pop() ?? '').slice(-8000)
      for (const raw of parts) {
        const line = stripAnsi(raw).trim()
        if (line) this.emit('line', line)
      }
    } catch (error) {
      if (!live()) return
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') {
        this.noteAttachLog(`Log file not found yet: ${logPath}. Waiting for it…`)
      } else {
        this.noteAttachLog(`Couldn’t read log file ${logPath}: ${code ?? String(error)}`)
      }
      this.attachLogState.ino = null
      this.attachLogState.offset = 0
    } finally {
      await handle?.close().catch(() => undefined)
    }
  }
}

/**
 * Probes an attached loopback URL over TCP without assuming child PID ownership.
 * `localhost` probes dual-stack; explicit IPv4/IPv6 probes that exact family.
 */
export async function probeAttachedUrl(url: string): Promise<boolean> {
  try {
    const parsed = new URL(url)
    const port = portOf(url)
    if (
      parsed.hostname === 'localhost' ||
      parsed.hostname === '0.0.0.0' ||
      parsed.hostname.endsWith('.localhost')
    ) {
      return anyLoopbackOpen(port)
    }
    // Only an address with its own number here: a name's is looked up first (`pollAttached`).
    if (nameIn(url)) return false
    const host = parsed.hostname.replace(/^\[|\]$/g, '')
    return portOpen(host, port)
  } catch {
    return false
  }
}

/** Something on this computer listens at `port`, over IPv4 or IPv6. */
export async function anyLoopbackOpen(port: number) {
  return (await portOpen('127.0.0.1', port)) || (await portOpen('::1', port))
}
