import { expect, test } from 'bun:test'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'

test('neither a damaged recent-projects.json nor a drive that doesn’t answer stops the start screen', async () => {
  const result = await promisify(execFile)(process.execPath, [
    join(import.meta.dirname, 'fast', 'recent.ts'),
  ])
  expect(result.stdout).toContain('Damaged recent projects passed.')
  expect(result.stdout).toContain('Recent projects on a dead drive passed.')
  expect(result.stderr).toBe('')
}, 10_000)

test('a project on a drive that doesn’t answer holds up no other, and one on a slow drive opens', async () => {
  const result = await promisify(execFile)(process.execPath, [
    join(import.meta.dirname, 'fast', 'folder-lookup.ts'),
  ])
  expect(result.stdout).toContain('A dead disk holds one lookup.')
  expect(result.stdout).toContain('A slow disk opens.')
  expect(result.stdout).toContain('Lookups are shared while they run.')
  expect(result.stderr).toBe('')
}, 10_000)

test('the start screen knows when each project and canvas was left, and keeps a picture of those on it only', async () => {
  const result = await promisify(execFile)(process.execPath, [
    join(import.meta.dirname, 'fast', 'last-used.ts'),
  ])
  expect(result.stdout).toContain('Times of leaving passed.')
  expect(result.stdout).toContain('Pictures passed.')
  expect(result.stdout).toContain('Canvases passed.')
  expect(result.stderr).toBe('')
}, 10_000)

test('a picture that can’t be deleted with its project goes at the next start, by a list that’s whole', async () => {
  const result = await promisify(execFile)(process.execPath, [
    join(import.meta.dirname, 'fast', 'recent-pictures.ts'),
  ])
  expect(result.stdout).toContain('Pictures that couldn’t be deleted passed.')
  expect(result.stderr).toBe('')
}, 10_000)
