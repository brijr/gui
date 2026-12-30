import { afterEach, expect, test } from 'bun:test'
import { type ChildProcess, spawn } from 'node:child_process'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'

// Stopping a turn only interrupts it in Codex: a loop, an install or a dev server that it had
// started ran on, and wrote over what Undo put back. patches/@agentclientprotocol%2Fcodex-acp@*.patch
// has the adapter end them; an update of the adapter has to keep that, and to spare the others'.

let folder: string | null = null
let adapter: ChildProcess | null = null
afterEach(async () => {
  adapter?.kill('SIGKILL')
  if (folder) await rm(folder, { recursive: true, force: true })
  folder = adapter = null
})

/**
 * Codex's app-server, as far as a turn needs it. A message is the commands its turn starts; "and
 * leave" ends the turn with them running. What it's asked about them goes in `log`. Asked to end
 * them, it `ends` them, `refuses`, or is `silent`; a "stuck" one it can't end.
 */
type Ending = 'ends' | 'refuses' | 'silent'
const fakeCodex = (log: string, ending: Ending) => `
const { appendFileSync } = require('node:fs')
const send = (message) => console.log(JSON.stringify({ jsonrpc: '2.0', ...message }))
const model = { id: 'one', model: 'one', displayName: 'One', description: '', hidden: false, isDefault: true,
  defaultReasoningEffort: 'low', supportedReasoningEfforts: [], inputModalities: ['text'], additionalSpeedTiers: [], serviceTiers: [] }
const running = []
let threads = 0
let turns = 0
const turn = (status) => ({ id: 'turn-' + turns, items: [], itemsView: 'notLoaded', status, error: null, rootTurnId: null, startedAt: null, completedAt: null, durationMs: null })
const over = (status) => {
  appendFileSync(${JSON.stringify(log)}, 'over turn-' + turns + '\\n')
  send({ method: 'turn/completed', params: { threadId: 'thread', turn: turn(status) } })
}
const answers = {
  'thread/start': () => ({ thread: { id: 'thread', turns: [], status: { type: 'idle' }, cwd: process.cwd(), preview: '' }, model: 'one', modelProvider: 'fake', cwd: process.cwd(), reasoningEffort: 'low', approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: { type: 'readOnly' }, instructionSources: [] }),
  'model/list': () => ({ data: [model], nextCursor: null }),
  'account/read': () => ({ account: { type: 'apiKey' }, requiresOpenaiAuth: false }),
  'thread/backgroundTerminals/list': () => ({ data: running, nextCursor: null }),
  'thread/backgroundTerminals/terminate': ({ processId }) => {
    if (running.some((each) => each.processId === processId && each.itemId === 'stuck')) throw new Error('stuck')
    const [ended] = running.splice(running.findIndex((each) => each.processId === processId), 1)
    appendFileSync(${JSON.stringify(log)}, 'end ' + ended.itemId + '\\n')
    return { terminated: true }
  },
  'turn/start': ({ input }) => {
    turns++
    const turnId = 'turn-' + turns
    const [commands, leave] = input[0].text.split(' and ')
    setTimeout(() => {
      send({ method: 'turn/started', params: { threadId: 'thread', turn: turn('inProgress') } })
      for (const id of commands.split(' ')) {
        const item = { type: 'commandExecution', id, command: id, cwd: process.cwd(), processId: null, status: 'inProgress', source: 'agent', commandActions: [], aggregatedOutput: null, exitCode: null, durationMs: null }
        running.push({ itemId: id, processId: String(running.length + turns * 100), command: id, cwd: process.cwd() })
        send({ method: 'item/started', params: { threadId: 'thread', turnId, item, startedAtMs: 0 } })
      }
      if (leave) over('completed')
    }, 5)
    return { turn: turn('inProgress') }
  },
  'turn/interrupt': () => {
    setTimeout(() => over('interrupted'))
    return {}
  },
}
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined || !method) return
  // The adapter's own second thread, which names the chat, isn't what this is about.
  const commands = method.startsWith('thread/background')
  if (${ending === 'silent'} && commands) return
  const refuse = (message) => send({ id, error: { code: -32600, message } })
  if (method === 'thread/start' ? threads++ : ${ending === 'refuses'} && commands) return refuse('unknown')
  const answer = () => {
    try {
      send({ id, result: answers[method]?.(params) ?? { data: [], nextCursor: null } })
    } catch (error) {
      refuse(error.message)
    }
  }
  // A moment, so an adapter that doesn't wait for it is found out.
  setTimeout(answer, commands ? 30 : 0)
})
`

/** A chat with Codex through the adapter: what a turn starts, and Stop. */
async function open(ending: Ending = 'ends') {
  folder = await mkdtemp(join(tmpdir(), 'gui-codex-stop-'))
  const log = join(folder, 'log')
  await writeFile(log, '')
  await writeFile(join(folder, 'codex.cjs'), fakeCodex(log, ending))
  const codex = join(folder, 'codex')
  await writeFile(codex, `#!/bin/sh\nexec '${process.execPath}' '${join(folder, 'codex.cjs')}'\n`)
  await chmod(codex, 0o755)
  adapter = spawn(
    process.execPath,
    [join(import.meta.dirname, '../node_modules/@agentclientprotocol/codex-acp/dist/index.js')],
    {
      cwd: folder,
      env: { PATH: process.env.PATH, HOME: folder, CODEX_HOME: folder, CODEX_PATH: codex },
      stdio: ['pipe', 'pipe', process.env.SHOW ? 'inherit' : 'ignore'],
    },
  )
  const { stdin, stdout } = adapter
  if (!stdin || !stdout) throw new Error('no pipes')
  const answered = new Map<number, (message: { result?: unknown; error?: unknown }) => void>()
  let started = new Set<string>()
  let hear = () => {}
  createInterface({ input: stdout }).on('line', (line) => {
    const { id, method, params, ...message } = JSON.parse(line)
    if (!method) answered.get(id)?.(message)
    if (params?.update?.sessionUpdate === 'tool_call') started.add(params.update.toolCallId)
    hear()
  })
  const write = (message: object) =>
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
  let ids = 0
  const ask = async (method: string, params: object) => {
    const id = ++ids
    const { result, error } = await new Promise<{ result?: unknown; error?: unknown }>((done) => {
      answered.set(id, done)
      write({ id, method, params })
    })
    expect(error).toBeUndefined()
    return result as { sessionId: string; stopReason?: string }
  }
  await ask('initialize', { protocolVersion: 1, clientCapabilities: {} })
  const { sessionId } = await ask('session/new', { cwd: folder, mcpServers: [] })
  return {
    log: async () => (await readFile(log, 'utf8')).trim().split('\n'),
    turn: (text: string) => {
      started = new Set()
      return ask('session/prompt', { sessionId, prompt: [{ type: 'text', text }] })
    },
    running: (id: string) =>
      new Promise<void>((done) => {
        hear = () => started.has(id) && done()
        hear()
      }),
    stop: () => write({ method: 'session/cancel', params: { sessionId } }),
  }
}

// The stand-in is a shell script. What the adapter asks of Codex is the same on Windows.
const notOnWindows = test.skipIf(process.platform === 'win32')

notOnWindows('Stop ends the commands of the turn it stops, and no others', async () => {
  const chat = await open()
  expect(await chat.turn('dev-server and leave')).toMatchObject({ stopReason: 'end_turn' })
  const turn = chat.turn('install loop')
  await chat.running('loop')
  chat.stop()
  expect(await turn).toMatchObject({ stopReason: 'cancelled' })
  // By the time the turn reads as stopped, for Undo comes next.
  expect(await chat.log()).toEqual(['over turn-1', 'over turn-2', 'end install', 'end loop'])
})

notOnWindows('one command that can’t be ended doesn’t keep the others', async () => {
  const chat = await open()
  const turn = chat.turn('stuck loop')
  await chat.running('loop')
  chat.stop()
  expect(await turn).toMatchObject({ stopReason: 'cancelled' })
  expect(await chat.log()).toEqual(['over turn-1', 'end loop'])
})

// Gui ends a Codex that takes 10 seconds to stop, and with it what earlier turns left running. One
// that's silent is waited for once, for a second, not at every turn: each subagent has one.
for (const [ending, name] of [
  ['refuses', 'a Codex that can’t end its commands still stops, and goes on'],
  ['silent', 'so does one that doesn’t answer'],
] as const) {
  notOnWindows(
    name,
    async () => {
      const chat = await open(ending)
      const late = sleep(5000)
      for (const command of ['one', 'two', 'three', 'four', 'five', 'six']) {
        const turn = chat.turn(command)
        await chat.running(command)
        chat.stop()
        expect(await Promise.race([turn, late])).toMatchObject({ stopReason: 'cancelled' })
      }
      expect(await chat.turn('hello and leave')).toMatchObject({ stopReason: 'end_turn' })
    },
    10_000,
  )
}
