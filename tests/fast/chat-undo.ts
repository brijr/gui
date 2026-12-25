// Isolated process: the Electron stub must not replace modules used by other fast tests.
import { mock } from 'bun:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import {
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
    showMessageBox: async (options: { detail: string }) => {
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
const { Checkpoints } = await import('../../src/main/checkpoints')

type Files = Record<string, string | null>

async function open(name: string, files: Files) {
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
    saved: null,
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
    async close() {
      await chat.dispose()
      history.releaseHistoryFile(file)
    },
  }
}

const unrecorded =
  'alone. Gui has no saved version of what was there: git ignored it, it was too large, or it couldn’t be read.'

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
} finally {
  rmSync(userData, { recursive: true, force: true })
}
