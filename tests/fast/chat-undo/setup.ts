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
//
// Every other file in this folder is a process of its own (the Electron stub must not replace
// modules used by other tests), and tests/chat-undo.test.ts runs them all beside each other. A new
// case is a `check` in one of them, or a file of its own. Each message sent is about 14 git
// processes and an undo with its redo 25, of 40 ms each on Windows: what a case is like for its
// files alone goes in a table of histories (`checkHistories`), which share theirs.

/** Gui's data folder, with the projects in it. */
export const userData = mkdtempSync(join(realpathSync(tmpdir()), 'gui-chat-undo-'))
export const dialogs = {
  /** The files each "Overwrite?" question listed */
  asked: [] as string[][],
  /** What is answered: 0 goes on, 1 cancels */
  answer: 1,
  /** The last such question, word for word */
  last: { message: '', detail: '', buttons: [] as string[] },
  /** Runs while one is open */
  whileAsked: () => {},
}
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
      const { message, detail, buttons } = options
      dialogs.last = { message, detail, buttons }
      dialogs.asked.push(detail.split('\n').flatMap((line) => /^ {2}(.*)/.exec(line)?.[1] ?? []))
      dialogs.whileAsked()
      return { response: dialogs.answer }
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

const actualShellEnv = { ...(await import('../../../src/main/shell-env')) }
mock.module('../../../src/main/shell-env', () => ({
  ...actualShellEnv,
  getShellEnv: async () => ({ PATH: process.env.PATH }),
  addToPath: async () => {},
}))
const { execFileSync } = await import('../../../src/main/process')
const history = await import('../../../src/main/history')
const { ChatController } = await import('../../../src/main/chat')
export const { Checkpoints, holdCheckout, shadowRepoName } = await import(
  '../../../src/main/checkpoints'
)
const { settleHistory } = await import('../../../src/main/history-record')

let checks = 0
let passed = 0

/** Runs one case. The process fails unless every one that began has passed. */
export async function check(name: string, run: () => Promise<void>) {
  checks++
  dialogs.answer = 1
  await run()
  assert.deepEqual(dialogs.asked, [], 'a question the case didn’t expect')
  passed++
  console.log(`${name} passed.`)
}

process.on('exit', () => {
  rmSync(userData, { recursive: true, force: true })
  if (checks > 0 && passed === checks) return
  console.error(`${passed} of ${checks} cases passed.`)
  process.exitCode = 1
})

/** Starts a git repository in `cwd`, with a commit if asked. */
export function repositoryIn(cwd: string, commit = false) {
  execFileSync('git', ['init', '--quiet'], { cwd })
  const who = ['-c', 'user.name=a', '-c', 'user.email=a@a']
  const args = [...who, 'commit', '--quiet', '--allow-empty', '-m', 'one']
  if (commit) execFileSync('git', args, { cwd })
}

export type Files = Record<string, string | null>
type Saved = Awaited<ReturnType<typeof history.loadHistory>>
type Layout = ConstructorParameters<typeof ChatController>[2]['layout']

export async function open(
  name: string,
  files: Files,
  saved: Saved = null,
  layout?: Layout,
  app: string | null = null,
) {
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
  const points = new Checkpoints(root, join(userData, 'store'), env, { app: () => app })
  const chat = new ChatController(root, points, {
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
    root,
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

/** What a message (`turn`) or the user (`mine`) changes, in order; a message is first. */
type Step = { turn: Files } | { mine: Files }
/** A name, the files it starts with, the steps, and per message which files Undo asks about. */
type History = [name: string, start: Files, steps: Step[], asks: string[][]]

/** As many files as the question lists by name. */
const MOST_LISTED = 8

/**
 * Checks each history as if it were a project of its own: Undo to each of its messages asks about
 * just the files it says and puts every file back to how it was before the first of the messages
 * that touched it, and one Redo brings it all back. They run together, each in a folder of one
 * project, so that all of them take no longer than the one with the most messages. As many as one
 * question has room for; those that never ask by themselves, where no question may come up.
 */
export async function checkHistories(title: string, histories: History[]) {
  const most = ([, , , asks]: History) => Math.max(...asks.map((files) => files.length))
  const silent = histories.filter((history) => most(history) === 0)
  const groups = silent.length > 0 ? [silent] : []
  let room = 0
  for (const history of histories) {
    if (most(history) === 0) continue
    if (most(history) > room) {
      groups.push([])
      room = MOST_LISTED
    }
    groups.at(-1)?.push(history)
    room -= most(history)
  }
  for (const [i, group] of groups.entries()) {
    const name = `${title} (${i + 1} of ${groups.length})`
    await check(name, () => checkTogether(`histories-${checks}`, group))
  }
}

async function checkTogether(project: string, histories: History[]) {
  // Their last messages are the same one: what the user does after a history's last message
  // stays the last thing that happens.
  const lengths = histories.map(([, , steps]) => steps.filter((step) => 'turn' in step).length)
  const length = Math.max(...lengths)
  const rounds = Array.from({ length }, () => ({ turn: {} as Files, mine: {} as Files }))
  const now: Files = {}
  const inFolder = (i: number, files: Files) =>
    Object.fromEntries(Object.entries(files).map(([file, text]) => [`${i}/${file}`, text]))
  for (const [i, [, start, steps]] of histories.entries()) {
    Object.assign(now, inFolder(i, start))
    let round = length - lengths[i] - 1
    for (const step of steps) {
      if ('turn' in step) Object.assign(rounds[++round].turn, inFolder(i, step.turn))
      else Object.assign(rounds[round].mine, inFolder(i, step.mine))
    }
  }

  const tab = await open(project, now)
  const turns: { id: string; before: Files; touched: string[] }[] = []
  for (const { turn, mine } of rounds) {
    turns.push({ before: { ...now }, touched: Object.keys(turn), id: await tab.turn(turn) })
    tab.put(mine)
    Object.assign(now, turn, mine)
  }
  for (const [message, { id }] of turns.entries()) {
    dialogs.answer = 0
    await tab.chat.restoreTurn(id)
    const questions = dialogs.asked.splice(0)
    const asked = questions.flat()
    let expected = 0
    for (const [i, [name, , , asks]] of histories.entries()) {
      // To a message from before a history began is to its first.
      const its = asks[Math.max(message - (length - lengths[i]), 0)]
      const mine = asked.filter((file) => file.startsWith(`${i}/`))
      const label = `${name}: Undo to message ${message + 1} of ${length}`
      assert.deepEqual(
        mine,
        its.map((file) => `${i}/${file}`),
        label,
      )
      expected += its.length
    }
    assert.deepEqual([questions.length, asked.length], [expected > 0 ? 1 : 0, expected])

    const undone = { ...now }
    for (const { before, touched } of turns.slice(message).reverse()) {
      for (const file of touched) {
        // What git ignores isn't in any version.
        if (!/\/(dist|gen)\//.test(file)) undone[file] = before[file] ?? null
      }
    }
    tab.has(undone)
    await tab.chat.redo()
    assert.deepEqual(dialogs.asked, [])
    tab.has(now)
  }
  await tab.close()
}
