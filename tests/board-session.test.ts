import { expect, test } from 'bun:test'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'

test('BoardSession races and lifecycle with isolated platform stubs', async () => {
  const result = await promisify(execFile)(process.execPath, [
    join(import.meta.dirname, 'fast', 'board-session.ts'),
  ])
  expect(result.stdout).toContain('close/open passed')
  expect(result.stderr).toBe('')
  // 7 to 9 seconds on GitHub's Windows machines, and up to 30 on a busy one.
}, 60_000)

test('offscreen renderers stop painting and unload before returning idle', async () => {
  const result = await promisify(execFile)(process.execPath, [
    join(import.meta.dirname, 'fast', 'board-offscreen.ts'),
  ])
  expect(result.stdout).toContain('cancellation passed')
  expect(result.stderr).toBe('')
  // Stuck pages are detected on the renderer's real clock: a few seconds each.
}, 20_000)

test('a canvas whose pages come and go in any order and at any speed', async () => {
  const result = await promisify(execFile)(process.execPath, [
    join(import.meta.dirname, 'fast', 'canvas-arrivals.ts'),
  ])
  expect(result.stdout).toContain('come and go passed')
  expect(result.stderr).toBe('')
  // Real git, slowed down, in a few dozen repos.
}, 120_000)

test('pages ⌘Z puts back while others are at work in the folder', async () => {
  const result = await promisify(execFile)(process.execPath, [
    join(import.meta.dirname, 'fast', 'canvas-undo-pages.ts'),
  ])
  expect(result.stdout).toContain('put back on a canvas passed')
  expect(result.stderr).toBe('')
}, 60_000)

test('frames whose page is missing', async () => {
  const result = await promisify(execFile)(process.execPath, [
    join(import.meta.dirname, 'fast', 'canvas-missing.ts'),
  ])
  expect(result.stdout).toContain('page is missing passed')
  expect(result.stderr).toBe('')
}, 20_000)

test.concurrent.each(['1/3', '2/3', '3/3'])(
  'messages to the agent on a canvas, undone (%s)',
  async (part) => {
    const result = await promisify(execFile)(process.execPath, [
      join(import.meta.dirname, 'fast', 'canvas-messages.ts'),
      part,
    ])
    expect(result.stdout).toContain('Messages on a canvas passed.')
    expect(result.stderr).toBe('')
  },
  60_000,
)

test('what Gui remembers of a big canvas’s layout', async () => {
  const result = await promisify(execFile)(process.execPath, [
    join(import.meta.dirname, 'fast', 'canvas-layouts.ts'),
  ])
  expect(result.stdout).toContain('remembered layout passed')
  expect(result.stderr).toBe('')
}, 20_000)

test('a canvas of many frames', async () => {
  const result = await promisify(execFile)(process.execPath, [
    join(import.meta.dirname, 'fast', 'big-canvas.ts'),
  ])
  expect(result.stdout).toContain('many frames passed')
  expect(result.stderr).toBe('')
}, 20_000)
