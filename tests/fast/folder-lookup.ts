// Actual folder-lookup.ts in a child process: its stand-in disk does not reach other test modules.
import { mock } from 'bun:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import * as fsPromises from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const real = { ...fsPromises }
const folder = mkdtempSync(join(tmpdir(), 'gui-lookup-'))
const file = join(folder, 'file')
writeFileSync(file, '')

// Node has four file threads, and a lookup on a disk that doesn't answer keeps its own.
const THREADS = 4
const waiting: { path: string; answer: () => void }[] = []
const queued: (() => void)[] = []
let slowMs = 0
mock.module('node:fs/promises', () => ({
  ...real,
  stat: async (path: string) => {
    if (waiting.length >= THREADS) await new Promise<void>((resolve) => queued.push(resolve))
    if (path.includes('Dead'))
      await new Promise<void>((resolve) => waiting.push({ path, answer: resolve }))
    else if (path.includes('Slow')) await sleep(slowMs)
    else return real.stat(path)
    return real.stat(folder)
  },
}))
const { diskOf, lookAtFolder, shared } = await import('../../src/main/folder-lookup')

const inTime = <T>(task: Promise<T>) =>
  Promise.race([task, sleep(1000).then(() => 'held up' as const)])
const answerAll = async () => {
  for (const { answer } of waiting.splice(0)) answer()
  await sleep(5)
}

try {
  assert.equal(await lookAtFolder(folder), 'folder')
  assert.equal(await lookAtFolder(file), 'none')
  assert.equal(await lookAtFolder(join(folder, 'gone')), 'none')

  // Clicked over and over: one lookup, one limit for all of them, and the rest of Gui goes on.
  const clicks = Array.from({ length: 6 }, () => lookAtFolder('/srv/Dead/app', 50))
  assert.equal(await inTime(lookAtFolder(folder)), 'folder')
  assert.deepEqual(await Promise.all(clicks), Array(6).fill('silent'))
  assert.equal(waiting.length, 1)
  // Clicked again later, it needn't wait to know.
  const at = performance.now()
  assert.equal(await lookAtFolder('/srv/Dead/app', 5000), 'silent')
  assert.ok(performance.now() - at < 500)
  assert.equal(waiting.length, 1)
  // The disk is back: it's asked afresh.
  await answerAll()
  const back = lookAtFolder('/srv/Dead/app', 5000)
  await answerAll()
  assert.equal(await back, 'folder')

  // Six projects on one drive that's gone: still one lookup.
  const projects = Array.from({ length: 6 }, (_, i) => lookAtFolder(`/Volumes/Dead/p${i}`, 50))
  assert.deepEqual(await Promise.all(projects), Array(6).fill('silent'))
  assert.equal(waiting.length, 1)
  assert.equal(await inTime(lookAtFolder(folder)), 'folder')
  await answerAll()
  console.log('A dead disk holds one lookup.')

  // Slow is not dead, also for two projects asked for at once.
  slowMs = 150
  assert.deepEqual(
    await Promise.all(['/Volumes/Slow/a', '/Volumes/Slow/b'].map((path) => lookAtFolder(path))),
    ['folder', 'folder'],
  )
  console.log('A slow disk opens.')

  for (const [path, disk] of [
    ['/Volumes/Work/shop', '/Volumes/Work'],
    ['/mnt/nas/shop', '/mnt/nas'],
    ['/media/ana/usb/shop', '/media/ana/usb'],
    ['/run/media/ana/usb/shop', '/run/media/ana/usb'],
    ['\\\\server\\share\\shop', '\\\\server\\share'],
    ['Z:\\shop', 'Z:'],
    ['/Users/ana/nas/shop', '/Users/ana/nas/shop'],
    ['/Users/ana/shop', '/Users/ana/shop'],
  ])
    assert.equal(diskOf(path), disk)

  // One look for those who ask meanwhile, a new one after it, and after one that failed.
  let looks = 0
  const look = shared(async (path) => {
    looks++
    await sleep(5)
    if (path === 'bad') throw new Error('no')
    return path
  })
  assert.deepEqual(await Promise.all([look('a'), look('a'), look('b')]), ['a', 'a', 'b'])
  assert.equal(looks, 2)
  await look('a')
  assert.equal(looks, 3)
  await assert.rejects(look('bad'))
  await assert.rejects(look('bad'))
  assert.equal(looks, 5)
  console.log('Lookups are shared while they run.')
} finally {
  rmSync(folder, { recursive: true, force: true })
}
