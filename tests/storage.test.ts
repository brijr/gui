import { afterAll, expect, mock, spyOn, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const userData = await mkdtemp(join(tmpdir(), 'gui-storage-'))
afterAll(() => rm(userData, { recursive: true, force: true }))

const cleared: string[] = []
mock.module('electron', () => ({
  app: { getPath: () => userData },
  session: {
    fromPartition: (name: string) => ({
      clearStorageData: async () => {
        cleared.push(`${name}:data`)
      },
      clearCache: async () => {
        await new Promise((resolve) => setTimeout(resolve, 20))
        cleared.push(`${name}:cache`)
      },
    }),
  },
}))

const registry = await import('../src/main/device/registry')
const { historyFile } = await import('../src/main/history')
const { tailFile, unsentFile } = await import('../src/main/history-summary')
const { clearStorage, PREVIEW_PARTITION, REMOTE_PREVIEW_PARTITION } = await import(
  '../src/main/storage'
)

test('a phone that can’t be erased is said once the web’s data is cleared', async () => {
  const phones = spyOn(registry, 'erasePhones').mockRejectedValue(new Error('No phone'))
  await expect(clearStorage('previewData', [])).rejects.toThrow('No phone')
  phones.mockRestore()
  expect(cleared).toEqual([
    `${PREVIEW_PARTITION}:data`,
    `${REMOTE_PREVIEW_PARTITION}:data`,
    `${PREVIEW_PARTITION}:cache`,
    `${REMOTE_PREVIEW_PARTITION}:cache`,
  ])
})

test('clearing chats keeps sidecars for an open project before its history file is claimed', async () => {
  const openRoot = join(userData, 'projects', 'opening')
  const closedRoot = join(userData, 'projects', 'closed')
  await mkdir(join(userData, 'chats'), { recursive: true })
  const openMain = await historyFile(openRoot)
  const closedMain = await historyFile(closedRoot)
  const kept = [openMain, tailFile(openMain), unsentFile(openMain)]
  const removed = [closedMain, tailFile(closedMain), unsentFile(closedMain)]
  for (const file of [...kept, ...removed]) await writeFile(file, '{}')

  await clearStorage('chats', [openRoot])

  for (const file of kept) expect(existsSync(file)).toBe(true)
  for (const file of removed) expect(existsSync(file)).toBe(false)
})
