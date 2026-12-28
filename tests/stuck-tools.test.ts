import { afterEach, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { readCliVersion } from '../src/main/agent-binaries'
import {
  checkTailscaleServe,
  detectTailscaleInfo,
  startTailscaleServe,
  stopTailscaleServe,
  stopTailscaleServeSync,
} from '../src/main/tailscale'
import { listWorktrees } from '../src/main/worktrees'
import { IS_WINDOWS } from '../src/shared/platform'

/** How long a stuck program goes on: far longer than any limit here. */
const STUCK_S = 40

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    const pids = join(dir, 'pids')
    for (const pid of existsSync(pids) ? readFileSync(pids, 'utf8').trim().split('\n') : []) {
      try {
        process.kill(Number(pid), 'SIGKILL')
      } catch {}
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

function folder() {
  const dir = mkdtempSync(join(tmpdir(), 'gui-stuck-'))
  dirs.push(dir)
  return dir
}

/** A program that notes its pid, and does `atTerm` when it's asked to stop. */
function fake(dir: string, name: string, atTerm: string) {
  const path = join(dir, name)
  const wait = `i=0; while [ $i -lt ${STUCK_S * 10} ]; do sleep 0.1; i=$((i+1)); done`
  writeFileSync(path, `#!/bin/sh\necho $$ >> '${dir}/pids'\ntrap '${atTerm}' TERM\n${wait}\n`)
  chmodSync(path, 0o755)
  return path
}

const alive = (dir: string) => {
  const pid = Number(readFileSync(join(dir, 'pids'), 'utf8').trim().split('\n').at(-1))
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function took(work: () => unknown) {
  const at = performance.now()
  const result = await work()
  return { ms: performance.now() - at, result }
}

// Windows has no signal for a program to ignore: every one ends it.
const unix = test.skipIf(IS_WINDOWS)

unix(
  'a program that only reads and won’t stop is ended at its limit',
  async () => {
    const dir = folder()
    const claude = fake(dir, 'claude', '')
    const version = await took(() => readCliVersion(claude, process.env, 300))
    expect(version.result).toMatchObject({ version: null, timedOut: true })
    expect(version.ms).toBeLessThan(5000)
    expect(alive(dir)).toBe(false)

    const options = { commands: [fake(dir, 'tailscale', '')], timeoutMs: 300 }
    const status = await took(() => detectTailscaleInfo(options))
    expect(status.result).toEqual({ host: null, ips: [], userLogin: null })
    expect(status.ms).toBeLessThan(5000)
    const served = await took(() => checkTailscaleServe(29_417, options))
    expect(served.result).toBeNull()
    expect(served.ms).toBeLessThan(5000)
  },
  20_000,
)

unix(
  'a git that won’t stop doesn’t hold the worktree menu',
  async () => {
    const dir = folder()
    const bin = folder()
    fake(bin, 'git', '')
    const env = { ...process.env, PATH: [bin, '/usr/bin', '/bin'].join(delimiter) }
    const listed = await took(() => listWorktrees(dir, env).catch(() => 'gave up'))
    expect(listed.result).toBe('gave up')
    expect(listed.ms).toBeLessThan(15_000)
  },
  60_000,
)

unix(
  'quitting doesn’t wait for a tailscale that won’t stop, nor kill it outright',
  async () => {
    const dir = folder()
    const options = { commands: [fake(dir, 'tailscale', '')], timeoutMs: 300 }
    const quit = await took(() => stopTailscaleServeSync(29_417, options))
    expect(quit.result).toBe(false)
    expect(quit.ms).toBeLessThan(5000)
    expect(alive(dir)).toBe(true)
  },
  20_000,
)

unix(
  'a tailscale changing its settings is asked to stop, so it can finish cleanly',
  async () => {
    const dir = folder()
    const note = join(dir, 'asked')
    const options = {
      commands: [fake(dir, 'tailscale', `echo $$ >> "${note}"; exit 0`)],
      timeoutMs: 300,
    }
    await startTailscaleServe(29_417, 'a'.repeat(32), options)
    await stopTailscaleServe(29_417, options)
    stopTailscaleServeSync(29_417, options)
    for (let i = 0; i < 100 && alive(dir); i++) await sleep(20)
    // Each notes its pid. Bun now and then sends the first one its signal twice (Node.js, which
    // the app runs on, doesn't), so what counts is that every one was asked, not how often.
    const asked = new Set(readFileSync(note, 'utf8').trim().split('\n'))
    const started = readFileSync(join(dir, 'pids'), 'utf8').trim().split('\n')
    expect(started).toHaveLength(3)
    expect([...asked]).toEqual(started)
  },
  20_000,
)

test('at quit, the next tailscale is tried when the first isn’t there, and its answer counts', () => {
  const dir = folder()
  const log = join(dir, 'log')
  const works = join(dir, IS_WINDOWS ? 'works.cmd' : 'works')
  const fails = join(dir, IS_WINDOWS ? 'fails.cmd' : 'fails')
  if (IS_WINDOWS) {
    writeFileSync(works, `@echo %*>> "${log}"\r\n`)
    writeFileSync(fails, '@exit /b 3\r\n')
  } else {
    writeFileSync(works, `#!/bin/sh\necho "$@" >> '${log}'\n`, { mode: 0o755 })
    writeFileSync(fails, '#!/bin/sh\nexit 3\n', { mode: 0o755 })
  }
  const gone = join(dir, 'not-there')
  expect(stopTailscaleServeSync(29_417, { commands: [gone] })).toBe(false)
  expect(stopTailscaleServeSync(29_417, { commands: [gone, works] })).toBe(true)
  // Windows writes down each word in quotes.
  const asked = readFileSync(log, 'utf8').replaceAll('"', '').trim()
  expect(asked).toBe('serve --https=29417 --set-path=/ off')
  expect(stopTailscaleServeSync(29_417, { commands: [fails, works] })).toBe(false)
  expect(readFileSync(log, 'utf8').trim().split('\n')).toHaveLength(1)
})
