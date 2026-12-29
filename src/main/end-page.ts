import { setTimeout as sleep } from 'node:timers/promises'

/**
 * How long Chromium usually takes to end a renderer we asked it to
 * (`forcefullyCrashRenderer`). A hung one never does, so then the OS is asked.
 */
export const CRASH_WAIT_MS = 400
/** After that the OS is asked to kill it; this long for that to take. */
export const KILL_WAIT_MS = 1600

/** What `endPage` needs of the preview: its process, and the event that it ended. */
export interface PageProcess {
  getOSProcessId(): number
  isDestroyed(): boolean
  once(event: 'render-process-gone', listener: (...args: unknown[]) => void): this
}

/** Whether `pid` is still a process: false once it's gone, or was never one. */
export function processGone(pid: number) {
  if (pid <= 0) return true
  try {
    process.kill(pid, 0)
    return false
  } catch {
    return true
  }
}

/**
 * Ends the preview's renderer: Chromium is asked first (`crash`), then the OS (`kill`) if it
 * stays. True once it's gone, also when the process is dead without a word from Chromium, so a
 * hung page (HTTPS with a local CA, a stuck script) can't hold back the user's yes. False only
 * if it is still there after both.
 */
export async function endPageProcess(
  wc: PageProcess,
  crash: () => void,
  kill: (pid: number) => void,
): Promise<boolean> {
  const pid = wc.isDestroyed() ? 0 : wc.getOSProcessId()
  const gone = new Promise<boolean>((resolve) => {
    wc.once('render-process-gone', () => resolve(true))
  })
  crash()
  if (await Promise.race([gone, sleep(CRASH_WAIT_MS, false)])) return true
  if (pid) kill(pid)
  if (await Promise.race([gone, sleep(KILL_WAIT_MS, false)])) return true
  return processGone(pid)
}
