import { afterEach, expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { CRASH_WAIT_MS, endPageProcess, KILL_WAIT_MS, processGone } from '../src/main/end-page'

const children: ReturnType<typeof spawn>[] = []
afterEach(() => {
  for (const child of children.splice(0)) child.kill('SIGKILL')
})

/** A preview whose process Chromium may or may not end. */
function page(pid: number) {
  const wc = Object.assign(new EventEmitter(), {
    getOSProcessId: () => pid,
    isDestroyed: () => false,
  })
  return wc
}

test('Chromium ending the renderer is enough', async () => {
  const wc = page(1)
  const killed: number[] = []
  const ended = endPageProcess(
    wc,
    () => wc.emit('render-process-gone'),
    (pid) => killed.push(pid),
  )
  expect(await ended).toBe(true)
  expect(killed).toEqual([])
})

test('the OS is asked if Chromium doesn’t end it, and a yes can go through', async () => {
  const wc = page(1)
  const killed: number[] = []
  const ended = endPageProcess(
    wc,
    () => undefined,
    (pid) => {
      killed.push(pid)
      wc.emit('render-process-gone')
    },
  )
  expect(killed).toEqual([])
  expect(await ended).toBe(true)
  expect(killed).toEqual([1])
})

test('a kill that leaves no process counts even without Chromium’s event', async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e6)'], {
    stdio: 'ignore',
  })
  children.push(child)
  const pid = child.pid ?? 0
  expect(pid).toBeGreaterThan(0)
  const wc = page(pid)
  expect(
    await endPageProcess(
      wc,
      () => undefined,
      (id) => {
        process.kill(id, 'SIGKILL')
      },
    ),
  ).toBe(true)
})

test('fails only if the process is still there after that', async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e6)'], {
    stdio: 'ignore',
  })
  children.push(child)
  const pid = child.pid
  expect(pid).toBeGreaterThan(0)
  const wc = page(pid ?? 0)
  const ended = endPageProcess(
    wc,
    () => undefined,
    () => undefined,
  )
  expect(await ended).toBe(false)
  expect(processGone(pid ?? 0)).toBe(false)
})

test('a process that’s already gone doesn’t hold the answer', async () => {
  expect(processGone(0)).toBe(true)
  expect(CRASH_WAIT_MS).toBeLessThan(KILL_WAIT_MS)
  expect(CRASH_WAIT_MS + KILL_WAIT_MS).toBeLessThan(5_000)
})
