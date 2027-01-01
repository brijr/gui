import { afterAll, afterEach, beforeEach, expect, mock, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Isolated process, run by tests/cursor-trust.test.ts with `bun test`: Gui's own check and session
// run against a stand-in `cursor-agent` (a script, no login and no model) on a PATH of its own, and
// a run keeps the first stubs it loads.
//
// From 2026.12.14 Cursor refuses a session in a folder that isn't trusted in Cursor itself, so no
// chat started and the check never found it signed in. Gui starts it with --trust.

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'gui-cursor-trust-')))
const log = join(dir, 'calls')

/**
 * Cursor as its versions answer (read and tried in the published packages): --trust is unknown
 * before 2026.02, ignored until 2026.12.14, and since then needed in a folder without the mark
 * Cursor keeps in its own data, which the flag leaves for the folder it starts in.
 */
const SCRIPT = join(dir, 'cursor.cjs')
writeFileSync(
  SCRIPT,
  String.raw`
const { appendFileSync, existsSync, mkdirSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const [version, ...args] = process.argv.slice(2)
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, cwd: process.cwd() }) + '\n')
if (args[0] === '--version') {
  console.log(version)
  process.exit(0)
}
const unknown = args.find((arg) => arg.startsWith('-') && (arg !== '--trust' || version < '2026.02'))
if (unknown) {
  console.error("error: unknown option '" + unknown + "'")
  process.exit(1)
}
const mark = (folder) =>
  join(${JSON.stringify(dir)}, '.cursor/projects', folder.replace(/[^a-z0-9]+/gi, '-'), '.workspace-trusted')
if (args.includes('--trust') && version >= '2026.12.14') {
  mkdirSync(join(mark(process.cwd()), '..'), { recursive: true })
  writeFileSync(mark(process.cwd()), '{}')
}
const write = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  for (let end = buffer.indexOf('\n'); end !== -1; end = buffer.indexOf('\n')) {
    const line = buffer.slice(0, end).trim()
    buffer = buffer.slice(end + 1)
    if (!line) continue
    const { id, method, params } = JSON.parse(line)
    if (id === undefined || !method) continue
    if (method === 'initialize') {
      write({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [] } })
    } else if (version >= '2026.12.14' && !existsSync(mark(params.cwd))) {
      const message =
        'Invalid request: Workspace Trust Required: ' + params.cwd + " is not trusted. Run 'agent' in this folder interactively to decide, or start the ACP server with --trust, --yolo, or -f if you trust it."
      write({ id, error: { code: -32600, message } })
    } else write({ id, result: method === 'session/new' ? { sessionId: 'new' } : {} })
  }
})
`,
)

/** The PATH Gui finds Cursor on */
let bin = ''
/** Cursor `version` is what's installed, under `name`. */
function install(version: string, name = 'cursor-agent') {
  const own = join(dir, 'cursor', version)
  bin = join(dir, 'bin', `${version}-${name}`)
  for (const folder of [own, bin]) {
    rmSync(folder, { recursive: true, force: true })
    mkdirSync(folder, { recursive: true })
  }
  const cli = join(own, 'cursor-agent')
  writeFileSync(cli, `#!/bin/sh\nexec '${process.execPath}' '${SCRIPT}' '${version}' "$@"\n`)
  chmodSync(cli, 0o755)
  symlinkSync(cli, join(bin, name))
}
/** How Cursor was started since the test began. */
const calls = (): { args: string[]; cwd: string }[] =>
  readFileSync(log, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))

class Stub extends EventEmitter {}
const noop = () => undefined
mock.module('electron', () => ({
  app: Object.assign(new Stub(), {
    isPackaged: false,
    getPath: () => dir,
    getAppPath: () => dir,
    getVersion: () => '0.0.0',
    whenReady: () => new Promise(noop),
  }),
  clipboard: { writeText: async () => undefined },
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
mock.module('../../src/main/analytics', () => ({ track: noop, trackTurn: noop }))
delete process.env.GUI_AGENT_STAND_INS

const { AgentSession } = await import('../../src/main/agent')
const { AgentHealthStore, agentHealth } = await import('../../src/main/agent-status')
const { AgentTooOldError } = await import('../../src/main/errors')
const { flushPrefsSync, setPrefs } = await import('../../src/main/prefs')

const store = new AgentHealthStore(Date.now, true)
const cursor = () => store.list().find(({ id }) => id === 'cursor')
const sessions: InstanceType<typeof AgentSession>[] = []
/** A chat's session in `folder`, its conversation picked up where there is one. */
function start(folder: string, resumeSessionId: string | null = null) {
  mkdirSync(folder, { recursive: true })
  const session = new AgentSession('cursor', folder, {
    onUpdate: noop,
    onPermission: (_request, resolve) => resolve(null),
    onExit: noop,
  })
  sessions.push(session)
  return session.start({ mcpServers: [], resumeSessionId })
}

beforeEach(() => {
  writeFileSync(log, '')
  rmSync(join(dir, '.cursor'), { recursive: true, force: true })
  setPrefs({ disabledAgents: [], agentId: 'cursor' })
})
afterEach(() => {
  for (const session of sessions.splice(0)) session.dispose()
})
afterAll(async () => {
  store.dispose()
  agentHealth.dispose()
  flushPrefsSync()
  await new Promise((resolve) => setTimeout(resolve, 100))
  rmSync(dir, { recursive: true, force: true })
})

test.each(['cursor-agent', 'agent'])(
  'Cursor installed as `%s` starts a chat, and picks one up, in a folder it never saw',
  async (name) => {
    install('2026.12.29-c9d2c23', name)
    const folder = join(dir, 'shop')
    expect((await start(folder)).sessionId).toBe('new')
    expect((await start(folder, 'old')).resumed).toBe(true)
    // Nothing is asked of it first, and no other folder is trusted.
    expect(calls()).toEqual([
      { args: ['acp', '--trust'], cwd: folder },
      { args: ['acp', '--trust'], cwd: folder },
    ])
  },
)

test('the check finds it ready, in a folder of Gui’s own with nothing in it', async () => {
  install('2026.12.29-c9d2c23')
  await store.check('cursor')
  expect(cursor()).toMatchObject({ status: 'ready', message: null })
  expect(calls().map(({ cwd }) => cwd)).toEqual([join(dir, 'agent-check')])
})

test('one from before it asked starts as it did', async () => {
  install('2026.12.10-878bda3')
  expect((await start(join(dir, 'shop'))).sessionId).toBe('new')
  expect(existsSync(join(dir, '.cursor'))).toBe(false)
})

test('one that doesn’t know the flag is too old, with the command that updates it', async () => {
  install('2026.01.02-80e4d9b')
  const error = await start(join(dir, 'shop')).catch((reason: unknown) => reason)
  expect(error).toBeInstanceOf(AgentTooOldError)
  await store.check('cursor')
  expect(cursor()).toMatchObject({
    status: 'too-old',
    message: 'Gui needs Cursor 2026.02.13 or newer. You have 2026.1.2.',
    update: { version: '2026.1.2', command: 'curl https://cursor.com/install -fsS | bash' },
  })
  // Updated in the terminal: it's ready as the user comes back, with no restart.
  await store.onAppFocus()
  expect(cursor()?.status).toBe('too-old')
  install('2026.12.29-c9d2c23')
  await store.onAppFocus()
  expect(cursor()).toMatchObject({ status: 'ready', message: null, update: null })
})
