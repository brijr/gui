import { readFileSync } from 'node:fs'
import { cpus, freemem } from 'node:os'
import { join } from 'node:path'
import { app, powerMonitor, type WebContents } from 'electron'
import { IS_LINUX, IS_MAC } from '../shared/platform'
import { appEnding, sendCrashReport } from './crash-reports'
import { openExternal } from './desktop-open'
import {
  type Disturbance,
  type Reading,
  stoodStill,
  stoppedResponding,
  watchForFreeze,
} from './frozen-page'
import { endOwnProcess, execFile } from './process'
import { RendererExits } from './renderer-exits'

export type RendererPage = 'index' | 'chat' | 'settings' | 'pick' | 'guides'

/** Preload for Gui's own UI; the preview never gets it. */
export const PRELOAD = join(import.meta.dirname, '../preload/index.cjs')
/**
 * The preview's own preload: it edits page text in place, and tells main how far the page is
 * scrolled and about ⇧R for the guides (src/preload/preview.ts).
 */
export const PREVIEW_PRELOAD = join(import.meta.dirname, '../preload/preview.cjs')

function rendererUrl(page: RendererPage) {
  // Never honor the dev-server override in packaged builds: it would load remote
  // content into renderers that have the privileged preload.
  if (app.isPackaged) return null
  const dev = process.env.ELECTRON_RENDERER_URL
  return dev ? `${dev}/${page}.html` : null
}

export function loadRenderer(wc: WebContents, page: RendererPage) {
  const url = rendererUrl(page)
  if (url) return wc.loadURL(url)
  return wc.loadFile(join(import.meta.dirname, `../renderer/${page}.html`))
}

/** Gui's own pages, which have the privileged preload; previews never are. */
const appContents = new WeakSet<WebContents>()

export function isAppContents(wc: WebContents) {
  return appContents.has(wc)
}

/** App UI never navigates or opens windows; web links go to the user's browser. */
export function guardAppContents(wc: WebContents) {
  appContents.add(wc)
  const openInBrowser = (url: string) => {
    if (/^https?:/.test(url)) openExternal(url).catch(() => undefined)
  }
  wc.on('will-navigate', (event, url) => {
    if (url === wc.getURL()) return
    event.preventDefault()
    openInBrowser(url)
  })
  wc.setWindowOpenHandler(({ url }) => {
    openInBrowser(url)
    return { action: 'deny' }
  })
  keepAlive(wc)
}

/** An app page that crashed or froze more often than this in a minute is left as it is. */
const MAX_RELOADS = 3

/** One for every app page: renderers that went away together are told apart from a crash. */
const exits = new RendererExits(
  (message) => sendCrashReport({ kind: 'renderer', message }),
  appEnding,
)

/** Pages reported for standing still: once tells what holds them, however often it does. */
const stood = new Set<string>()

/** Which page, not its full address: a file URL names the user's folders. */
function pageName(wc: WebContents) {
  return wc.getURL().split('/').pop()?.split(/[?#]/)[0] ?? 'unknown'
}

/**
 * Gui's own pages hold no state main doesn't have, so one whose renderer crashed loads again
 * and is sent it, instead of staying blank; so does one that froze, once its renderer is ended.
 * A page that keeps crashing or freezing stops being reloaded.
 */
function keepAlive(wc: WebContents) {
  watchMachine()
  let reloads: number[] = []
  /** Its process is ended because the page froze: how it looked, which is what's reported. */
  let froze: string | null = null
  const mayReload = () => {
    const now = Date.now()
    reloads = reloads.filter((at) => now - at < 60_000)
    return !wc.isDestroyed() && reloads.length < MAX_RELOADS
  }
  wc.on('render-process-gone', (_event, details) => {
    if (details.reason === 'clean-exit' || wc.isDestroyed()) return
    const reason = froze ?? details.reason
    froze = null
    console.error(`[gui] ${wc.getURL()} renderer gone (${reason})`)
    exits.gone(pageName(wc), { ...details, reason }, () => {
      if (!mayReload()) return
      reloads.push(Date.now())
      wc.reload()
    })
  })
  watchForFreeze(wc, {
    // On the Mac, a page that sat idle was locked up for good. On Windows and Linux one may only
    // be waiting on the system (its sound, say), and comes back by itself.
    patience: IS_MAC ? 2 : 5,
    trace: traceProcess,
    revive: (unanswered) => {
      if (!mayReload()) return
      froze = stoppedResponding(unanswered)
      // Asked by Chromium, a page on Linux crashes itself, and is there, blank, until the system has
      // saved a dump of it: minutes, with systemd's (Fedora, Arch). So the system ends it first.
      // The number is still the page's: Chromium lets go of it as it hears that the process is
      // gone, and says 0 from then.
      if (IS_LINUX) endOwnProcess(wc.getOSProcessId())
      wc.forcefullyCrashRenderer()
    },
    cameBack: (unanswered) => {
      const page = pageName(wc)
      const message = `${page} ${stoodStill(unanswered)}`
      console.error(`[gui] ${message}`)
      if (stood.has(page)) return
      stood.add(page)
      sendCrashReport({ kind: 'renderer', message })
    },
    read: readUse,
    crashed: savingDump,
    disturbance: () => disturbed,
  })
}

/** Gui's processes and what each has used, for telling a busy page from a stuck one. */
function appProcesses() {
  try {
    return app.getAppMetrics().map(({ pid, type, cpu, memory }) => ({
      pid,
      type,
      cpu: cpu.cumulativeCPUUsage,
      memory,
    }))
  } catch {
    return []
  }
}

/** Those, and what the machine itself does: a page may only be waiting for its turn on it. */
function readUse(): Reading {
  const cores = { total: 0, idle: 0 }
  for (const { times } of cpus()) {
    cores.total += times.user + times.nice + times.sys + times.idle + times.irq
    cores.idle += times.idle
  }
  return { processes: appProcesses(), cores, free: freemem() / 1024 }
}

/**
 * Whether Linux is saving a dump of this process, which has crashed. Chromium hears of the crash
 * only once that's done: with systemd's dumps (Fedora, Arch), minutes later.
 */
function savingDump(pid: number) {
  if (!IS_LINUX) return false
  try {
    return /^CoreDumping:\s*1$/m.test(readFileSync(`/proc/${pid}/status`, 'utf8'))
  } catch {
    // gone, or a system that hides it
    return false
  }
}

/** When the machine last woke or its screen was unlocked, or Gui's GPU process went away. */
let disturbed: Disturbance | null = null
let watchingMachine = false

/**
 * Pages come back slowly from those: their process may have to be read back from disk, or
 * wait for a new GPU process before it can draw. Until ready, `powerMonitor` can't be used;
 * Gui's pages are made after.
 */
function watchMachine() {
  if (watchingMachine) return
  watchingMachine = true
  const woke = () => {
    disturbed = { at: Date.now(), by: 'wake' }
  }
  powerMonitor.on('resume', woke)
  powerMonitor.on('unlock-screen', woke)
  app.on('child-process-gone', (_event, details) => {
    if (details.type === 'GPU') disturbed = { at: Date.now(), by: 'gpu' }
  })
}

/**
 * What every thread of a frozen page's process was waiting on, in `frozen-page.txt` in Gui's
 * folder: the only way to tell why it froze. It stays on this Mac; the last one is kept.
 */
function traceProcess(pid: number) {
  if (!IS_MAC) return Promise.resolve()
  const file = join(app.getPath('userData'), 'frozen-page.txt')
  return new Promise<void>((resolve) => {
    execFile('/usr/bin/sample', [String(pid), '1', '-file', file], { timeout: 5000 }, () =>
      resolve(),
    )
  })
}
