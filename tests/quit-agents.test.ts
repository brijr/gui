import { afterEach, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  type ChildProcess,
  killLeftoverProcesses,
  killProcessGroup,
  registerLiveGroup,
  spawnProcess,
  stoppingAgents,
} from '../src/main/process'
import { IS_WINDOWS } from '../src/shared/platform'

// Windows ends an agent and its commands together, when it's stopped (windows-stop.test.ts).
const onUnix = test.skipIf(IS_WINDOWS)

/**
 * As Claude Code and Codex do: its command has a process group of its own, and it ends that. Its
 * helper (a tool server, say) shares the agent's group, and ignores being asked to go.
 */
const AGENT = `
const { spawn } = require('node:child_process')
const command = spawn('sleep', ['60'], { detached: true, stdio: 'ignore' })
const helper = spawn('sh', ['-c', 'trap "" TERM; echo; while :; do sleep 0.2; done'])
process.on('SIGTERM', () => {
  if (process.argv.includes('deaf')) return
  setTimeout(() => { process.kill(-command.pid, 'SIGKILL'); process.exit() }, 300)
})
setInterval(() => {}, 1000)
helper.stdout.once('data', () => console.log(command.pid, helper.pid))
`
const started: number[] = []

afterEach(() => {
  for (const pid of started.splice(0)) killProcessGroup(pid, 'SIGKILL', false)
})

async function startAgent(...args: string[]) {
  const agent = spawnProcess(process.execPath, ['-e', AGENT, ...args], {
    detached: true,
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  const [command = 0, helper = 0] = await new Promise<number[]>((resolve) => {
    agent.stdout?.once('data', (line) => resolve(String(line).split(' ').map(Number)))
  })
  started.push(agent.pid as number, command)
  return { agent, pid: agent.pid as number, command, helper }
}

const gone = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null

function alive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** What AgentSession.dispose does, and then Gui's last step before it's gone. */
function stopAndQuit(...pids: number[]) {
  for (const pid of pids) {
    killProcessGroup(pid, 'SIGTERM', true)
    registerLiveGroup(pid)
  }
  const before = performance.now()
  killLeftoverProcesses()
  return performance.now() - before
}

async function until(what: () => boolean, ms: number) {
  const end = performance.now() + ms
  while (!what() && performance.now() < end) await sleep(20)
  return what()
}

/** The shell that waits for the agent `pid` to go: its own pid and process group. */
const waiting = (pid: number) =>
  execFileSync('/bin/ps', ['-A', '-o', 'pid=,pgid=,args='], { encoding: 'utf8' })
    .split('\n')
    .find((line) => line.endsWith(`gui-quit ${pid}`))
    ?.trim()
    .split(/\s+/)

onUnix(
  'quitting lets an agent end the command it runs, and kills one that doesn’t go',
  async () => {
    const [good, deaf] = await Promise.all([startAgent(), startAgent('deaf')])
    const other = await startAgent()
    const took = stopAndQuit(good.pid, deaf.pid)
    const since = performance.now()

    // Quitting itself waits for neither.
    expect(took).toBeLessThan(2000)
    expect(stoppingAgents()).toBe(false)
    expect(gone(good.agent)).toBe(false)

    expect(await until(() => !alive(good.command), 15_000)).toBe(true)
    expect(await until(() => gone(deaf.agent), 20_000)).toBe(true)
    // With everything in its group, not only the agent itself.
    expect(await until(() => !alive(deaf.helper) && !alive(good.helper), 2000)).toBe(true)
    // Claude Code needs 1.5 s for a command that ignores the first signal.
    expect(performance.now() - since).toBeGreaterThan(3000)
    // Neither was told to stop.
    expect([alive(other.pid), alive(other.command), alive(other.helper)]).toEqual([
      true,
      true,
      true,
    ])
  },
  40_000,
)

onUnix(
  'nothing stays behind once the agents are gone',
  async () => {
    const { agent, pid, helper } = await startAgent()
    stopAndQuit(pid)
    const [shell, group] = waiting(pid) ?? []
    // Ctrl+C in the terminal Gui was started from ends Gui, and not this one with it.
    expect(shell).toBeDefined()
    expect(group).toBe(shell)
    process.kill(helper, 'SIGKILL')
    expect(await until(() => gone(agent), 15_000)).toBe(true)
    const since = performance.now()
    expect(await until(() => !waiting(pid), 15_000)).toBe(true)
    expect(performance.now() - since).toBeLessThan(3000)
  },
  40_000,
)

onUnix(
  'with no shell to wait for them, agents are killed at once',
  async () => {
    const { agent, pid } = await startAgent('deaf')
    // More arguments than a program can be started with; no process has these numbers.
    for (let n = 0; n < 400_000; n++) registerLiveGroup(1_000_000_000 + n)
    stopAndQuit(pid)
    expect(await until(() => gone(agent), 2500)).toBe(true)
  },
  40_000,
)
