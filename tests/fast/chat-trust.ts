// Isolated process: the Electron stub must not replace modules used by other fast tests.
import { mock } from 'bun:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ChatOptions } from '../../src/main/chat'

const userData = await mkdtemp(join(tmpdir(), 'gui-chat-trust-'))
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
  dialog: { showMessageBox: async () => ({ response: 1 }), showErrorBox: noop },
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

const history = await import('../../src/main/history')
const { ChatController } = await import('../../src/main/chat')
const { trust, untrust } = await import('../../src/main/trust')

// A canvas Gui didn't make has no setup card, so its chat asks before a message starts the agent
// (chat.ts `confirmTrust`). A project's chat never asks: its card does.

let folders = 0
async function open(askTrust?: ChatOptions['askTrust']) {
  const root = join(userData, `folder-${++folders}`)
  await mkdir(root, { recursive: true })
  const file = await history.claimHistoryFile(root)
  const controller = new ChatController(root, { storeEarly: noop } as never, {
    agentId: 'claude',
    docked: false,
    saved: null,
    historyFile: file,
    recordings: { retain: noop, attachments: async () => [] } as never,
    toolAccess: () => null,
    viewport: () => null,
    startupReport: () => '',
    askTrust,
  })
  // Stands in for the agent: counts its starts, and fails before anything is spawned.
  const starts: string[] = []
  const inner = controller as unknown as { ensureAgent: () => Promise<never> }
  inner.ensureAgent = () => {
    starts.push(root)
    return Promise.reject(new Error('stand-in'))
  }
  const ended = () => new Promise<void>((resolve) => controller.once('turnEnd', () => resolve()))
  return {
    root,
    controller,
    starts,
    turns: () => controller.snapshot().turns,
    meta: () => controller.snapshot().meta,
    async send(text: string) {
      const end = ended()
      assert.equal(controller.send(text), true)
      await end
    },
    async retry() {
      const end = ended()
      assert.equal(controller.retry(controller.snapshot().meta.retryTurnId ?? ''), true)
      await end
    },
    async close() {
      await controller.dispose()
      history.releaseHistoryFile(file)
    },
  }
}

const notices = (chat: Awaited<ReturnType<typeof open>>) =>
  chat
    .turns()
    .at(-1)
    ?.items.flatMap((item) => (item.kind === 'notice' ? [item.text] : []))

/** A canvas: no, then Retry and yes, then trusted, then revoked. */
{
  let asked = 0
  let answer = false
  const chat = await open(async () => {
    asked++
    if (answer) await trust(chat.root)
    return answer
  })
  await chat.send('Make it blue')
  assert.equal(asked, 1)
  assert.deepEqual(chat.starts, [])
  assert.equal(chat.turns()[0]?.status, 'cancelled')
  assert.deepEqual(notices(chat), [
    'Not started: you haven’t let your agent work in this canvas. Your next message asks again.',
  ])
  // Typing `/` looks for commands, and neither asks nor starts anything.
  await chat.controller.loadCommands()
  assert.equal(asked, 1)
  assert.deepEqual(chat.starts, [])

  // The message is kept: Retry sends it again, and the yes lets that same message through.
  answer = true
  await chat.retry()
  assert.equal(asked, 2)
  assert.equal(chat.turns()[1]?.prompt, 'Make it blue')
  assert.equal(chat.starts.length, 1)

  await chat.send('And bigger')
  assert.equal(asked, 2)
  assert.equal(chat.starts.length, 2)

  answer = false
  await untrust(chat.root)
  await chat.send('And red')
  assert.equal(asked, 3)
  assert.equal(chat.starts.length, 2)
  await chat.close()
}

/** Messages sent while the sheet is up wait behind it, and a no holds them back. */
{
  let decide: (yes: boolean) => void = noop
  const chat = await open(
    () =>
      new Promise<boolean>((resolve) => {
        decide = resolve
      }),
  )
  const end = new Promise<void>((resolve) => chat.controller.once('turnEnd', () => resolve()))
  assert.equal(chat.controller.send('First'), true)
  assert.equal(chat.controller.send('Second'), true)
  while (decide === noop) await new Promise((resolve) => setTimeout(resolve, 5))
  assert.deepEqual(chat.starts, [])
  decide(false)
  await end
  assert.deepEqual(
    chat.meta().queue.map((item) => item.prompt),
    ['Second'],
  )
  assert.equal(chat.meta().queuePauseReason, 'untrusted')
  assert.deepEqual(chat.starts, [])
  await chat.close()
}

/** A project: nothing asks, and its notice points at the card. */
{
  const chat = await open()
  await chat.send('Make it blue')
  assert.deepEqual(chat.starts, [])
  assert.deepEqual(notices(chat), ['Not started: agree to start this project first, on its card.'])
  await chat.close()
}

await rm(userData, { recursive: true, force: true })
console.log('A canvas’s chat asks before its agent starts passed.')
process.exit(0)
