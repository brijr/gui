// Isolated process: the Electron stub must not replace modules used by other fast tests.
import { mock } from 'bun:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

// What Undo and Redo do from the chat, with real files and real versions: which files, the
// question before an overwrite, and what the turn then says was left alone. The turns are text
// edits from the preview, which are recorded like an agent's but need none.

const userData = mkdtempSync(join(realpathSync(tmpdir()), 'gui-chat-undo-'))
/** The files each "Overwrite?" question listed, and what is answered: 0 goes on, 1 cancels. */
const asked: string[][] = []
let answer = 1
/** The last such question, word for word. */
let question = {}
class Stub extends EventEmitter {}
const noop = () => undefined
mock.module('electron', () => ({
  app: Object.assign(new Stub(), {
    isPackaged: false,
    getPath: () => userData,
    getAppPath: () => userData,
    getVersion: () => '0.0.0',
    whenReady: () => new Promise(noop),
  }),
  BrowserWindow: class extends Stub {
    static getAllWindows = () => []
    static getFocusedWindow = () => null
  },
  dialog: {
    showMessageBox: async (options: { message: string; detail: string; buttons: string[] }) => {
      question = { message: options.message, detail: options.detail, buttons: options.buttons }
      asked.push(options.detail.split('\n').flatMap((line) => /^ {2}(.*)/.exec(line)?.[1] ?? []))
      return { response: answer }
    },
    showErrorBox: noop,
  },
  shell: { openExternal: async () => undefined, showItemInFolder: noop },
  net: { fetch: async () => new Response('{}') },
  powerMonitor: new Stub(),
  powerSaveBlocker: {},
  autoUpdater: new Stub(),
  nativeImage: {
    createFromBuffer: () => ({}),
    createFromDataURL: () => ({}),
    createEmpty: () => ({}),
  },
  nativeTheme: Object.assign(new Stub(), { shouldUseDarkColors: false }),
  safeStorage: { isEncryptionAvailable: () => false },
  Menu: { buildFromTemplate: () => ({ popup: noop }) },
  clipboard: {},
  ipcMain: new Stub(),
  protocol: {},
  screen: {},
  session: {},
  systemPreferences: {},
  webContents: {},
  WebContentsView: class {},
  View: class {},
}))

const actualShellEnv = { ...(await import('../../src/main/shell-env')) }
mock.module('../../src/main/shell-env', () => ({
  ...actualShellEnv,
  getShellEnv: async () => ({ PATH: process.env.PATH }),
  addToPath: async () => {},
}))
const history = await import('../../src/main/history')
const { ChatController } = await import('../../src/main/chat')
const { Checkpoints, shadowRepoName } = await import('../../src/main/checkpoints')
const { settleHistory } = await import('../../src/main/history-record')

type Files = Record<string, string | null>
type Saved = Awaited<ReturnType<typeof history.loadHistory>>
type Layout = ConstructorParameters<typeof ChatController>[2]['layout']

async function open(name: string, files: Files, saved: Saved = null, layout?: Layout) {
  const root = join(userData, name)
  const put = (changes: Files) => {
    for (const [file, text] of Object.entries(changes)) {
      const path = join(root, file)
      rmSync(path, { recursive: true, force: true })
      if (text === null) continue
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, text)
    }
  }
  put(files)
  const env = {
    PATH: process.env.PATH,
    HOME: userData,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  }
  const file = await history.claimHistoryFile(root)
  const chat = new ChatController(root, new Checkpoints(root, join(userData, 'store'), env), {
    agentId: 'claude',
    docked: false,
    saved,
    layout,
    historyFile: file,
    recordings: { retain: noop, attachments: async () => [] } as never,
    toolAccess: () => null,
    viewport: () => null,
    startupReport: () => '',
  })
  return {
    chat,
    put,
    async turn(changes: Files) {
      const edit = { before: 'old', after: 'new' }
      const write = async () => {
        put(changes)
        return true
      }
      assert.equal(await chat.writeTextEdit(edit, join(root, 'app.ts'), write), true)
      return chat.snapshot().turns.at(-1)?.id ?? ''
    },
    has(expected: Files) {
      const now = Object.keys(expected).map((each) => {
        const path = join(root, each)
        return [each, existsSync(path) ? readFileSync(path, 'utf8') : null]
      })
      assert.deepEqual(Object.fromEntries(now), expected)
    },
    notes: (id: string) =>
      chat
        .snapshot()
        .turns.find((turn) => turn.id === id)
        ?.items.flatMap((item) => (item.kind === 'notice' ? [item.text] : [])),
    /** Closes the chat, and resolves to it as it was saved. */
    async close() {
      await chat.dispose()
      history.releaseHistoryFile(file)
      return settleHistory(JSON.parse(readFileSync(file, 'utf8')))
    },
  }
}

const unrecorded =
  'alone. Gui may not have a saved copy of what was there, or another program has it open.'

try {
  // A turn makes git stop ignoring a folder, and the next one works in it.
  {
    const start = {
      '.gitignore': 'data/\n',
      'app.ts': 'old\n',
      'data/a.txt': 'a\n',
      'data/b.txt': 'b\n',
    }
    const tab = await open('unignore', start)
    const first = await tab.turn({ '.gitignore': '', 'app.ts': 'first\n' })
    const second = await tab.turn({ 'data/b.txt': 'second\n', 'data/new.txt': 'second\n' })
    await tab.chat.restoreTurn(first)
    tab.has({ ...start, 'data/new.txt': null })
    assert.deepEqual(tab.notes(first), [`Undo left data ${unrecorded}`])
    assert.deepEqual(tab.notes(second), [])
    await tab.chat.redo()
    const redone = { '.gitignore': '', 'app.ts': 'first\n', 'data/a.txt': 'a\n' }
    tab.has({ ...redone, 'data/b.txt': 'second\n', 'data/new.txt': 'second\n' })
    // One at a time, and back with one Redo.
    await tab.chat.restoreTurn(second)
    tab.has({ ...redone, 'data/b.txt': 'b\n', 'data/new.txt': null })
    await tab.chat.restoreTurn(first)
    tab.has({ ...start, 'data/new.txt': null })
    await tab.chat.redo()
    tab.has({ ...redone, 'data/b.txt': 'second\n', 'data/new.txt': 'second\n' })
    // Nobody but the turns changed anything: no question, and the note is there once.
    assert.deepEqual(asked, [])
    assert.deepEqual(tab.notes(first), [`Undo left data ${unrecorded}`])
    await tab.close()
    console.log('Undoing a turn that un-ignored a folder passed.')
  }

  // A turn makes a folder of a file, and the user adds to it.
  {
    const tab = await open('swap', { 'app.ts': 'old\n', conf: 'old\n' })
    const id = await tab.turn({ 'app.ts': 'turn\n', conf: null, 'conf/index.ts': 'turn\n' })
    tab.put({ 'conf/mine.ts': 'mine\n' })
    await tab.chat.restoreTurn(id)
    const kept = { 'conf/index.ts': 'turn\n', 'conf/mine.ts': 'mine\n' }
    tab.has({ 'app.ts': 'old\n', ...kept })
    assert.deepEqual(tab.notes(id), [
      'Undo left conf alone. Files were added or changed there since, and they would be lost.',
    ])
    await tab.chat.redo()
    tab.has({ 'app.ts': 'turn\n', ...kept })
    assert.deepEqual(asked, [])
    await tab.close()
    console.log('Undoing a turn that made a folder of a file passed.')
  }

  // The user edited files since: the question lists those that would be overwritten, no others.
  {
    const start = { 'app.ts': 'old\n', 'b.ts': 'old\n', conf: 'old\n' }
    const tab = await open('asked', start)
    const turn = { 'app.ts': 'turn\n', 'b.ts': 'turn\n', conf: null, 'conf/index.ts': 'turn\n' }
    const id = await tab.turn(turn)
    const edited = { 'app.ts': 'mine\n', 'b.ts': 'old\n', 'conf/index.ts': 'mine\n' }
    tab.put(edited)
    await tab.chat.restoreTurn(id)
    assert.deepEqual(asked.splice(0), [['app.ts']])
    tab.has(edited)
    answer = 0
    await tab.chat.restoreTurn(id)
    assert.deepEqual(asked.splice(0), [['app.ts']])
    tab.has({ 'app.ts': 'old\n', 'b.ts': 'old\n', 'conf/index.ts': 'mine\n' })
    await tab.chat.redo()
    assert.deepEqual(asked, [])
    tab.has(edited)
    await tab.close()
    console.log('The question before an overwrite passed.')
  }

  // The same with a message sent since, about something else: the user's change is in the
  // version saved before that message, and Undo to here would still take it.
  {
    const start = { 'app.ts': 'old\n', 'b.ts': 'old\n' }
    const tab = await open('between', start)
    const first = await tab.turn({ 'app.ts': 'first\n' })
    tab.put({ 'app.ts': 'mine\n' })
    const second = await tab.turn({ 'b.ts': 'second\n' })
    const latest = { 'app.ts': 'mine\n', 'b.ts': 'second\n' }
    answer = 1
    await tab.chat.restoreTurn(first)
    assert.deepEqual(asked.splice(0), [['app.ts']])
    assert.deepEqual(question, {
      message: 'Overwrite changes made outside Gui?',
      detail:
        'These files changed after Gui last recorded them, for example in your editor:\n\n  app.ts\n\nUndoing replaces their contents, and those changes will be lost.',
      buttons: ['Undo Anyway', 'Cancel'],
    })
    tab.has(latest)
    // The newer message alone takes nothing of theirs, and neither does going on from there.
    answer = 0
    await tab.chat.restoreTurn(second)
    assert.deepEqual(asked, [])
    tab.has({ ...latest, 'b.ts': 'old\n' })
    await tab.chat.restoreTurn(first)
    assert.deepEqual(asked.splice(0), [['app.ts']])
    tab.has(start)
    // One Redo brings all of it back, theirs too, and Undo asks again.
    await tab.chat.redo()
    assert.deepEqual(asked, [])
    tab.has(latest)
    await tab.chat.restoreTurn(first)
    assert.deepEqual(asked.splice(0), [['app.ts']])
    tab.has(start)
    await tab.close()
    console.log('The question about changes between two messages passed.')
  }

  // What a turn (`turn`) or the user (`mine`) does in turn, and for each message, from the first,
  // which files Undo (to here) asks about.
  const histories: [string, Files, ({ turn: Files } | { mine: Files })[], string[][]][] = [
    [
      'the message since works on the same file',
      { a: '0' },
      [{ turn: { a: '1' } }, { mine: { a: '1 mine' } }, { turn: { a: '2 mine' } }],
      [['a'], []],
    ],
    [
      'changes in two places, to several files',
      { a: '0', b: '0', c: '0' },
      [
        { turn: { a: '1', b: '1' } },
        { mine: { a: 'mine', c: 'mine' } },
        { turn: { c: '2' } },
        { mine: { b: 'mine', c: 'mine 2' } },
        { turn: { d: '3' } },
      ],
      [['a', 'b', 'c'], ['c'], []],
    ],
    [
      'changes between two messages, and since the last',
      { a: '0', b: '0' },
      [
        { turn: { a: '1', b: '1' } },
        { mine: { a: 'mine' } },
        { turn: { c: '2' } },
        { mine: { b: 'mine' } },
      ],
      [['a', 'b'], []],
    ],
    [
      'a file is changed before the first message that touches it',
      { a: '0', b: '0' },
      [{ turn: { a: '1' } }, { mine: { b: 'mine', c: 'mine' } }, { turn: { b: '2', c: '2' } }],
      [[], []],
    ],
    [
      'files are deleted, renamed and changed that the message made',
      { a: '0', b: '0' },
      [
        { turn: { a: '1', b: '1', new: '1', gone: '1' } },
        { mine: { a: null, b: null, renamed: '1', new: 'mine', gone: null } },
        { turn: { c: '2' } },
      ],
      // `gone` wasn't there before the message either, and only the user has touched `renamed`.
      [['a', 'b', 'new'], []],
    ],
    [
      'a file the message deleted is put back',
      { a: '0', b: '0' },
      [{ turn: { a: null, b: null } }, { mine: { a: '0', b: 'mine' } }, { turn: { c: '2' } }],
      [['b'], []],
    ],
    [
      'a change is taken back again, by the user or a later message',
      { a: '0', b: '0', c: '0', d: '0', e: '0' },
      [
        { turn: { a: '1', b: '1', c: '1', d: '1', e: '1' } },
        { mine: { a: 'mine', b: 'mine', c: 'mine', d: 'mine', e: null } },
        { turn: { b: '1', c: null, e: '2' } },
        { mine: { a: '1' } },
        { turn: { f: '3' } },
        { mine: { d: '1' } },
      ],
      [[], [], []],
    ],
    [
      'the user changes a file again that a later message had put back',
      { a: '0' },
      [
        { turn: { a: '1' } },
        { mine: { a: 'mine' } },
        { turn: { a: '1' } },
        { mine: { a: 'mine' } },
        { turn: { b: '3' } },
      ],
      // Undoing the second puts back the very same change.
      [['a'], [], []],
    ],
    [
      'a later message brings back the change that another took away',
      { a: '0' },
      [
        { turn: { a: '1' } },
        { mine: { a: 'mine' } },
        { turn: { a: '1' } },
        { turn: { a: 'mine' } },
      ],
      [['a'], [], []],
    ],
    [
      'build output, ignored files and files no message touched change',
      { '.gitignore': 'gen/\n', a: '0', b: '0', 'dist/a.js': '0', 'gen/a.ts': '0' },
      [
        { turn: { a: '1', 'dist/a.js': '1', 'gen/a.ts': '1' } },
        { mine: { b: 'mine', 'dist/a.js': '2', 'gen/a.ts': '2', '.next/x': '2' } },
        { turn: { a: '2' } },
      ],
      [[], []],
    ],
    [
      'a generated file goes back and forth',
      { a: '0', 'next-env.d.ts': 'dev' },
      [
        { turn: { a: '1', 'next-env.d.ts': 'build' } },
        { mine: { 'next-env.d.ts': 'dev' } },
        { turn: { a: '2', 'next-env.d.ts': 'build' } },
        { mine: { 'next-env.d.ts': 'dev' } },
        { turn: { a: '3', 'next-env.d.ts': 'build' } },
      ],
      [[], [], []],
    ],
  ]
  for (const [i, [name, start, steps, expected]] of histories.entries()) {
    const tab = await open(`history-${i}`, start)
    const turns: string[] = []
    // What each file is like, and was before each message.
    const now: Files = { ...start }
    const before: { files: Files; touched: string[] }[] = []
    for (const step of steps) {
      if ('mine' in step) tab.put(step.mine)
      else {
        before.push({ files: { ...now }, touched: Object.keys(step.turn) })
        turns.push(await tab.turn(step.turn))
      }
      Object.assign(now, 'mine' in step ? step.mine : step.turn)
    }
    for (const [message, files] of expected.entries()) {
      answer = 0
      await tab.chat.restoreTurn(turns[message])
      const label = `${name}: undo of message ${message + 1}`
      assert.deepEqual(asked.splice(0), files.length > 0 ? [files] : [], label)
      // Each file goes back to how it was before the first of the messages that touched it.
      const undone = { ...now }
      for (const { files: then, touched } of before.slice(message).reverse()) {
        for (const file of touched) undone[file] = then[file] ?? null
      }
      for (const file of ['dist/a.js', 'gen/a.ts']) if (file in now) undone[file] = now[file]
      tab.has(undone)
      await tab.chat.redo()
      assert.deepEqual(asked, [], label)
      tab.has(now)
    }
    await tab.close()
  }
  console.log('Which changes between messages Undo asks about passed.')

  // On a canvas, moving frames is Gui's own to keep: never a change made outside it.
  {
    const layout = { path: 'canvas.json', changed: async () => true, restore: async () => {} }
    const start = { 'canvas.json': '0', 'frames/a.html': '0' }
    const tab = await open('canvas', start, null, layout)
    const first = await tab.turn({ 'canvas.json': '1', 'frames/a.html': '1' })
    tab.put({ 'canvas.json': 'moved' })
    await tab.turn({ 'frames/b.html': '2' })
    await tab.chat.restoreTurn(first)
    assert.deepEqual(asked, [])
    tab.has({ 'canvas.json': 'moved', 'frames/a.html': '0', 'frames/b.html': null })
    await tab.close()
    console.log('Moving frames between messages passed.')
  }

  // A chat opened again, also one whose turns weren't recorded to the end; and another chat's
  // turn on the same folder, which is a change made outside this one.
  {
    const start = { 'app.ts': 'old\n', 'b.ts': 'old\n' }
    let tab = await open('reopened', start)
    const first = await tab.turn({ 'app.ts': 'first\n' })
    const saved = await tab.close()
    tab = await open('reopened', {})
    await tab.turn({ 'app.ts': 'another chat\n' })
    await tab.close()
    tab = await open('reopened', {}, saved)
    const second = await tab.turn({ 'b.ts': 'second\n' })
    const whole = await tab.close()
    const latest = { 'app.ts': 'another chat\n', 'b.ts': 'second\n' }
    const wholly = 'Overwrite changes made outside Gui?'
    const partly = 'Overwrite these files?'
    const lost: [string, (chat: typeof whole) => void, string, string[]][] = [
      ['nothing', () => {}, wholly, ['app.ts']],
      [
        'the end of the first turn',
        ({ checkpoints }) => {
          checkpoints[first].after = null
        },
        partly,
        ['app.ts'],
      ],
      [
        'the end of the last turn',
        ({ checkpoints }) => {
          checkpoints[second].after = null
        },
        partly,
        ['app.ts', 'b.ts'],
      ],
      [
        'what the first turn changed',
        ({ turns }) => {
          turns[0].changes = null
        },
        partly,
        ['app.ts'],
      ],
      [
        // Never ran, or had no version saved before it.
        'the last turn’s versions',
        ({ checkpoints, turns }) => {
          checkpoints[second] = { before: null, after: null }
          turns[1].changes = null
        },
        partly,
        ['app.ts'],
      ],
    ]
    for (const [what, lose, message, files] of lost) {
      const chat = structuredClone(whole)
      lose(chat)
      tab = await open('reopened', latest, chat)
      answer = 1
      await tab.chat.restoreTurn(first)
      assert.deepEqual(asked.splice(0), [files], what)
      assert.equal((question as { message?: string }).message, message, what)
      tab.has(latest)
      await tab.close()
    }
    console.log('The question in a chat opened again passed.')
  }

  // When Gui can't tell whether there's something to ask, the undo ends there, with nothing
  // changed, and the chat shows why.
  {
    const start = { 'app.ts': 'old\n', 'src/b.ts': 'old\n' }
    let tab = await open('damaged', start)
    const first = await tab.turn({ 'app.ts': 'first\n', 'src/b.ts': 'first\n' })
    tab.put({ 'src/b.ts': 'mine\n' })
    await tab.turn({ 'app.ts': 'second\n' })
    const saved = await tab.close()
    // The store loses what `src` was like when the first turn ended.
    const store = join(userData, 'store', shadowRepoName(join(userData, 'damaged')))
    const args = [`--git-dir=${store}`, 'rev-parse', `${saved.checkpoints[first].after}:src`]
    const tree = execFileSync('git', args, { encoding: 'utf8' }).trim()
    const object = join(store, 'objects', tree.slice(0, 2), tree.slice(2))
    // Git writes them read-only, which on Windows keeps them from being deleted.
    chmodSync(object, 0o644)
    rmSync(object)
    tab = await open('damaged', {}, saved)
    answer = 0
    await assert.rejects(tab.chat.restoreTurn(first), /git diff-tree failed/)
    assert.deepEqual(asked, [])
    tab.has({ 'app.ts': 'second\n', 'src/b.ts': 'mine\n' })
    assert.equal(tab.chat.snapshot().turns[0].reverted, false)
    await tab.close()
    console.log('An undo that can’t tell what it would take passed.')
  }
} finally {
  rmSync(userData, { recursive: true, force: true })
}
