import { afterAll, afterEach, beforeEach, expect, mock, test } from 'bun:test'
import { once } from 'node:events'
import { Worker } from 'node:worker_threads'
import * as nodePty from 'node-pty'
import * as platform from '../src/shared/platform'

/*
 * What a PTY leaves in Gui once it has ended, on any computer: node-pty is a stand-in that, as
 * on Windows, reads each PTY in a real thread of its own and never ends it.
 */
const real = { pty: { ...nodePty }, platform: { ...platform } }
let driven = false

class FakePty {
  private exits: (() => void)[] = []
  killed = 0
  readonly pid = 1_000_000
  constructor(readonly thread: Worker) {}
  onExit(handler: () => void) {
    this.exits.push(handler)
  }
  kill() {
    this.killed++
  }
  end() {
    for (const handler of this.exits) handler()
  }
}

let threads: Worker[] = []
const ended = new Set<Worker>()
function thread() {
  const worker = new Worker('setInterval(() => {}, 1000)', { eval: true })
  worker.once('exit', () => ended.add(worker))
  threads.push(worker)
  return worker
}

const setWindows = (IS_WINDOWS: boolean) =>
  mock.module('../src/shared/platform', () => ({ ...real.platform, IS_WINDOWS }))
mock.module('node-pty', () => ({
  ...real.pty,
  spawn: (...args: Parameters<typeof nodePty.spawn>) => {
    if (!driven) return real.pty.spawn(...args)
    if (args[0] === 'missing.exe') throw new Error('File not found')
    return new FakePty(thread())
  },
}))
const { spawnPty } = await import('../src/main/process')
const start = (file = 'cmd.exe') => spawnPty(file, [], {}) as unknown as FakePty
/** Past what Node says of new threads, and what's done about it. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 0))

beforeEach(() => {
  setWindows(true)
  driven = true
})
afterEach(async () => {
  await Promise.all(threads.map((worker) => worker.terminate()))
  threads = []
  ended.clear()
  driven = false
  setWindows(real.platform.IS_WINDOWS)
})
afterAll(() => {
  mock.module('node-pty', () => real.pty)
  mock.module('../src/shared/platform', () => real.platform)
})

test("on Windows, an ended terminal's thread ends with it, and no other", async () => {
  // All in one tick: Node tells of the threads only after it.
  const before = thread()
  const first = start()
  const between = thread()
  const second = start()
  const after = thread()
  await settled()
  expect(ended.size).toBe(0)

  const over = once(first.thread, 'exit')
  first.end()
  await over
  await settled()
  expect([...ended]).toEqual([first.thread])
  // node-pty's own way ends whatever has the shell's pid by then.
  expect(first.killed).toBe(0)

  const secondOver = once(second.thread, 'exit')
  second.end()
  await secondOver
  expect(ended.has(before) || ended.has(between) || ended.has(after)).toBe(false)
})

test('nothing listens for threads once a terminal has started, or failed to', async () => {
  const listening = process.listenerCount('worker')
  start()
  expect(() => start('missing.exe')).toThrow('File not found')
  await settled()
  expect(process.listenerCount('worker')).toBe(listening)
})

test('a Mac and Linux are left as they are', async () => {
  setWindows(false)
  const pty = start()
  await settled()
  pty.end()
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(ended.size).toBe(0)
})
