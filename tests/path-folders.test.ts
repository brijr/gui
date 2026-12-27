import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { BackgroundWorker } from '../src/main/background-worker'
import { type FolderDisk, pathFolders } from '../src/main/path-folders'

const WAIT = 100
/** A disk this slow is late even when the timers of a busy machine are too. */
const SLOW = WAIT * 5
const AGAIN = WAIT * 3
/** Long enough for a late folder to be read again */
const LATER = AGAIN * 1.2

/** A disk whose folders each take `delay` ms to answer anything, or never do (Infinity). */
function standInDisk(folders: Record<string, { delay: number; files?: string[] }>) {
  const asked: string[] = []
  let waiting = 0
  let most = 0
  const answer = async <T>(dir: string, what: string, value: () => T) => {
    asked.push(`${what} ${dir}`)
    // Only a lookup is on one of Node's own threads.
    const one = what === 'look' ? 1 : 0
    waiting += one
    most = Math.max(most, waiting)
    const { delay } = folders[dir] ?? { delay: 0 }
    await (delay === Number.POSITIVE_INFINITY ? new Promise(() => {}) : sleep(delay))
    waiting -= one
    return value()
  }
  const disk: FolderDisk = {
    isExecutable: (path) => {
      const dir = path.slice(0, Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')))
      const name = path.slice(dir.length + 1)
      return answer(dir, 'look', () => folders[dir]?.files?.includes(name) ?? false)
    },
    files: (dir) =>
      answer(dir, 'read', () => {
        const files = folders[dir]?.files
        if (!files) throw new Error('ENOENT')
        return files
      }),
  }
  return {
    disk,
    folders,
    asked: (dir: string, what = '') =>
      asked.filter((each) => each.startsWith(what) && each.endsWith(` ${dir}`)).length,
    waiting: () => waiting,
    most: () => most,
  }
}

/**
 * Never `busy`, but for the test about that: a busy machine's timers all come late, but in their
 * order, so a slow disk stays slower than the wait for it.
 */
const start = (disk: FolderDisk, options: Parameters<typeof pathFolders>[1] = {}) =>
  pathFolders(disk, {
    waitMs: WAIT,
    graceMs: SLOW * 4,
    againMs: AGAIN,
    busyMs: Number.POSITIVE_INFINITY,
    ...options,
  })

const DEAD = Number.POSITIVE_INFINITY

test('a folder whose disk never answers is asked once, and the others are still searched', async () => {
  const dead = join('/dead')
  const bin = join('/bin')
  const stand = standInDisk({ [dead]: { delay: DEAD }, [bin]: { delay: 0, files: ['git'] } })
  const folders = start(stand.disk)
  const look = async (name: string) =>
    (await folders.find(dead, [name])) ?? (await folders.find(bin, [name]))
  // Twenty agents at once, as at launch.
  const start0 = performance.now()
  const found = await Promise.all(Array.from({ length: 20 }, (_, i) => look(i ? `a${i}` : 'git')))
  expect(performance.now() - start0).toBeLessThan(WAIT * 5)
  expect(found[0]).toBe(join(bin, 'git'))
  // One lookup, and one try to read the whole folder on another thread.
  expect(stand.asked(dead)).toBe(2)
  expect(stand.waiting()).toBe(1)
  // Nor again after that, and without waiting.
  await sleep(LATER)
  const again = performance.now()
  expect(await look('git')).toBe(join(bin, 'git'))
  expect(performance.now() - again).toBeLessThan(WAIT)
  expect(stand.asked(dead)).toBe(2)
  expect(folders.unread()).toBe(true)
})

test('what a slow folder holds is found late, and whoever listens hears of it once', async () => {
  const slow = join('/slow')
  const stand = standInDisk({ [slow]: { delay: SLOW, files: ['amp', 'codex'] } })
  const folders = start(stand.disk)
  let heard = 0
  folders.onLate(() => heard++)
  expect(await folders.find(slow, ['amp'])).toBeNull()
  expect(folders.unread()).toBe(true)
  // A lookup that has to know waits for it.
  expect(await folders.read([slow])).toBe(true)
  expect(await folders.find(slow, ['amp'])).toBe(join(slow, 'amp'))
  expect(await folders.find(slow, ['cursor', 'codex'])).toBe(join(slow, 'codex'))
  expect(await folders.find(slow, ['cursor'])).toBeNull()
  expect(folders.unread()).toBe(false)
  expect(heard).toBe(1)
  // Read again now and then: with nothing new in it nobody hears, with something they do.
  await sleep(LATER)
  await folders.find(slow, ['pi'])
  await sleep(SLOW * 1.5)
  expect(heard).toBe(1)
  stand.folders[slow]?.files?.push('pi')
  await sleep(LATER)
  expect(await folders.find(slow, ['pi'])).toBeNull()
  await sleep(SLOW * 1.5)
  expect(heard).toBe(2)
  expect(await folders.find(slow, ['pi'])).toBe(join(slow, 'pi'))
})

test('what was found in a folder stays found while its disk goes quiet', async () => {
  const share = join('/share')
  const stand = standInDisk({ [share]: { delay: 0, files: ['amp'] } })
  const folders = start(stand.disk)
  expect(await folders.find(share, ['amp'])).toBe(join(share, 'amp'))
  await sleep(WAIT * 2)
  stand.folders[share] = { delay: SLOW }
  expect(await folders.find(share, ['amp'])).toBe(join(share, 'amp'))
  expect(await folders.find(share, ['pi'])).toBeNull()
  // Until the disk says it's gone.
  await folders.read([share])
  expect(await folders.find(share, ['amp'])).toBeNull()
})

test('a folder that answers in time again is looked in as before', async () => {
  const share = join('/share')
  const stand = standInDisk({ [share]: { delay: SLOW, files: ['amp'] } })
  const folders = start(stand.disk)
  await folders.find(share, ['amp'])
  await folders.read([share])
  // The VPN came on: seen when it's read again.
  stand.folders[share] = { delay: 0, files: ['amp', 'pi'] }
  await sleep(LATER)
  await folders.find(share, ['pi'])
  await sleep(WAIT / 2)
  expect(await folders.find(share, ['pi'])).toBe(join(share, 'pi'))
  const asked = stand.asked(share)
  stand.folders[share].files?.push('new')
  expect(await folders.find(share, ['new'])).toBe(join(share, 'new'))
  expect(stand.asked(share)).toBe(asked + 1)
})

test('a dead disk that says so in the end isn’t asked again at every lookup', async () => {
  const gone = join('/gone')
  const stand = standInDisk({ [gone]: { delay: SLOW } })
  const folders = start(stand.disk)
  let heard = 0
  folders.onLate(() => heard++)
  await folders.find(gone, ['git'])
  await folders.read([gone])
  expect(stand.asked(gone)).toBe(2)
  for (let i = 0; i < 20; i++) expect(await folders.find(gone, ['git'])).toBeNull()
  expect(stand.asked(gone)).toBe(2)
  expect(await folders.read([gone])).toBe(false)
  expect(heard).toBe(0)
})

test('however many disks don’t answer, they hold one of Node’s threads and hide no other folder', async () => {
  const dead = ['/d1', '/d2', '/d3', '/d4', '/d5'].map((dir) => join(dir))
  const tools = join('/tools')
  const stand = standInDisk({
    ...Object.fromEntries(dead.map((dir) => [dir, { delay: DEAD }])),
    [tools]: { delay: 0, files: ['node'] },
  })
  const folders = start(stand.disk)
  const look = async (name: string) => {
    for (const dir of [...dead, tools]) {
      const path = await folders.find(dir, [name])
      if (path) return path
    }
    return null
  }
  const begun = performance.now()
  const all = await Promise.all(['node', 'bun', 'git', 'amp'].map(look))
  // Generous: a busy machine takes twice as long as it should. One that waits for them all never ends.
  expect(performance.now() - begun).toBeLessThan(WAIT * 40)
  expect(all).toEqual([join(tools, 'node'), null, null, null])
  expect(stand.waiting()).toBe(1)
  await sleep(WAIT * 2)
  expect(await look('node')).toBe(join(tools, 'node'))
  expect(stand.waiting()).toBe(1)
})

test('a slow lookup stops at what it was asking, and the other folders are asked as ever', async () => {
  const slow = join('/slow')
  const bin = join('/bin')
  const stand = standInDisk({ [slow]: { delay: SLOW }, [bin]: { delay: 0, files: ['git'] } })
  const folders = start(stand.disk)
  expect(await folders.find(slow, ['git.exe', 'git.cmd', 'git.bat'])).toBeNull()
  await sleep(SLOW * 2)
  expect(stand.asked(slow, 'look')).toBe(1)
  expect(await folders.find(bin, ['git'])).toBe(join(bin, 'git'))
  expect(stand.asked(bin, 'look')).toBe(1)
  expect(stand.asked(bin, 'read')).toBe(0)
})

test('a folder that’s just over the limit each time isn’t news each time', async () => {
  const slow = join('/slow')
  const stand = standInDisk({ [slow]: { delay: SLOW, files: ['amp'] } })
  const { disk } = stand
  // Every lookup takes too long, and reading the folder just doesn't.
  const folders = start({ ...disk, files: async () => ['amp', 'never-looked-for'] })
  let heard = 0
  folders.onLate(() => {
    heard++
    void folders.find(slow, ['amp'])
  })
  await folders.find(slow, ['amp'])
  await sleep(WAIT * 12)
  expect(heard).toBe(1)
})

test('Gui being busy itself doesn’t make a folder late', async () => {
  const bin = join('/bin')
  let asked = 0
  // Two steps (stat, then access), the second of which starts only once Gui is free again.
  const disk = {
    isExecutable: async () => {
      asked++
      await sleep(5)
      await sleep(5)
      return true
    },
    files: () => Promise.reject(new Error('read as a late folder')),
  }
  const folders = start(disk, { busyMs: WAIT / 10 })
  const found = folders.find(bin, ['git'])
  const until = performance.now() + WAIT * 3
  while (performance.now() < until);
  expect(await found).toBe(join(bin, 'git'))
  expect(asked).toBe(1)
})

test('an ordinary folder is asked no more than once for each lookup', async () => {
  const bin = join('/bin')
  const stand = standInDisk({ [bin]: { delay: 1, files: ['git'] } })
  const folders = start(stand.disk)
  await Promise.all(Array.from({ length: 20 }, () => folders.find(bin, ['git'])))
  expect(stand.asked(bin)).toBe(20)
  // The first alone, the rest together: not one after the other.
  expect(stand.most()).toBe(19)
})

test('the thread that reads a folder gives its files, not its folders, and says when it can’t', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gui-path-folders-'))
  const url = new URL('../src/main/path-folder-worker.ts', import.meta.url)
  const reader = new BackgroundWorker<string, string[]>(url)
  try {
    writeFileSync(join(root, 'amp'), '')
    mkdirSync(join(root, 'share'))
    expect(await reader.run(root)).toEqual(['amp'])
    const gone = await reader.run(join(root, 'gone')).catch((error: Error) => error.message)
    expect(gone).toContain('ENOENT')
    expect(await reader.run(root)).toEqual(['amp'])
  } finally {
    reader.close()
    rmSync(root, { recursive: true, force: true })
  }
})
