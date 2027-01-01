import { afterAll, expect, test } from 'bun:test'
import type { Dirent } from 'node:fs'
import { lstat, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StorageSizes } from '../src/main/storage-sizes'

const base = await mkdtemp(join(tmpdir(), 'gui-sizes-'))
afterAll(() => rm(base, { recursive: true, force: true }))

const folders = {
  chats: () => [join(base, 'chats'), join(base, 'recordings')],
  checkpoints: () => [join(base, 'checkpoints')],
  previewData: () => [join(base, 'preview')],
  speechModel: () => [join(base, 'speech')],
}
const disk = {
  lstat,
  readdir: (path: string): Promise<Dirent[]> => readdir(path, { withFileTypes: true }),
}
const save = async (path: string, bytes: number) => {
  await mkdir(join(base, path, '..'), { recursive: true })
  await writeFile(join(base, path), 'x'.repeat(bytes))
}
const gate = () => {
  let open = () => {}
  const opened = new Promise<void>((resolve) => {
    open = resolve
  })
  return { open, opened }
}
const nothing = async () => {}

await save('chats/a.json', 10)
await save('recordings/one/clip/video.webm', 200)
for (let i = 0; i < 300; i++) await save(`checkpoints/a.git/objects/${i % 7}/${i}`, 3)

test('adds up every file in all of a kind’s folders, and 0 for a folder that isn’t there', async () => {
  const storage = new StorageSizes(folders, nothing)
  await Promise.all([
    storage.measure('chats'),
    storage.measure('checkpoints'),
    storage.measure('speechModel'),
  ])
  // Not measured isn't 0: Settings says "Measuring…" for it.
  expect(storage.sizes).toEqual({
    chats: 210,
    checkpoints: 900,
    previewData: null,
    speechModel: 0,
  })
})

test('looks at a few files at a time, however many there are', async () => {
  let looking = 0
  let most = 0
  const counted =
    <T>(look: (path: string) => Promise<T>) =>
    async (path: string) => {
      most = Math.max(most, ++looking)
      try {
        return await look(path)
      } finally {
        looking--
      }
    }
  const storage = new StorageSizes(folders, nothing, {
    lstat: counted(lstat) as typeof lstat,
    readdir: counted(disk.readdir),
  })
  await storage.measure('checkpoints')
  expect(storage.sizes.checkpoints).toBe(900)
  // More than one, or a slow disk takes ages; all 300, and every window stands still.
  expect(most).toBeGreaterThan(3)
  expect(most).toBeLessThanOrEqual(16)
})

test('a file that goes meanwhile and a folder nobody may read count as nothing', async () => {
  const refuse = async () => {
    throw Object.assign(new Error('no'), { code: 'EACCES' })
  }
  const storage = new StorageSizes(folders, nothing, {
    lstat: ((path: string) => (path.endsWith('7') ? refuse() : lstat(path))) as typeof lstat,
    readdir: (path) => (path.endsWith('recordings') ? refuse() : disk.readdir(path)),
  })
  await Promise.all([storage.measure('chats'), storage.measure('checkpoints')])
  expect(storage.sizes.chats).toBe(10)
  expect(storage.sizes.checkpoints).toBe(900 - 30 * 3)
})

test('a kind that takes long doesn’t keep the others waiting, and two opens share its measuring', async () => {
  const { open, opened } = gate()
  const listed: string[] = []
  const storage = new StorageSizes(folders, nothing, {
    lstat,
    readdir: async (path) => {
      listed.push(path)
      if (path.endsWith('checkpoints')) await opened
      return disk.readdir(path)
    },
  })
  const first = storage.measure('checkpoints')
  const second = storage.measure('checkpoints')
  await storage.measure('chats')
  expect(storage.sizes).toMatchObject({ chats: 210, checkpoints: null })
  open()
  await Promise.all([first, second])
  expect(storage.sizes.checkpoints).toBe(900)
  expect(listed.filter((path) => path.endsWith('checkpoints'))).toHaveLength(1)
})

test('cleared while it’s measured, a kind ends with the size of what’s left', async () => {
  await save('preview/Cookies', 50)
  await save('preview/Cache/big', 5000)
  const { open, opened } = gate()
  const shown: (number | null)[] = []
  let slow = false
  const storage: StorageSizes = new StorageSizes(
    folders,
    async () => void shown.push(storage.sizes.previewData),
    {
      lstat: (async (path: string) => {
        const size = await lstat(path)
        if (slow) await opened
        return size
      }) as typeof lstat,
      readdir: disk.readdir,
    },
  )
  await storage.measure('previewData')
  slow = true
  const before = storage.measure('previewData')
  // The last size stays while it's measured again.
  expect(storage.sizes.previewData).toBe(5050)
  await rm(join(base, 'preview/Cache'), { recursive: true })
  slow = false
  storage.forget('previewData')
  expect(storage.sizes.previewData).toBeNull()
  await storage.measure('previewData')
  // The one from before the clear ends last, and says nothing.
  open()
  await before
  expect(storage.sizes.previewData).toBe(50)
  expect(shown).toEqual([5050, 50])
})

test('closing Settings stops the measuring, and the next open measures anew', async () => {
  const { open, opened } = gate()
  let looks = 0
  const storage = new StorageSizes(folders, nothing, {
    lstat: (async (path: string) => {
      looks++
      await opened
      return lstat(path)
    }) as typeof lstat,
    readdir: disk.readdir,
  })
  const first = storage.measure('checkpoints')
  while (looks === 0) await new Promise((resolve) => setTimeout(resolve, 1))
  storage.stop()
  const sofar = looks
  open()
  await first
  expect(looks).toBe(sofar)
  expect(storage.sizes.checkpoints).toBeNull()
  await storage.measure('checkpoints')
  expect(storage.sizes.checkpoints).toBe(900)
})
