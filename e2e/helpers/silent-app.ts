import { spawnSync } from 'node:child_process'
import type { ElectronApplication } from '@playwright/test'
import { sleep } from './env'

/** How long Gui's main process has for the simplest answer; it takes a few ms, seconds when busy. */
const ANSWER_MS = 15_000

/**
 * Null while Gui's main process answers. One that doesn't is stuck for good, as a user's would be:
 * then where it stands, which on a Mac `sample` says. Asked before anything else at a test's end:
 * every other question would wait for the same answer until the time is up, and then the process is
 * gone, with all it could tell.
 */
export async function whereSilent(
  app: ElectronApplication,
  wait = ANSWER_MS,
): Promise<string | null> {
  const answer = app
    .evaluate(() => true)
    .then(
      () => true,
      // It has quit, or is quitting: that's no silence.
      () => true,
    )
  if (await Promise.race([answer, sleep(wait).then(() => false)])) return null
  return whereItStands(app.process().pid)
}

export function whereItStands(pid: number | undefined): string {
  if (process.platform !== 'darwin' || !pid) return 'No stack: only a Mac can say where it stands'
  const { stdout, stderr } = spawnSync('/usr/bin/sample', [String(pid), '2', '-mayDie'], {
    encoding: 'utf8',
    timeout: 60_000,
    maxBuffer: 64 * 1024 * 1024,
  })
  return stdout || `No stack: ${stderr}`
}

/** The main thread of what `sample` wrote: the only one that matters here, and short enough for a log. */
export function mainThread(sample: string): string {
  const lines = sample.split('\n')
  const start = lines.findIndex((line) => /^\s+\d+ Thread_/.test(line))
  if (start === -1) return sample.slice(0, 2000)
  const next = lines.findIndex((line, index) => index > start && /^\s+\d+ Thread_/.test(line))
  return lines.slice(start, next === -1 ? undefined : next).join('\n')
}
