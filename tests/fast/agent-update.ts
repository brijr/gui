import { afterAll, afterEach, beforeEach, expect, mock, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentHealth, Turn } from '../../src/shared/types'

// Isolated process, run by tests/agent-update.test.ts with `bun test`: Gui's own checks, versions
// and chat run against a stand-in `opencode` (a script, no login and no model) on a PATH of its
// own, with no terminal opened, and a run keeps the first stubs it loads.
//
// An OpenCode the user installed long ago is too old for Gui, and takes one or two updates in
// their own terminal. Gui offers the command, and looks again on their return.

const dir = mkdtempSync(join(tmpdir(), 'gui-agent-update-'))
const bin = join(dir, 'bin')
const versionFile = join(dir, 'version')
const readsFile = join(dir, 'reads')
mkdirSync(bin)

/** Speaks just enough ACP to be ready. */
const ACP = join(dir, 'acp.cjs')
writeFileSync(
  ACP,
  String.raw`
let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  for (let end = buffer.indexOf('\n'); end !== -1; end = buffer.indexOf('\n')) {
    const line = buffer.slice(0, end).trim()
    buffer = buffer.slice(end + 1)
    if (!line) continue
    const { id, method } = JSON.parse(line)
    if (id === undefined || !method) continue
    const result =
      method === 'initialize'
        ? { protocolVersion: 1, agentCapabilities: {}, authMethods: [] }
        : { sessionId: 'check' }
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
  }
})
`,
)
const cli = join(bin, 'opencode')
writeFileSync(
  cli,
  [
    '#!/bin/sh',
    `if [ "$1" = "--version" ]; then echo read >> '${readsFile}'; /bin/cat '${versionFile}'; exit; fi`,
    `exec '${process.execPath}' '${ACP}'`,
    '',
  ].join('\n'),
)
chmodSync(cli, 0o755)

/** What the installed `opencode --version` prints from now on. */
const installed = (output: string) => writeFileSync(versionFile, `${output}\n`)
/** How often Gui has read it. */
const reads = () => readFileSync(readsFile, 'utf8').split('\n').length - 1

class Stub extends EventEmitter {}
const noop = () => undefined
const copied: string[] = []
mock.module('electron', () => ({
  app: Object.assign(new Stub(), {
    isPackaged: false,
    getPath: () => dir,
    getAppPath: () => dir,
    getVersion: () => '0.0.0',
    whenReady: () => new Promise(noop),
  }),
  clipboard: {
    writeText: async (text: string) => {
      copied.push(text)
    },
  },
  dialog: { showMessageBox: async () => ({ response: 1 }), showErrorBox: noop },
  net: { fetch: async () => new Response('{}') },
  powerMonitor: new Stub(),
  autoUpdater: new Stub(),
  nativeTheme: Object.assign(new Stub(), { shouldUseDarkColors: false }),
  safeStorage: { isEncryptionAvailable: () => false },
  ipcMain: new Stub(),
}))
mock.module('../../src/main/shell-env', () => ({
  getShellEnv: async () => ({ PATH: bin, HOME: dir }),
  loginShellPath: () => bin,
  onShellEnvArrived: () => noop,
  refreshShellEnv: async () => undefined,
  addToPath: async () => undefined,
}))
/** Commands run in the user's terminal, which can fail to open. */
const terminal: string[] = []
let terminalError: string | null = null
mock.module('../../src/main/terminal', () => ({
  runInTerminal: async (command: string) => {
    if (terminalError) throw new Error(terminalError)
    terminal.push(command)
  },
}))
const tracked: { event: string; props: unknown }[] = []
mock.module('../../src/main/analytics', () => ({
  track: (event: string, props: unknown) => tracked.push({ event, props }),
  trackTurn: noop,
}))
delete process.env.GUI_AGENT_STAND_INS

const { AgentSession } = await import('../../src/main/agent')
const { AgentHealthStore, agentHealth } = await import('../../src/main/agent-status')
const { resolveAgent } = await import('../../src/main/agents')
const { claimHistoryFile, releaseHistoryFile } = await import('../../src/main/history')
const { ChatController } = await import('../../src/main/chat')
const { flushPrefsSync, setPrefs } = await import('../../src/main/prefs')
const { trust } = await import('../../src/main/trust')

const { launch } = await resolveAgent('opencode')
const floor = (launch.kind === 'command' && launch.minVersion?.version) || ''

let store: InstanceType<typeof AgentHealthStore>
const opencode = (): AgentHealth => {
  const agent = store.list().find(({ id }) => id === 'opencode')
  if (!agent) throw new Error('No OpenCode')
  return agent
}
/** Every status it changes to from now on, as the windows would draw them. */
function watch() {
  let shown = opencode().status
  const seen: (typeof shown)[] = []
  store.on('change', () => {
    const { status } = opencode()
    if (status !== shown) seen.push(status)
    shown = status
  })
  return seen
}
async function until(check: () => boolean) {
  for (let tries = 0; tries < 400 && !check(); tries++) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  expect(check()).toBe(true)
}

beforeEach(() => {
  installed('0.14.7')
  writeFileSync(readsFile, '')
  copied.length = 0
  terminal.length = 0
  terminalError = null
  tracked.length = 0
  setPrefs({ disabledAgents: [], agentId: 'opencode' })
  store = new AgentHealthStore(Date.now, true)
})
afterEach(() => store.dispose())
afterAll(async () => {
  agentHealth.dispose()
  flushPrefsSync()
  await new Promise((resolve) => setTimeout(resolve, 100))
  rmSync(dir, { recursive: true, force: true })
})

test('one that’s too old says both versions and the command that updates it', async () => {
  await store.check('opencode')
  expect(opencode()).toMatchObject({
    status: 'too-old',
    message: `Gui needs OpenCode ${floor} or newer. You have 0.14.7.`,
    update: { version: '0.14.7', command: 'opencode upgrade', inTerminal: true },
    signIn: null,
    install: null,
  })
  expect(tracked).toEqual([
    { event: 'agent_unavailable', props: { agent: 'opencode', reason: 'too_old', current: 'yes' } },
  ])
})

test('updated in two steps: Gui looks each time the user is back, until it’s new enough', async () => {
  await store.check('opencode')
  await store.connect('opencode')
  expect(terminal).toEqual(['opencode upgrade'])
  expect(opencode().status).toBe('updating')

  // Back while it's still downloading, twice: read each time, and nothing on screen moves.
  const seen = watch()
  const before = reads()
  await store.onAppFocus()
  await store.onAppFocus()
  expect(reads()).toBe(before + 2)
  expect(seen).toEqual([])
  expect(opencode().status).toBe('updating')

  // Updated, and too old still: the card names the version they have now.
  installed('0.15.0')
  await store.onAppFocus()
  expect(opencode()).toMatchObject({
    status: 'too-old',
    message: `Gui needs OpenCode ${floor} or newer. You have 0.15.0.`,
    update: { version: '0.15.0', command: 'opencode upgrade' },
  })
  await store.connect('opencode')
  expect(terminal).toEqual(['opencode upgrade', 'opencode upgrade'])

  installed('opencode v2.6.7')
  await store.onAppFocus()
  expect(opencode()).toMatchObject({ status: 'ready', message: null, update: null })
  // Ready: its version is no longer read as the user comes and goes.
  const after = reads()
  await store.onAppFocus()
  expect(reads()).toBe(after)
  // Counted once, and as too old only: it was connected before.
  expect(tracked.map(({ event }) => event)).toEqual(['agent_unavailable'])
})

test('updated on their own, without the button, it’s ready on return', async () => {
  await store.check('opencode')
  await store.onAppFocus()
  expect(opencode().status).toBe('too-old')
  installed('opencode v2.6.7')
  await store.onAppFocus()
  expect(opencode().status).toBe('ready')
  expect(terminal).toEqual([])
})

test('a version it can’t read, mid-update, changes nothing', async () => {
  await store.check('opencode')
  const seen = watch()
  installed('')
  await store.onAppFocus()
  expect(seen).toEqual([])
  installed('opencode v2.6.7')
  await store.onAppFocus()
  expect(opencode().status).toBe('ready')
})

test('gone for a moment mid-update, as npm swaps it: still updating, not “isn’t installed”', async () => {
  installed('0.15.0')
  await store.check('opencode')
  await store.connect('opencode')
  const seen = watch()
  renameSync(cli, `${cli}.away`)
  try {
    await store.onAppFocus()
    expect(seen).toEqual([])
    expect(opencode().status).toBe('updating')
    // Asked to look again, it says what's there: none.
    await store.checkAgain('opencode')
    expect(opencode()).toMatchObject({ status: 'not-installed', update: null })
  } finally {
    renameSync(`${cli}.away`, cli)
  }
})

test('where Gui can’t open a terminal (Windows), it copies the command, and still looks again', async () => {
  store.dispose()
  store = new AgentHealthStore(Date.now, false)
  await store.check('opencode')
  expect(opencode().update?.inTerminal).toBe(false)
  await store.connect('opencode')
  expect(copied).toEqual(['opencode upgrade'])
  expect(terminal).toEqual([])
  // Nothing of Gui's is running: the card stays as it is.
  expect(opencode().status).toBe('too-old')
  installed('opencode v2.6.7')
  await store.onAppFocus()
  expect(opencode().status).toBe('ready')
})

test('a terminal that doesn’t open is the button’s error, and the button stays', async () => {
  await store.check('opencode')
  terminalError = 'Couldn’t open Terminal: no'
  await expect(store.connect('opencode')).rejects.toThrow('Couldn’t open Terminal: no')
  expect(opencode()).toMatchObject({ status: 'too-old', update: { version: '0.14.7' } })
  terminalError = null
  await store.connect('opencode')
  expect(opencode().status).toBe('updating')
})

test('a check that finds it too old never starts the update by itself', async () => {
  await store.rescan()
  await store.connect('opencode')
  expect(opencode().status).toBe('too-old')
  expect(terminal).toEqual([])
})

let projects = 0
/** A new chat on OpenCode in a trusted project of its own. */
async function open() {
  const root = join(dir, `project-${++projects}`)
  mkdirSync(root)
  await trust(root)
  const file = await claimHistoryFile(root)
  const chat = new ChatController(root, { storeEarly: noop } as never, {
    agentId: 'opencode',
    docked: false,
    saved: null,
    historyFile: file,
    recordings: { retain: noop, attachments: async () => [] } as never,
    toolAccess: () => null,
    viewport: () => null,
    startupReport: () => '',
  })
  const internals = chat as unknown as { runTurn: (record: { turn: Turn }) => Promise<void> }
  return {
    chat,
    meta: () => chat.snapshot().meta,
    turns: () => chat.snapshot().turns,
    /** From now on a turn that starts goes no further: its prompt is kept here. */
    holdTurns() {
      const started: string[] = []
      internals.runTurn = async ({ turn }) => {
        started.push(turn.prompt)
      }
      return started
    },
    async close() {
      await chat.dispose()
      releaseHistoryFile(file)
    },
  }
}

test('in the chat, a message waits for the update and goes out once it’s ready', async () => {
  const tab = await open()
  const started = tab.holdTurns()
  // Opening the chat checks its agent: too old is known before anything is sent.
  await until(() => tab.meta().agent?.status === 'too-old')
  expect(tab.meta().agents.find(({ id }) => id === 'opencode')?.note).toBe('Update needed')
  expect(tab.chat.send('Make it blue')).toBe(true)
  expect(tab.turns()).toEqual([])
  expect(tab.meta()).toMatchObject({ queuePaused: true, queuePauseReason: 'setup' })

  await tab.chat.setUpAgent()
  expect(terminal).toEqual(['opencode upgrade'])
  expect(tab.chat.send('And bigger')).toBe(true)
  installed('0.15.0')
  await agentHealth.onAppFocus()
  expect(tab.meta().agent?.update?.version).toBe('0.15.0')
  expect(started).toEqual([])

  installed('opencode v2.6.7')
  await agentHealth.onAppFocus()
  expect(started).toEqual(['Make it blue'])
  expect(tab.meta().queue.map(({ prompt }) => prompt)).toEqual(['And bigger'])
  expect(tab.meta().queuePaused).toBe(false)
  await tab.close()
})

test('a message that finds it too old brings the setup card up, and Retry waits for it', async () => {
  installed('opencode v2.6.7')
  await agentHealth.check('opencode')
  const tab = await open()
  expect(tab.meta().agent?.status).toBe('ready')
  installed('0.15.0')
  expect(tab.chat.send('Make it red')).toBe(true)
  await until(() => tab.meta().agent?.status === 'too-old' && tab.meta().retryTurnId !== null)
  expect(tab.turns()[0]?.error).toBe(`Gui needs OpenCode ${floor} or newer. You have 0.15.0.`)

  const started = tab.holdTurns()
  expect(tab.chat.retry(tab.meta().retryTurnId ?? '')).toBe(true)
  expect(started).toEqual([])
  installed('opencode v2.6.7')
  await agentHealth.onAppFocus()
  expect(started).toEqual(['Make it red'])
  await tab.close()
})

test('a self-contained one that a check found is started once by the chat after it', async () => {
  installed('opencode v2.6.7')
  const launcher = readFileSync(cli)
  // As big as OpenCode's own program, unlike a launcher; the padding takes no space.
  writeFileSync(cli, `${launcher}exit\n`)
  truncateSync(cli, 60 * 1024 * 1024)
  try {
    await store.check('opencode')
    expect(opencode().status).toBe('ready')
    expect(reads()).toBe(1)
    const session = new AgentSession('opencode', dir, {
      onUpdate: noop,
      onPermission: noop,
      onExit: noop,
    })
    await session.start({ mcpServers: [] })
    session.dispose()
    expect(reads()).toBe(1)
    // Asked to look again, it reads it again.
    await store.checkAgain('opencode')
    expect(reads()).toBe(2)
    await store.checkAll()
    expect(reads()).toBe(3)
  } finally {
    writeFileSync(cli, launcher)
  }
})

// Last: switched on again for the next test, Gui's own store (`agentHealth`, the chats') would check
// it on the side, and read whichever version that test had just installed.
test('switched off, it isn’t looked at', async () => {
  await store.check('opencode')
  setPrefs({ disabledAgents: ['opencode'], agentId: 'claude' })
  const before = reads()
  installed('opencode v2.6.7')
  const seen = watch()
  await store.onAppFocus()
  expect(reads()).toBe(before)
  expect(seen).toEqual([])
})
