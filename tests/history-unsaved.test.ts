import { afterEach, expect, spyOn, test } from 'bun:test'
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SavedChat } from '../src/main/history'
import { HistoryWriter, unsavedReason } from '../src/main/history-writer'

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

const FOREVER = 1_000_000

/** A chat whose file can't be written while a folder stands in its place (`block`). */
async function setup(retryMs: number) {
  const folder = await mkdtemp(join(tmpdir(), 'gui-history-unsaved-'))
  const log = spyOn(console, 'error').mockImplementation(() => undefined)
  const file = join(folder, 'chat.json')
  const chat: SavedChat = {
    version: 1,
    id: '00000000-0000-4000-8000-000000000001',
    createdAt: 1,
    agentId: 'claude',
    sessionId: null,
    turns: [],
    checkpoints: {},
    redo: null,
  }
  const said: (string | null)[] = []
  let waiting: (() => void) | null = null
  const writer = new HistoryWriter(file, () => chat, {
    saved: true,
    retryMs,
    onUnsaved: (reason) => {
      said.push(reason)
      waiting?.()
    },
  })
  cleanups.push(async () => {
    await rm(file, { recursive: true, force: true })
    await writer.close()
    log.mockRestore()
    await rm(folder, { recursive: true, force: true })
  })
  return {
    folder,
    file,
    chat,
    writer,
    said,
    log,
    block: () => mkdir(join(file, 'in-the-way'), { recursive: true }),
    unblock: () => rm(file, { recursive: true }),
    save: async () => {
      writer.save()
      // biome-ignore lint/complexity/useLiteralKeys: private, and there's nothing else to wait for
      await writer['task']
    },
    until: async (done: () => boolean) => {
      while (!done()) await new Promise<void>((resolve) => (waiting = resolve))
    },
    title: async () => JSON.parse(await readFile(file, 'utf8')).title,
  }
}

test('one save that fails says nothing, nor does the next one that works', async () => {
  const { said, block, unblock, save, chat, title } = await setup(FOREVER)
  // Twice: a save that works starts the count over.
  for (const words of ['Kept', 'Kept again']) {
    await block()
    await save()
    await unblock()
    chat.title = words
    await save()
    expect(await title()).toBe(words)
    await unblock()
  }
  expect(said.filter(Boolean)).toEqual([])
})

test('a chat that can’t be saved says so, and is saved by itself once it can be', async () => {
  const { said, block, unblock, save, chat, title, until, log, folder } = await setup(20)
  await block()
  chat.title = 'The reply'
  await save()
  await until(() => said.length > 3)
  expect(new Set(said).size).toBe(1)
  expect(said[0]).toStartWith('Gui can’t save this chat')
  // Logged once, however long it goes on, and nothing left behind by the tries.
  expect(log).toHaveBeenCalledTimes(1)
  await unblock()
  await until(() => said.at(-1) === null)
  expect(await title()).toBe('The reply')
  expect((await readdir(folder)).filter((name) => name.includes('tmp'))).toEqual([])
  // And no more tries after that.
  const count = said.length
  await rm(join(folder, 'chat.json'))
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect(await readdir(folder)).not.toContain('chat.json')
  expect(said).toHaveLength(count)
})

test('closed while it can’t be saved, a chat is tried once more', async () => {
  const { writer, block, unblock, save, chat, title } = await setup(FOREVER)
  await block()
  await save()
  await unblock()
  chat.title = 'Closed'
  await writer.close()
  expect(await title()).toBe('Closed')
})

test('closed for good, a chat isn’t written later over what the project has by then', async () => {
  const { writer, said, block, unblock, save, folder } = await setup(20)
  await block()
  await save()
  const count = said.length
  await writer.close()
  await unblock()
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect(await readdir(folder)).toEqual([])
  expect(said).toHaveLength(count)
})

test('the reason names what helps, from the error or only its text', () => {
  const file = join('/data', 'chats', 'chat.json')
  for (const code of ['ENOSPC', 'EDQUOT']) {
    expect(unsavedReason(new Error(`${code}: no room, write`), file)).toStartWith(
      'Your disk is full',
    )
  }
  for (const code of ['EACCES', 'EPERM', 'EROFS']) {
    const error = new Error(`${code}: not allowed, open 'x'`)
    expect(unsavedReason(error, file, false)).toStartWith('Gui isn’t allowed to save')
    // Windows says so of a file another program holds, too.
    expect(unsavedReason(error, file, true)).toContain('another program is holding it, or')
    for (const windows of [true, false])
      expect(unsavedReason(error, file, windows)).toContain(join('/data', 'chats'))
  }
  expect(unsavedReason(new Error('Background work timed out.'), file)).toStartWith('Gui can’t save')
})
