// Isolated process: the Electron stub must not replace modules used by other fast tests.
import { mock } from 'bun:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { AgentHealth, AgentId, ImageAttachment, Picked } from '../../src/shared/types'
import { ELECTRON_EXPORTS } from '../electron-stand-in'
import type { FakePlan } from '../fixtures/fake-acp-agent'

// A message that failed only because its agent was missing or signed out goes out by itself once
// the agent is there: in its own place, once, and never after the user did something else.

const userData = await mkdtemp(join(tmpdir(), 'gui-chat-after-setup-'))
const noop = () => undefined
mock.module('electron', () => ({
  ...ELECTRON_EXPORTS,
  app: Object.assign(new EventEmitter(), {
    isPackaged: false,
    getPath: () => userData,
    getAppPath: () => userData,
    getVersion: () => '0.0.0',
    whenReady: () => new Promise(noop),
  }),
}))

const log = join(userData, 'log')
const planFile = join(userData, 'plan')
const args = [join(import.meta.dirname, '..', 'fixtures', 'fake-acp-agent.ts')]
const env = { FAKE_LOG: log, FAKE_PLAN: planFile }
const late = join(userData, process.platform === 'win32' ? 'late.exe' : 'late')
await writeFile(
  join(userData, 'agents.json'),
  JSON.stringify({
    Fake: { command: process.execPath, args, env },
    Late: { command: late, args, env },
  }),
)
const FAKE = 'custom:Fake' as AgentId
const LATE = 'custom:Late' as AgentId

const history = await import('../../src/main/history')
const { agentHealth } = await import('../../src/main/agent-status')
const { ChatController } = await import('../../src/main/chat')
const { saveAgentSetting } = await import('../../src/main/prefs')
const { trust } = await import('../../src/main/trust')

const store = agentHealth as unknown as {
  check: (id: AgentId) => Promise<void>
  set: (id: AgentId, patch: Partial<AgentHealth>) => void
}
/** What a check finds, for an agent a chat asks about again */
let found: AgentHealth['status'] = 'not-installed'
store.check = async (id) => store.set(id, { status: found })
await agentHealth.rescan()

async function until(what: string, holds: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 1000; i++) {
    if (await holds()) return
    await sleep(5)
  }
  assert.fail(`Never happened: ${what}`)
}
const plan = (next: FakePlan) => writeFile(planFile, JSON.stringify(next))
const prompts = async () =>
  (await readFile(log, 'utf8')).split('\n').filter((line) => line.startsWith('prompt ')).length
/** What the agent was last sent */
const got = async (): Promise<{ type: string; text?: string }[]> =>
  JSON.parse(await readFile(`${planFile}.got`, 'utf8'))
/** Long enough for a message that goes out to have reached the agent, several times over */
const nothingMore = () => sleep(400)

let folders = 0
async function open(agentId: AgentId = FAKE) {
  const root = join(userData, `folder-${++folders}`)
  await mkdir(root, { recursive: true })
  await trust(root)
  await writeFile(log, '')
  store.set(agentId, { status: 'ready' })
  const changes: { path: string; status: 'modified'; additions: number; deletions: number }[] = []
  const checkpoints = {
    snapshot: async () => 'a'.repeat(40),
    diff: async () => changes,
    hasCommits: async () => true,
    changes: async () => ({ all: [], edited: [] }),
    restore: async () => [],
    turnSlot: () => ({ ready: Promise.resolve(), release: noop }),
    storeEarly: noop,
  }
  const file = await history.claimHistoryFile(root)
  const chat = new ChatController(root, checkpoints as never, {
    agentId,
    docked: false,
    saved: null,
    historyFile: file,
    recordings: { retain: noop, attachments: async () => [] } as never,
    toolAccess: () => null,
    viewport: () => null,
    startupReport: () => '',
  })
  const ended = () => new Promise<void>((resolve) => chat.once('turnEnd', () => resolve()))
  return {
    chat,
    changes,
    ended,
    turns: () => chat.snapshot().turns,
    async close() {
      await chat.dispose()
      history.releaseHistoryFile(file)
    },
  }
}
type Open = Awaited<ReturnType<typeof open>>

/** A chat whose first message the agent refused, not being signed in. */
async function refused(next: FakePlan = { signedOut: 'turn' }, send?: (o: Open) => void) {
  await plan(next)
  const opened = await open()
  const end = opened.ended()
  if (send) send(opened)
  else assert.equal(opened.chat.send('Make it blue'), true)
  await end
  assert.equal(opened.turns().at(-1)?.status, 'error')
  assert.equal(opened.chat.meta.agent?.status, 'signed-out')
  return opened
}

const signIn = async (next: FakePlan = {}) => {
  await plan(next)
  store.set(FAKE, { status: 'signing-in' })
  store.set(FAKE, { status: 'ready' })
}

const PIXEL = 'data:image/png;base64,iVBORw0KGgo='
const PICK: Picked = {
  kind: 'element',
  id: 'el-1',
  url: 'http://127.0.0.1:5173/',
  viewport: { width: 1280, height: 800 },
  tag: 'h1',
  selector: '#heading',
  text: 'Hello',
  attributes: {},
  outerHTML: '<h1 id="heading">Hello</h1>',
  rect: { x: 0, y: 0, width: 10, height: 10 },
  styles: {},
  componentStack: [],
  source: null,
  screenshot: null,
}

/** Signed in, whether the agent said so as the chat began or to the message: it goes, once. */
for (const signedOut of ['start', 'turn'] as const) {
  const { chat, turns, ended, close } = await refused({ signedOut }, ({ chat }) => {
    chat.setSelection([PICK])
    const image: ImageAttachment = {
      name: 'a.png',
      mimeType: 'image/png',
      data: 'iVBORw0KGgo=',
      thumbnail: PIXEL,
    }
    assert.equal(chat.send('Make it blue', [image]), true)
  })
  const [failed] = structuredClone(turns())
  // What the user picks and types next is for their next message.
  chat.setSelection([{ ...PICK, id: 'el-2', selector: '#next' }])
  const before = await prompts()
  const end = ended()
  // Its session, which no message ever reached, can't be picked back up; nobody needs telling.
  await signIn({ forgets: true })
  assert.equal(turns().length, 1)
  assert.equal(turns()[0]?.status, 'running')
  await end
  const [turn] = turns()
  assert.equal(turns().length, 1)
  assert.equal(turn?.id, failed?.id)
  assert.equal(turn?.index, 0)
  assert.equal(turn?.status, 'done')
  assert.deepEqual(turn?.items, [])
  assert.equal(turn?.error, null)
  assert.equal(turn?.errorDetail, null)
  assert.equal(turn?.prompt, 'Make it blue')
  assert.deepEqual(turn?.context, failed?.context)
  assert.deepEqual(turn?.attachments, failed?.attachments)
  assert.equal(await prompts(), before + 1)
  const blocks = await got()
  assert.equal(blocks.filter((block) => block.type === 'image').length, 1)
  assert.match(JSON.stringify(blocks), /#heading/)
  assert.doesNotMatch(JSON.stringify(blocks), /#next/)
  assert.deepEqual(
    chat.meta.selection.map((picked) => picked.id),
    ['el-2'],
  )
  assert.equal(chat.meta.retryTurnId, null)
  store.set(FAKE, { status: 'signed-out' })
  await signIn()
  await nothingMore()
  assert.equal(await prompts(), before + 1)
  await close()
}

/** A page edit goes the same way. */
{
  const edit = { before: 'Hello', after: 'Hi there' }
  const { turns, ended, close } = await refused({ signedOut: 'turn' }, ({ chat }) => {
    assert.equal(chat.sendTextEdit(edit, [PICK]), true)
  })
  const end = ended()
  await signIn()
  await end
  assert.equal(turns().length, 1)
  assert.equal(turns()[0]?.status, 'done')
  assert.deepEqual(turns()[0]?.textEdit, edit)
  await close()
}

/** Refused again, it stays, with Retry: Gui sends it by itself once. */
{
  const { chat, turns, ended, close } = await refused()
  const end = ended()
  store.set(FAKE, { status: 'ready' })
  await end
  assert.equal(await prompts(), 2)
  assert.equal(turns()[0]?.status, 'error')
  assert.equal(chat.meta.retryTurnId, turns()[0]?.id)
  await signIn()
  await nothingMore()
  assert.equal(await prompts(), 2)
  const again = ended()
  assert.equal(chat.retry(turns()[0]?.id ?? ''), true)
  await again
  assert.equal(turns().at(-1)?.status, 'done')
  await close()
}

/** Not installed as the message went: it goes once the agent is. So does one held meanwhile. */
for (const held of [false, true]) {
  await plan({})
  const { chat, turns, ended, close } = await open(LATE)
  if (held) store.set(LATE, { status: 'not-installed' })
  const first = ended()
  assert.equal(chat.sendTextEdit({ before: 'a', after: 'b' }, [PICK]), true)
  if (held) assert.equal(chat.meta.queue.length, 1)
  else {
    await first
    await until('it was looked for', () => chat.meta.agent?.status === 'not-installed')
    assert.equal(turns()[0]?.status, 'error')
  }
  if (process.platform === 'win32') await copyFile(process.execPath, late)
  else await symlink(process.execPath, late)
  const end = held ? first : ended()
  store.set(LATE, { status: 'checking' })
  store.set(LATE, { status: 'ready' })
  await end
  assert.equal(turns().length, 1)
  assert.equal(turns()[0]?.status, 'done')
  assert.equal(await prompts(), 1)
  await close()
  // Windows doesn't delete a program that's still ending.
  await until('the agent ended', () =>
    rm(late, { force: true }).then(
      () => true,
      () => false,
    ),
  )
}

/** There all along, as it turns out: news of another agent, whenever that is, doesn't send it. */
{
  found = 'ready'
  const { chat, ended, close } = await open(LATE)
  const end = ended()
  chat.send('Make it blue')
  await end
  let ends = 0
  chat.on('turnEnd', () => ends++)
  store.set(FAKE, { status: 'checking' })
  store.set(FAKE, { status: 'ready' })
  await nothingMore()
  assert.equal(ends, 0)
  await close()
}

/** Signed out in the middle of a chat, the message goes on with the conversation it was in. */
for (const forgets of [false, true]) {
  await plan({})
  const { chat, turns, ended, close } = await open()
  for (const signedOut of [undefined, 'turn'] as const) {
    await plan({ signedOut })
    const end = ended()
    chat.send(signedOut ? 'Now make it red' : 'Make it blue')
    await end
  }
  const end = ended()
  await signIn({ forgets })
  await end
  assert.deepEqual(
    turns().map((turn) => [turn.prompt, turn.status, turn.items.length]),
    [
      ['Make it blue', 'done', 0],
      // Only an agent that has lost the conversation has something to say about it.
      ['Now make it red', 'done', forgets ? 1 : 0],
    ],
  )
  assert.match(await readFile(log, 'utf8'), /^load:session-/m)
  await close()
}

/** Whatever else happened to it, or to the chat, it waits for the user. */
const { now } = Date
const kept: Record<
  string,
  { plan?: FakePlan; begin?: (o: Open) => void; meanwhile?: (o: Open) => unknown }
> = {
  'the agent had said something': { plan: { signedOut: 'turn', says: 'I will ' } },
  'files had changed': {
    begin: ({ chat, changes }) => {
      changes.push({ path: 'a.txt', status: 'modified', additions: 1, deletions: 0 })
      chat.send('Make it blue')
    },
  },
  'it was Gui’s own fix': { begin: ({ chat }) => chat.fixStartup() },
  'ten minutes had passed': { meanwhile: () => (Date.now = () => now() + 10 * 60_000 + 1) },
  'another model was picked': { meanwhile: () => saveAgentSetting(FAKE, 'model', `m${folders}`) },
  'the agent was turned off': { meanwhile: () => store.set(FAKE, { enabled: false }) },
  'the user undid it': { meanwhile: ({ chat, turns }) => chat.restoreTurn(turns()[0]?.id ?? '') },
  'the user undid it, and that again': {
    meanwhile: async ({ chat, turns }) => {
      await chat.restoreTurn(turns()[0]?.id ?? '')
      await chat.redo()
    },
  },
  'another one waited behind it': {
    begin: ({ chat }) => {
      chat.send('Make it blue')
      chat.send('And bigger')
    },
  },
  'the user’s own edit was being written': {
    meanwhile: async ({ chat, turns }) => {
      await chat.writeTextEdit({ before: 'a', after: 'b' }, 'a.txt', async () => {
        await signIn()
        return false
      })
      assert.equal(turns().length, 1)
      store.set(FAKE, { status: 'signed-out' })
    },
  },
  'a new chat was started': { meanwhile: ({ chat }) => chat.reset() },
  'the project was closed': { meanwhile: ({ chat }) => chat.dispose() },
  'another message was sent, and taken back': {
    meanwhile: ({ chat }) => {
      chat.send('No, red')
      chat.clearQueued()
    },
  },
  'the user edited the page': {
    meanwhile: ({ chat }) =>
      chat.writeTextEdit({ before: 'a', after: 'b' }, 'a.txt', async () => true),
  },
}
for (const [what, { plan: next, begin, meanwhile }] of Object.entries(kept)) {
  const opened = await refused(next, begin)
  await meanwhile?.(opened)
  const before = await prompts()
  await signIn()
  await nothingMore()
  assert.equal(await prompts(), before, what)
  Date.now = now
  store.set(FAKE, { enabled: true })
  await opened.close()
}

/** Another message sent meanwhile goes alone. */
{
  const { chat, turns, ended, close } = await refused()
  chat.send('No, red')
  const end = ended()
  await signIn()
  await end
  await nothingMore()
  assert.equal(await prompts(), 2)
  assert.deepEqual(
    turns().map((turn) => [turn.prompt, turn.status]),
    [
      ['Make it blue', 'error'],
      ['No, red', 'done'],
    ],
  )
  await close()
}

/** Another kind of failure is the user's to try again, as ever. */
{
  const raw = '{"error":{"type":"invalid_request_error","message":"No such size: 9"}}'
  await plan({ fails: raw })
  const { chat, ended, close, turns } = await open()
  const end = ended()
  chat.send('Make it blue')
  await end
  // In the server's words, with its raw answer under them.
  assert.equal(turns()[0]?.error, 'No such size: 9')
  assert.equal(turns()[0]?.errorDetail, raw)
  store.set(FAKE, { status: 'signed-out' })
  await signIn()
  await nothingMore()
  assert.equal(await prompts(), 1)
  await close()
}

await rm(userData, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
console.log('After setup passed.')
process.exit(0)
