import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import * as fs from 'node:fs'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import * as atomicFile from '../src/main/atomic-file'
import { unsentFile } from '../src/main/history-summary'
import { ProjectResources } from '../src/main/project-resources'
import type { ProjectTab as Tab } from '../src/main/tab'
import { flushUnsentSync, readUnsent, UnsentFile } from '../src/main/unsent-file'
import { createDraft, draftText, insertPieces, schema } from '../src/renderer/src/chat/draft'
import { MAX_UNSENT_CHARS } from '../src/shared/bounded'
import { ELECTRON_EXPORTS } from './electron-stand-in'

// The message typed and not sent is on disk beside its chat, so it's back when Gui is: these
// are the promises around that file (src/main/unsent-file.ts) and who writes and clears it.

const realRm = fs.rmSync
let userData = ''
mock.module('electron', () => ({
  ...ELECTRON_EXPORTS,
  app: { ...ELECTRON_EXPORTS.app, getPath: () => userData },
}))
const { ProjectTab } = await import('../src/main/tab')
const {
  chatReferences,
  claimHistoryFile,
  historyFile,
  listArchived,
  releaseHistoryFile,
  retireHistoryFile,
} = await import('../src/main/history')
const { retireProject, waitForRetiredProject } = await import('../src/main/project-handoff')
const { clearStorage } = await import('../src/main/storage')

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function chatFile() {
  userData = await mkdtemp(join(tmpdir(), 'gui-unsent-'))
  const folder = userData
  cleanups.push(() => rm(folder, { recursive: true, force: true }))
  await mkdir(join(userData, 'chats'))
  return join(userData, 'chats', '0123456789abcdef.json')
}

function unsent(file: string) {
  const kept = new UnsentFile(file)
  cleanups.push(() => kept.close())
  return kept
}

const json = (text: string) => JSON.stringify(createDraft(text).doc)
const words = (draft: string | null) =>
  draft === null ? null : draftText(schema.nodeFromJSON(JSON.parse(draft)))
const read = async (file: string) => words(await readUnsent(file))

async function until(done: () => boolean) {
  for (const end = Date.now() + 10_000; !done(); await sleep(5))
    if (Date.now() > end) throw new Error('never happened')
}

test('what was typed is there again, exactly, for its owner alone', async () => {
  const file = await chatFile()
  const text = '  First 👩‍👩‍👧 line\n\n日本語 with "quotes" \\ and trailing space '
  unsent(file).keep(json(text))
  await until(() => existsSync(unsentFile(file)))
  expect(await read(file)).toBe(text)
  if (process.platform !== 'win32') expect(statSync(unsentFile(file)).mode & 0o777).toBe(0o600)
  // The chat's own file isn't touched for it, nor made.
  expect(readdirSync(join(userData, 'chats'))).toEqual(['0123456789abcdef.draft.json'])
})

test('typing writes about once a second, and what was typed last is on disk soon after', async () => {
  const file = await chatFile()
  const writes = spyOn(atomicFile, 'writeTemp')
  cleanups.push(() => writes.mockRestore())
  writes.mockClear()
  const kept = unsent(file)
  const start = performance.now()
  let text = ''
  while (performance.now() - start < 2200) {
    text += 'x'
    kept.keep(json(text))
    await sleep(20)
  }
  const seconds = (performance.now() - start) / 1000
  expect(writes.mock.calls.length).toBeGreaterThanOrEqual(2)
  expect(writes.mock.calls.length).toBeLessThanOrEqual(Math.ceil(seconds) + 1)
  await until(() => readFileSync(unsentFile(file), 'utf8').includes(text))
})

test('an emptied box leaves nothing on disk, at once', async () => {
  const file = await chatFile()
  const kept = unsent(file)
  kept.keep(json('hunter2'))
  await until(() => existsSync(unsentFile(file)))
  // By itself, not only once the project closes or Gui quits.
  kept.keep(json(''))
  await until(() => !existsSync(unsentFile(file)))
  kept.keep(json('hunter2 again'))
  await until(() => existsSync(unsentFile(file)))
  await writeFile(`${unsentFile(file)}.tmp`, 'hunter2 cut off halfway')
  kept.keep(json(''))
  await kept.close()
  expect(readdirSync(join(userData, 'chats'))).toEqual([])
})

test('a sent message is gone before anything else runs, a write of it under way too', async () => {
  const file = await chatFile()
  const kept = unsent(file)
  kept.keep(json('send me'))
  await until(() => existsSync(unsentFile(file)))
  kept.sent()
  expect(existsSync(unsentFile(file))).toBe(false)
  // Now with its write on the way to the disk.
  const writes = spyOn(atomicFile, 'writeTemp')
  cleanups.push(() => writes.mockRestore())
  writes.mockClear()
  const other = unsent(join(userData, 'chats', 'fedcba9876543210.json'))
  other.keep(json('send me too'))
  while (writes.mock.calls.length === 0) await sleep(0)
  other.sent()
  await other.close()
  await kept.close()
  expect(readdirSync(join(userData, 'chats'))).toEqual([])
})

test('closing waits for the last words, and quitting writes them on the spot', async () => {
  const file = await chatFile()
  const closing = new UnsentFile(file)
  closing.keep(json('one'))
  await until(() => existsSync(unsentFile(file)))
  closing.keep(json('one two'))
  await closing.close()
  expect(await read(file)).toBe('one two')

  const quitting = unsent(file)
  quitting.keep(json('one two three'))
  void quitting.close()
  flushUnsentSync()
  expect(readFileSync(unsentFile(file), 'utf8')).toContain('one two three')
  // Nothing new to write: what's there is left alone.
  const before = statSync(unsentFile(file))
  flushUnsentSync()
  await quitting.close()
  expect(statSync(unsentFile(file)).ino).toBe(before.ino)
})

test('a project isn’t closed until its unsent message is on disk', async () => {
  const file = await chatFile()
  const events: string[] = []
  const resources = new ProjectResources({
    release: () => events.push(`release ${existsSync(unsentFile(file))}`),
    retire: () => {},
  })
  resources.claim(file)
  resources.unsent = new UnsentFile(file)
  resources.unsent.keep(json('one'))
  await resources.dispose()
  expect(events).toEqual(['release true'])
  expect(resources.unsent).toBeNull()
})

test('files come back with the words; markers of images and picks don’t', async () => {
  const file = await chatFile()
  let state = createDraft('Make')
  state = state.apply(insertPieces(state, 'pick', ['a', 'b']))
  state = state.apply(state.tr.insertText('like'))
  state = state.apply(insertPieces(state, 'image', ['c']))
  state = state.apply(state.tr.insertText('from'))
  state = state.apply(insertPieces(state, 'file', ['/Users/me/brief.pdf']))
  const kept = unsent(file)
  kept.keep(JSON.stringify(state.doc))
  kept.flushSync()
  const doc = schema.nodeFromJSON(JSON.parse((await readUnsent(file)) ?? ''))
  doc.check()
  expect(draftText(doc)).toBe('Make like from ￼ ')
  expect(JSON.stringify(doc)).toContain('/Users/me/brief.pdf')
  expect(doc.firstChild?.childCount).toBe(3)
  // Nothing but markers is nothing to bring back.
  const only = createDraft('')
  kept.keep(JSON.stringify(only.apply(insertPieces(only, 'image', ['c'])).doc))
  kept.flushSync()
  expect(await readUnsent(file)).toBeNull()
})

test('a damaged or newer file is no message, and what’s in it is never logged', async () => {
  const file = await chatFile()
  const logged = spyOn(console, 'error').mockImplementation(() => {})
  cleanups.push(() => logged.mockRestore())
  const doc = json('hunter2')
  const whole = `{"version":1,"draft":${doc}}`
  for (const text of [
    '',
    'null',
    'hunter2',
    whole.slice(0, -9),
    whole.replace('1', '2'),
    whole.replace('"doc"', '"dog"'),
    whole.replace('"paragraph"', '"heading"'),
    whole.replace('"text":"hunter2"', '"text":7'),
    '{"version":1,"draft":{"type":"doc","content":[null]}}',
    '{"version":1,"draft":{"type":"doc","content":[]}}',
  ]) {
    await writeFile(unsentFile(file), text)
    expect(await readUnsent(file)).toBeNull()
  }
  // The next words replace it.
  const kept = unsent(file)
  kept.keep(json('fresh'))
  kept.flushSync()
  expect(await read(file)).toBe('fresh')
  expect(logged).not.toHaveBeenCalled()
})

test('a megabyte is kept, and past the cap nothing is, not an older version either', async () => {
  const file = await chatFile()
  const kept = unsent(file)
  const long = '👋 words and words\n'.repeat(55_000)
  kept.keep(json(long))
  kept.flushSync()
  expect(await read(file)).toBe(long)
  kept.keep(json('x'.repeat(MAX_UNSENT_CHARS)))
  kept.flushSync()
  expect(existsSync(unsentFile(file))).toBe(false)
})

test('a disk that can’t be written says so once, without the words, and is tried again', async () => {
  const file = await chatFile()
  // A file where the folder should be: no write under it can work.
  const blocked = join(userData, 'blocked')
  await writeFile(blocked, '')
  const logged = spyOn(console, 'error').mockImplementation(() => {})
  cleanups.push(() => logged.mockRestore())
  const kept = unsent(join(blocked, 'chat.json'))
  kept.keep(json('hunter2'))
  kept.flushSync()
  kept.keep(json('hunter2 more'))
  kept.flushSync()
  expect(logged).toHaveBeenCalledTimes(1)
  expect(logged.mock.calls.flat().map(String).join()).not.toContain('hunter2')
  await rm(blocked)
  await kept.close()
  expect(await read(join(blocked, 'chat.json'))).toBe('hunter2 more')
  expect(await read(file)).toBeNull()
})

test('it’s no chat of its own, and goes with the chats when they’re cleared, unless open', async () => {
  await chatFile()
  const root = join(userData, 'project')
  const other = join(userData, 'other')
  await mkdir(root)
  await mkdir(other)
  const file = await claimHistoryFile(root)
  cleanups.push(() => releaseHistoryFile(file))
  const closed = await claimHistoryFile(other)
  releaseHistoryFile(closed)
  for (const each of [file, closed]) {
    const kept = new UnsentFile(each)
    kept.keep(json('not sent'))
    await kept.close()
  }
  expect(await listArchived(other)).toEqual([])
  expect(await chatReferences(other)).toEqual({ checkpoints: new Set(), recordings: new Set() })
  expect(await read(closed)).toBe('not sent')
  await clearStorage('chats', [root])
  expect(await read(file)).toBe('not sent')
  expect(existsSync(unsentFile(closed))).toBe(false)
})

/** A tab whose chat takes what it's sent, or doesn't, without the Electron views. */
function tabWith(kept: UnsentFile, taken: boolean) {
  const tab: Tab = Object.assign(Object.create(ProjectTab.prototype), {
    unsent: {},
    resources: {
      chat: { send: () => taken, meta: { agentId: 'claude', commands: [] } },
      recordings: { attachments: async () => [], retain: () => {} },
      unsent: kept,
      generation: 0,
      stillCurrent: () => true,
    },
    panel: { untuck: () => false },
  })
  return tab
}

test('sending clears the box’s message on disk, and only that one', async () => {
  const file = await chatFile()
  const kept = unsent(file)
  const onDisk = () => {
    kept.flushSync()
    return existsSync(unsentFile(file))
  }
  const refusing = tabWith(kept, false)
  refusing.keepUnsent('draft', json('hello'))
  expect(await refusing.sendChatMessage('hello', [], [], null, false, true)).toBe(false)
  expect(onDisk()).toBe(true)

  const tab = tabWith(kept, true)
  tab.keepUnsent('draft', json('hello'))
  // The canvas's own message, with something else in the box.
  expect(await tab.sendChatMessage('Start with a landing page', [])).toBe(true)
  expect(onDisk()).toBe(true)
  // Something typed while the message was on its way stays.
  const sending = tab.sendChatMessage('hello', [], [], null, false, true)
  tab.keepUnsent('draft', json('hello and more'))
  expect(await sending).toBe(true)
  expect(onDisk()).toBe(true)
  expect(await read(file)).toBe('hello and more')
  expect(await tab.sendChatMessage('hello and more', [], [], null, false, true)).toBe(true)
  expect(existsSync(unsentFile(file))).toBe(false)
  // Nor does a chat page that has to load again get it.
  expect(Reflect.get(tab, 'unsent')).toEqual({})
})

// Claude Code's adapter refuses /clear. It's what New chat does, which asks before it stops a reply.
test('/clear starts a new chat instead of going to Claude, and clears the box', async () => {
  const file = await chatFile()
  const kept = unsent(file)
  const tab = tabWith(kept, false)
  const { chat } = Reflect.get(tab, 'resources') as unknown as { chat: object }
  const did: string[] = []
  const meta = { agentId: 'claude', commands: [], status: 'idle', queue: [] }
  Object.assign(chat, { meta, send: () => did.push('sent') > 0, reset: () => did.push('new chat') })
  Object.assign(tab, {
    sendChat: (_event: unknown, command: string) => did.push(`asks ${command}`),
  })
  const type = async (text: string) => {
    tab.keepUnsent('draft', json(text))
    expect(await tab.sendChatMessage(text, [], [], null, false, true)).toBe(true)
    kept.flushSync()
    expect(existsSync(unsentFile(file))).toBe(false)
    return did.splice(0)
  }
  expect(await type('/clear')).toEqual(['new chat'])
  expect(await type('/clear the hero')).toEqual(['sent'])
  meta.status = 'working'
  expect(await type('/clear')).toEqual(['asks newChat'])
  meta.agentId = 'codex'
  expect(await type('/new')).toEqual(['sent'])
})

test('a box written in while the project opens keeps those words, and an empty one gets the old', async () => {
  const file = await chatFile()
  const kept = unsent(file)
  expect(kept.start(undefined, json('left'))).toBe(json('left'))
  expect(kept.start(json(''), json('left'))).toBe(json('left'))
  expect(kept.start(undefined, null)).toBeUndefined()
  await kept.close()
  expect(existsSync(unsentFile(file))).toBe(false)
  expect(kept.start(json('typed'), json('left'))).toBe(json('typed'))
  await kept.close()
  expect(await read(file)).toBe('typed')
})

/** A start-screen tab: openings are the real ones, up to `attach`, which stands in for the chat. */
function startTab(attach: (root: string, file: string) => Promise<unknown>) {
  const sent: { unsent?: unknown }[] = []
  const tab: Tab = Object.assign(Object.create(ProjectTab.prototype), {
    unsent: {},
    state: {
      agentId: 'claude',
      project: null,
      remote: null,
      preview: { viewport: 'desktop', url: null },
    },
    panel: { syncSeen: () => true, float: () => null },
    problems: { clear: () => {} },
    inspector: { clearHighlight: async () => {}, takeNotes: () => {} },
    declineOpenRequest: () => {},
    ensurePreviewPartition: () => {},
    setPreviewVisible: () => {},
    readBranch: async () => null,
    openNames: async () => ({ close: () => {} }),
    patch: () => {},
    createProjectResources: () =>
      new ProjectResources({ release: releaseHistoryFile, retire: retireHistoryFile }),
    disposeProjectResources: () => {
      const root = tab.projectRoot
      Reflect.set(tab, 'opening', null)
      return retireProject(root, Reflect.get(tab, 'resources').dispose())
    },
    attachChat: (root: string, file: string) => attach(root, file),
    sendChat: (_channel: string, snapshot: { unsent?: unknown }) => sent.push(snapshot),
  })
  Reflect.set(tab, 'resources', Reflect.get(tab, 'createProjectResources')())
  return { tab, sent }
}

test('what was written for one project never lands in the next one its tab opens', async () => {
  await chatFile()
  const [a, b] = await Promise.all(
    ['a', 'b'].map(async (name) => {
      await mkdir(join(userData, name))
      return realpath(join(userData, name))
    }),
  )
  if (!a || !b) throw new Error('no folders')
  let opened: string | undefined
  const { tab, sent } = startTab(async (_root, file) => {
    const resources: ProjectResources = Reflect.get(tab, 'resources')
    resources.attachHistory(_root, file)
    resources.unsent = new UnsentFile(file)
    const unsentNow = Reflect.get(tab, 'unsent')
    opened = resources.unsent.start(unsentNow.draft, await readUnsent(file))
    if (opened) unsentNow.draft = opened
    throw new Error('the last step failed')
  })
  const open = async (root: string) => {
    opened = undefined
    // Not `rejects`, which waits for it before anyone can write.
    const failed = await tab.openProject(root).catch((error: Error) => error.message)
    expect(failed).toBe('the last step failed')
    await waitForRetiredProject(root)
  }
  const emptied = () => sent.splice(0).filter(({ unsent }) => unsent === null).length
  await writeFile(unsentFile(await historyFile(b)), `{"version":1,"draft":${json('words for B')}}`)

  // A opens, someone writes in it at once, and its last step fails.
  const opening = open(a)
  tab.keepUnsent('draft', json('words for A'))
  await opening
  expect(await read(await historyFile(a))).toBe('words for A')
  expect(emptied()).toBe(1)
  // What the page still had to say was A's; then it says its box is empty.
  tab.keepUnsent('draft', json('words for A, late'))
  expect(Reflect.get(tab, 'unsent')).toEqual({})
  tab.keepUnsent('draft', json(''))
  tab.keepUnsent('attachments', '[]')
  expect(Reflect.get(tab, 'unsent')).toEqual({ attachments: '[]' })
  await open(b)
  expect(words(opened ?? null)).toBe('words for B')
  expect(await read(await historyFile(b))).toBe('words for B')
  tab.keepUnsent('draft', json(''))
  await open(a)
  expect(words(opened ?? null)).toBe('words for A')
})

test('a message sent while the project opens waits for its chat, and isn’t taken without one', async () => {
  await chatFile()
  const took: string[] = []
  /** The opening's last step, the real one up to the chat it makes, with a message sent in it. */
  const sentWhileOpening = async (name: string, how: { hold?: boolean; closes?: boolean } = {}) => {
    const root = join(userData, name)
    await mkdir(root)
    const file = await claimHistoryFile(root)
    const { tab } = startTab(async () => null)
    Reflect.deleteProperty(tab, 'attachChat')
    const resources: ProjectResources = Reflect.get(tab, 'resources')
    cleanups.push(() => resources.dispose())
    resources.claim(file)
    const send = (text: string) => took.push(text) > 0
    Object.assign(tab, {
      opening: root,
      panel: { untuck: () => false },
      createPreviewTools: () => ({}),
      startChat: () => {
        resources.chat = {
          send,
          takesImages: () => true,
          dispose: async () => {},
          meta: { agentId: 'claude', commands: [] },
        } as never
      },
    })
    tab.keepUnsent('draft', json('hello'))
    const sending = tab.sendChatMessage('hello', [], [], null, false, true)
    await sleep(0)
    expect(took).toEqual([])
    if (how.closes) void resources.dispose()
    const opening = [root, file, null, resources, () => resources.active, null, how.hold === true]
    await Reflect.apply(Reflect.get(tab, 'attachChat'), tab, opening)
    const box = words(Reflect.get(tab, 'unsent').draft ?? null)
    return { taken: await sending, box, left: () => Reflect.get(tab, 'unsent') }
  }

  // Closed, or open without its chat (an agent outside Gui opened it): it stays in the box.
  const closed = await sentWhileOpening('closed', { closes: true })
  expect(closed.taken).toBe(false)
  expect(closed.box).toBe('hello')
  const held = await sentWhileOpening('held', { hold: true })
  expect(held.taken).toBe(false)
  expect(held.box).toBe('hello')
  expect(took).toEqual([])

  const open = await sentWhileOpening('open')
  expect(open.taken).toBe(true)
  expect(took).toEqual(['hello'])
  expect(open.left()).toEqual({})
  // A start screen has no chat coming: nothing waits.
  const { tab } = startTab(async () => null)
  Reflect.set(tab, 'opening', null)
  expect(await tab.sendChatMessage('hello', [])).toBe(false)
})

test('words written while an opening fails early wait in the box for that project alone', async () => {
  await chatFile()
  const { tab, sent } = startTab(async () => {
    throw new Error('no chat yet')
  })
  const open = async (root: string) =>
    expect(await tab.openProject(root).catch((error: Error) => error.message)).toBe('no chat yet')
  const [a, b] = [join(await realpath(userData), 'a'), join(await realpath(userData), 'b')]
  await Promise.all([mkdir(a), mkdir(b)])
  const first = open(a)
  tab.keepUnsent('draft', json('for A'))
  await first
  await open(a)
  expect(sent).toEqual([])
  expect(words(Reflect.get(tab, 'unsent').draft)).toBe('for A')
  await open(b)
  expect(sent.map(({ unsent }) => unsent)).toEqual([null])
  expect(Reflect.get(tab, 'unsent')).toEqual({})
  // A chat page that loads again starts empty, and is heard from then on.
  tab.getChat()
  tab.keepUnsent('draft', json('for B'))
  expect(words(Reflect.get(tab, 'unsent').draft)).toBe('for B')
})

test('a sent message another program holds on to is deleted a moment later, once', async () => {
  const file = await chatFile()
  const kept = unsent(file)
  spyOn(console, 'error').mockImplementation(() => {})
  const remove = spyOn(fs, 'rmSync')
  cleanups.push(() => remove.mockRestore())
  let held = 0
  remove.mockImplementation((path, options) => {
    if (String(path).endsWith('.draft.json') && held-- > 0) throw new Error('EBUSY')
    realRm(path, options)
  })
  kept.keep(json('hello'))
  await until(() => existsSync(unsentFile(file)))
  held = 1
  kept.sent()
  expect(existsSync(unsentFile(file))).toBe(true)
  // The page saying its box is empty changes nothing, and nothing else will be said.
  kept.keep(json(''))
  await until(() => !existsSync(unsentFile(file)))

  // Held for good: one more try, then none until the box says something, or closes.
  kept.keep(json('again'))
  await until(() => existsSync(unsentFile(file)))
  held = 100
  kept.sent()
  await until(() => held === 98)
  await sleep(1500)
  expect(held).toBe(98)
  held = 0
  kept.keep(json(''))
  await until(() => !existsSync(unsentFile(file)))

  // Closed while it's held: the next tab's words in that file are left alone.
  const closing = new UnsentFile(file)
  closing.keep(json('old'))
  await until(() => existsSync(unsentFile(file)))
  held = 1
  closing.keep(json(''))
  await closing.close()
  held = 0
  await writeFile(unsentFile(file), 'the next tab')
  await sleep(1500)
  expect(existsSync(unsentFile(file))).toBe(true)
}, 30_000)
