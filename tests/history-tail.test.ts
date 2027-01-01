import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  truncate,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { SavedChat } from '../src/main/history'
import { serializeHistory, snapshotHistory, streamingTurn } from '../src/main/history-format'
import { settleHistory } from '../src/main/history-record'
import { tailFile } from '../src/main/history-summary'
import { HistoryWriter } from '../src/main/history-writer'
import type { Turn, TurnItem } from '../src/shared/types'

let userData = ''
mock.module('electron', () => ({ app: { getPath: () => userData }, session: {} }))
const {
  chatReferences,
  claimHistoryFile,
  claimedHistoryFiles,
  listArchived,
  loadArchived,
  loadHistory,
  releaseHistoryFile,
  retireHistoryFile,
} = await import('../src/main/history')
const { clearStorage } = await import('../src/main/storage')

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const file of claimedHistoryFiles()) releaseHistoryFile(file)
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

async function project() {
  userData = await mkdtemp(join(tmpdir(), 'gui-history-tail-'))
  const folder = userData
  cleanups.push(() => rm(folder, { recursive: true, force: true }))
  const root = join(userData, 'project')
  await mkdir(root)
  return { root, file: await claimHistoryFile(root) }
}

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const text = (id: string, words: string): TurnItem => ({ kind: 'text', id, text: words })
const turn = (index: number, status: Turn['status'] = 'done'): Turn => ({
  id: uuid(index),
  index,
  prompt: `Message ${index}`,
  context: [],
  items: [text('first', `Reply ${index}`)],
  status,
  error: null,
  startedAt: index,
  endedAt: status === 'running' ? null : index,
  changes: null,
  reverted: false,
})

/** Three finished turns and one under way, 100 KB of it unless it's to be `small`. */
function chat({ small = false } = {}): SavedChat {
  const turns = [turn(1), turn(2), turn(3), turn(4, 'running')]
  if (!small) turns[0].prompt = 'x'.repeat(100_000)
  return {
    version: 1,
    id: uuid(99),
    createdAt: 1,
    agentId: 'claude',
    sessionId: null,
    turns,
    checkpoints: Object.fromEntries(turns.map(({ id }) => [id, { before: 'aaaa', after: null }])),
    redo: null,
    commands: {},
  }
}

/** Saves, and waits until it's written. */
async function save(writer: HistoryWriter) {
  writer.save()
  // biome-ignore lint/complexity/useLiteralKeys: private, and there's nothing else to wait for
  await writer['task']
}

const running = (state: SavedChat) => state.turns.at(-1) as Turn
const reply = (state: SavedChat, words: string) => running(state).items.push(text(words, words))
const exists = (file: string) => stat(file).then(Boolean, () => false)
/** What opening `state` again gives, as saved. */
const opened = (state: SavedChat) => JSON.parse(JSON.stringify(settleHistory(snapshot(state))))
const snapshot = (state: SavedChat) => JSON.parse(JSON.stringify(snapshotHistory(state)))
const load = async (file: string) => JSON.parse(JSON.stringify(await loadHistory(file)))

test('a streaming reply saves its own turn, not the whole chat again', async () => {
  const { file } = await project()
  const state = chat()
  const writer = new HistoryWriter(file, () => state)
  await save(writer)
  const whole = await stat(file)
  let written = 0
  for (let n = 0; n < 5; n++) {
    reply(state, `word ${n}`)
    await save(writer)
    written += (await stat(tailFile(file))).size
    expect((await stat(file)).ino).toBe(whole.ino)
    expect(await load(file)).toEqual(opened(state))
  }
  expect(written).toBeLessThan(10_000)

  Object.assign(running(state), { status: 'done', endedAt: 9 })
  await save(writer)
  expect(await exists(tailFile(file))).toBe(false)
  expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(snapshot(state))
})

test('a chat under 100 KB is written whole for every save, as ever', async () => {
  const { file } = await project()
  const state = chat({ small: true })
  const writer = new HistoryWriter(file, () => state)
  for (let n = 0; n < 3; n++) {
    reply(state, `word ${n}`)
    await save(writer)
    expect(await readFile(file, 'utf8')).toBe(serializeHistory(state))
    expect(await exists(tailFile(file))).toBe(false)
  }
  // Until it has grown.
  reply(state, 'x'.repeat(100_000))
  await save(writer)
  expect(await exists(tailFile(file))).toBe(false)
  reply(state, 'more')
  await save(writer)
  expect(await exists(tailFile(file))).toBe(true)
})

const picked = { kind: 'element', url: 'http://localhost/?token=1' } as never
const changes: Record<string, (state: SavedChat) => void> = {
  'a queued message': (state) => {
    const message = { id: uuid(7), prompt: 'Next', context: [], attachments: [], recordings: [] }
    state.queue = [{ message, images: [], selection: [], viewport: null }]
  },
  'the title': (state) => {
    state.title = 'Named'
  },
  'the session': (state) => {
    state.sessionId = 'session'
  },
  'its instructions': (state) => {
    state.primed = true
  },
  'the running turn’s checkpoint': (state) => {
    state.checkpoints[uuid(4)].after = 'bbbb'
  },
  'an earlier checkpoint': (state) => {
    state.checkpoints[uuid(1)] = { before: 'aaaa', after: 'cccc' }
  },
  redo: (state) => {
    state.redo = { sha: 'dddd', paths: ['a'], turnIds: [uuid(1)] }
  },
  commands: (state) => {
    state.commands = { claude: [{ name: 'init', description: 'Starts', hint: null }] }
  },
  versions: (state) => {
    const version = { id: uuid(8), sha: 'eeee', kind: 'named', name: 'One', createdAt: 1 } as const
    state.versions = [{ ...version, changes: null }]
  },
  'an undone turn': (state) => {
    state.turns[1].reverted = true
  },
  'a subagent of an earlier turn': (state) => {
    state.turns[2].items.push(text('late', 'late'))
  },
  'a word deep in an earlier turn': (state) => {
    state.turns[0].items[0] = text('first', 'Edited')
  },
  'a turn removed': (state) => {
    state.turns.splice(1, 1)
  },
  'a turn added': (state) => {
    state.turns.push(turn(5))
  },
  'the running turn’s clip': (state) => {
    running(state).recordings = []
  },
  'the running turn’s picks': (state) => {
    running(state).context.push(picked)
  },
  'the running turn’s files': (state) => {
    running(state).changes = [{ path: 'a', status: 'added', additions: 1, deletions: 0 }]
  },
  'the running turn’s end': (state) => {
    Object.assign(running(state), { status: 'cancelled', endedAt: 5 })
  },
}

for (const [name, change] of Object.entries(changes)) {
  test(`${name} goes into the chat’s file, announced or not`, async () => {
    const { file } = await project()
    const state = chat()
    const writer = new HistoryWriter(file, () => state)
    await save(writer)
    reply(state, 'streamed')
    await save(writer)
    expect(await exists(tailFile(file))).toBe(true)
    change(state)
    await save(writer)
    expect(await exists(tailFile(file))).toBe(false)
    expect(await readFile(file, 'utf8')).toBe(serializeHistory(state))
    expect(await load(file)).toEqual(opened(state))
  })
}

test('what isn’t saved doesn’t cost a whole save, and a query string counts as saved', () => {
  const state = chat()
  state.turns[0].context.push(picked)
  const base = snapshotHistory(state)
  state.turns[0].preview = { before: 'data:', after: null }
  running(state).stoppedByUser = true
  reply(state, 'streamed')
  expect(streamingTurn(state, base)).toBe(running(state))
  state.turns[0].context[0] = { ...state.turns[0].context[0], url: 'http://localhost/other' }
  expect(streamingTurn(state, base)).toBeNull()
})

// This one and the next save and load hundreds of times: 1 to 3 seconds on GitHub's computers,
// and once, on a slow one, over the usual 5.
test('any mix of changes and saves opens again as it was at the last save', async () => {
  const { file } = await project()
  // The same mix every run.
  let seed = 7
  const random = (max: number) => {
    seed = (seed * 48271) % 2147483647
    return seed % max
  }
  const state = chat()
  const writer = new HistoryWriter(file, () => state)
  const all = Object.values(changes)
  let tails = 0
  for (let n = 0; n < 150; n++) {
    if (random(3) > 0) reply(state, `word ${n}`)
    else if (random(2) > 0) all[random(all.length)](state)
    if (running(state).status !== 'running' || state.turns.length < 3) {
      state.turns.push({ ...turn(100 + n, 'running') })
      state.checkpoints[uuid(100 + n)] = { before: 'aaaa', after: null }
    }
    // The table's changes are of the turns it starts with.
    state.checkpoints[uuid(4)] ??= { before: 'aaaa', after: null }
    await save(writer)
    if (await exists(tailFile(file))) tails++
    expect(await load(file)).toEqual(opened(state))
  }
  expect(tails).toBeGreaterThan(20)
}, 30_000)

test('whatever a crash leaves of the two files, neither is matched with another’s', async () => {
  const { file } = await project()
  const at = (kind: string, n: number) => join(dirname(file), `${kind}-${n}`)
  const state = chat()
  const writer = new HistoryWriter(file, () => state)
  const wholes: unknown[] = []
  const tails: unknown[] = []
  for (let n = 0; n < 3; n++) {
    // Each whole save differs from the last, and each tail from its file.
    state.title = `Whole ${n}`
    await save(writer)
    await copyFile(file, at('whole', n))
    wholes.push(opened(state))
    reply(state, `word ${n}`)
    await save(writer)
    await copyFile(tailFile(file), at('tail', n))
    tails.push(opened(state))
  }
  for (let whole = 0; whole < 3; whole++) {
    await copyFile(at('whole', whole), file)
    // Between the two writes, and after a deleted tail.
    await rm(tailFile(file), { force: true })
    expect(await load(file)).toEqual(wholes[whole])
    for (let tail = 0; tail < 3; tail++) {
      await copyFile(at('tail', tail), tailFile(file))
      expect(await load(file)).toEqual(tail === whole ? tails[tail] : wholes[whole])
    }
    // A tail cut short, or not one at all, costs nothing but itself.
    await copyFile(at('tail', whole), tailFile(file))
    const { size } = await stat(tailFile(file))
    for (const length of [size - 1, size >> 1, 1, 0]) {
      await truncate(tailFile(file), length)
      expect(await load(file)).toEqual(wholes[whole])
    }
    const named = JSON.parse(await readFile(at('tail', whole), 'utf8'))
    delete named.items
    for (const odd of [null, [], 'x', named, { ...named, items: [null] }, { ...named, items: 1 }]) {
      await writeFile(tailFile(file), JSON.stringify(odd))
      expect(await load(file)).toEqual(wholes[whole])
    }
    await rm(tailFile(file))
    await mkdir(tailFile(file))
    expect(await load(file)).toEqual(wholes[whole])
    await rm(tailFile(file), { recursive: true })
  }
  // None of it was taken for a damaged chat.
  expect((await readdir(dirname(file))).filter((name) => name.includes('corrupt'))).toEqual([])
}, 30_000)

test('a tail goes with its file by content, whatever the file system says of the file', async () => {
  const { file } = await project()
  const state = chat()
  const writer = new HistoryWriter(file, () => state)
  await save(writer)
  reply(state, 'streamed')
  await save(writer)
  // Moved to another disk, restored from a backup, a coarse clock: another inode and time.
  await copyFile(file, `${file}.copy`)
  await rm(file)
  await copyFile(`${file}.copy`, file)
  await utimes(file, 1, 1)
  expect(await load(file)).toEqual(opened(state))
  // A chat an older Gui went on with is another file, so an old tail can't reach into it.
  await writeFile(file, JSON.stringify({ ...snapshot(state), title: 'Older' }))
  reply(state, 'never saved')
  expect((await load(file)).turns.at(-1).items).toHaveLength(2)
})

test('a chat file that was removed or replaced meanwhile is written whole again', async () => {
  const { file } = await project()
  const state = chat()
  const writer = new HistoryWriter(file, () => state)
  await save(writer)
  for (const change of [() => rm(file), () => writeFile(file, '{}')]) {
    reply(state, 'streamed')
    await save(writer)
    expect(await exists(tailFile(file))).toBe(true)
    await change()
    reply(state, 'more')
    await save(writer)
    expect(await exists(tailFile(file))).toBe(false)
    expect(await load(file)).toEqual(opened(state))
  }
})

test('during a long reply the chat’s own file is never much more than 15 seconds behind', async () => {
  const { file } = await project()
  const state = chat()
  let later = 0
  const now = performance.now.bind(performance)
  const clock = spyOn(performance, 'now').mockImplementation(() => now() + later)
  cleanups.push(() => clock.mockRestore())
  const writer = new HistoryWriter(file, () => state)
  /** Whether a save `seconds` on wrote the whole chat: all an older Gui would read. */
  const wholeAfter = async (seconds: number) => {
    later += seconds * 1000
    reply(state, `${later}`)
    await save(writer)
    return (await readFile(file, 'utf8')) === serializeHistory(state)
  }
  expect(await wholeAfter(0)).toBe(true)
  for (let round = 0; round < 3; round++) {
    expect(await wholeAfter(1)).toBe(false)
    expect(await wholeAfter(12)).toBe(false)
    expect(await wholeAfter(3)).toBe(true)
  }
})

test('closing or quitting mid-reply writes the whole file, even with no change announced', async () => {
  for (const end of ['close', 'saveSync'] as const) {
    const { file } = await project()
    const state = chat()
    const writer = new HistoryWriter(file, () => state)
    await save(writer)
    reply(state, 'streamed')
    await save(writer)
    expect(await exists(tailFile(file))).toBe(true)
    await writer[end]()
    expect(await readFile(file, 'utf8')).toBe(serializeHistory(state))
    // Quitting may leave the tail behind, but nothing reads it any more.
    if (end === 'close') expect(await exists(tailFile(file))).toBe(false)
    expect(await load(file)).toEqual(opened(state))
  }
})

test('quitting while a tail is on its way keeps what quit saved', async () => {
  const { file } = await project()
  const state = chat()
  const writer = new HistoryWriter(file, () => state)
  await save(writer)
  reply(state, 'streamed')
  writer.save()
  reply(state, 'last word')
  writer.saveSync()
  await writer.close()
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(snapshot(state))
  expect((await readdir(dirname(file))).filter((name) => name.endsWith('.tmp'))).toEqual([])
})

test('a tail that can’t be written falls back to the whole chat at once', async () => {
  const { file } = await project()
  const state = chat()
  const writer = new HistoryWriter(file, () => state)
  await save(writer)
  // Nothing can be renamed over a folder with something in it.
  await mkdir(join(tailFile(file), 'x'), { recursive: true })
  for (const word of ['streamed', 'more']) {
    reply(state, word)
    await save(writer)
    expect(await readFile(file, 'utf8')).toBe(serializeHistory(state))
  }
})

test('a chat a crash left mid-reply opens, is archived and is cleaned up with its tail', async () => {
  const { root, file } = await project()
  const second = await claimHistoryFile(root)
  const states = [chat(), { ...chat(), id: uuid(98) }]
  for (const [index, each] of [file, second].entries()) {
    const writer = new HistoryWriter(each, () => states[index])
    await save(writer)
    reply(states[index], `streamed ${index}`)
    await save(writer)
  }
  // Two tabs on one folder: each has its own.
  expect(await load(file)).toEqual(opened(states[0]))
  expect(await load(second)).toEqual(opened(states[1]))
  // The clean-ups that list the folder read the chats alone.
  expect((await chatReferences(root))?.checkpoints).toEqual(new Set(['aaaa']))
  // Clearing chat history leaves the open ones as they are, tails and all.
  await writeFile(join(dirname(file), 'other.tail.json'), '{}')
  await clearStorage('chats', [root])
  expect(await exists(join(dirname(file), 'other.tail.json'))).toBe(false)
  expect(await load(file)).toEqual(opened(states[0]))
  expect(await load(second)).toEqual(opened(states[1]))

  // The second tab's chat goes to the archive with what its tail had.
  await retireHistoryFile(root, second)
  expect((await listArchived(root)).map(({ id }) => id)).toEqual([uuid(98)])
  expect(JSON.parse(JSON.stringify(await loadArchived(root, uuid(98))))).toEqual(opened(states[1]))
  expect(await exists(tailFile(second))).toBe(false)

  // Opened again after the crash, its next save is whole and drops the old tail.
  const reopened = (await loadHistory(file)) as SavedChat
  const writer = new HistoryWriter(file, () => reopened, { saved: true })
  reopened.title = 'Going on'
  await save(writer)
  expect(await exists(tailFile(file))).toBe(false)
  expect(await load(file)).toEqual(opened(reopened))
})

test('a damaged chat is set aside together with its tail', async () => {
  const { root, file } = await project()
  const state = chat()
  const writer = new HistoryWriter(file, () => state)
  await save(writer)
  reply(state, 'streamed')
  await save(writer)
  const kept = await readFile(tailFile(file), 'utf8')
  await writeFile(file, '{damaged')
  const error = spyOn(console, 'error').mockImplementation(() => undefined)
  cleanups.push(() => error.mockRestore())
  expect(await loadHistory(file)).toBeNull()
  const names = await readdir(dirname(file))
  const aside = names.find((name) => /\.corrupt-\d+\.tail\.json$/.test(name))
  expect(await readFile(join(dirname(file), aside ?? ''), 'utf8')).toBe(kept)
  expect(await exists(tailFile(file))).toBe(false)
  // The clean-ups still hold back while there's something to recover.
  expect(await chatReferences(root)).toBeNull()
})
