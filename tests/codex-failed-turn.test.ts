import { afterEach, expect, test } from 'bun:test'
import { type ChildProcess, spawn } from 'node:child_process'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

// When Codex's servers failed for good, its adapter answered the prompt as done, with the error as
// the reply: no Retry, and a queued message went into the same failure.
// patches/@agentclientprotocol%2Fcodex-acp@*.patch has it answer with the error; an update of the
// adapter has to keep that.

let folder: string | null = null
let adapter: ChildProcess | null = null
afterEach(async () => {
  adapter?.kill('SIGKILL')
  if (folder) await rm(folder, { recursive: true, force: true })
  folder = adapter = null
})

/**
 * Codex's app-server, as far as a turn needs it. A message is what happens in its turn, a word each:
 * `says`, `runs` (a command), `retries` and `warns` (errors the turn goes on after), `breaks` (the
 * error it ends with) and `ends` (`completed`, or `failed` with that error).
 */
const FAKE_CODEX = `
const send = (message) => console.log(JSON.stringify({ jsonrpc: '2.0', ...message }))
const model = { id: 'one', model: 'one', displayName: 'One', description: '', hidden: false, isDefault: true,
  defaultReasoningEffort: 'low', supportedReasoningEfforts: [], inputModalities: ['text'], additionalSpeedTiers: [], serviceTiers: [] }
const failed = { message: 'exceeded retry limit, last status: 429 Too Many Requests', codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 429 } }, additionalDetails: null, misalignment: null }
const threadId = 'thread'
let turns = 0
const turn = (status, error = null) => ({ id: 'turn-' + turns, items: [], itemsView: 'notLoaded', status, error, rootTurnId: null, startedAt: null, completedAt: null, durationMs: null })
const happen = (word) => {
  const turnId = 'turn-' + turns
  const error = (error, willRetry) => send({ method: 'error', params: { threadId, turnId, willRetry, error } })
  if (word === 'says') send({ method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: 'words', delta: 'Half an answer.' } })
  if (word === 'runs') {
    const item = { type: 'commandExecution', id: 'command', command: 'ls', cwd: process.cwd(), processId: null, status: 'inProgress', source: 'agent', commandActions: [], aggregatedOutput: null, exitCode: null, durationMs: null }
    send({ method: 'item/started', params: { threadId, turnId, item, startedAtMs: 0 } })
    send({ method: 'item/completed', params: { threadId, turnId, item: { ...item, status: 'completed', exitCode: 0 }, completedAtMs: 1 } })
  }
  if (word === 'retries') error(failed, true)
  if (word === 'warns') error({ ...failed, message: 'cannot steer a review', codexErrorInfo: { activeTurnNotSteerable: { turnKind: 'review' } } }, false)
  if (word === 'breaks') error(failed, false)
  if (word === 'completed') send({ method: 'turn/completed', params: { threadId, turn: turn('completed') } })
  if (word === 'failed') send({ method: 'turn/completed', params: { threadId, turn: turn('failed', failed) } })
}
const answers = {
  'thread/start': () => ({ thread: { id: threadId, turns: [], status: { type: 'idle' }, cwd: process.cwd(), preview: '' }, model: 'one', modelProvider: 'fake', cwd: process.cwd(), reasoningEffort: 'low', approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: { type: 'readOnly' }, instructionSources: [] }),
  'model/list': () => ({ data: [model], nextCursor: null }),
  'account/read': () => ({ account: { type: 'apiKey' }, requiresOpenaiAuth: false }),
  'turn/start': ({ input }) => {
    turns++
    setTimeout(() => {
      send({ method: 'turn/started', params: { threadId, turn: turn('inProgress') } })
      for (const word of input[0].text.split(' ')) happen(word)
    }, 5)
    return { turn: turn('inProgress') }
  },
}
let threads = 0
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined || !method) return
  // The adapter's own second thread, which names the chat, isn't what this is about.
  if (method === 'thread/start' && threads++) return send({ id, error: { code: -32601, message: 'no' } })
  send({ id, result: answers[method]?.(params) ?? { data: [], nextCursor: null } })
})
`

interface Answer {
  result?: { sessionId: string; stopReason?: string }
  error?: { code: number; data?: unknown }
}

/** A chat with Codex through the adapter: `turn` is how the prompt ended and what came before. */
async function open() {
  folder = await mkdtemp(join(tmpdir(), 'gui-codex-failed-'))
  await writeFile(join(folder, 'codex.cjs'), FAKE_CODEX)
  const codex = join(folder, 'codex')
  await writeFile(codex, `#!/bin/sh\nexec '${process.execPath}' '${join(folder, 'codex.cjs')}'\n`)
  await chmod(codex, 0o755)
  adapter = spawn(
    process.execPath,
    [join(import.meta.dirname, '../node_modules/@agentclientprotocol/codex-acp/dist/index.js')],
    {
      cwd: folder,
      env: { PATH: process.env.PATH, HOME: folder, CODEX_HOME: folder, CODEX_PATH: codex },
      stdio: ['pipe', 'pipe', 'ignore'],
    },
  )
  const { stdin, stdout } = adapter
  if (!stdin || !stdout) throw new Error('no pipes')
  const answered = new Map<number, (answer: Answer) => void>()
  let came: string[] = []
  createInterface({ input: stdout }).on('line', (line) => {
    const { id, method, params, ...answer } = JSON.parse(line)
    if (!method) answered.get(id)?.(answer)
    const update = params?.update
    if (update?.sessionUpdate === 'agent_message_chunk') came.push(update.content.text.trim())
    if (update?.sessionUpdate === 'tool_call') came.push(update.toolCallId)
  })
  const write = (message: object) =>
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
  let ids = 0
  const ask = (method: string, params: object) =>
    new Promise<Answer>((done) => {
      answered.set(++ids, done)
      write({ id: ids, method, params })
    })
  await ask('initialize', { protocolVersion: 1, clientCapabilities: {} })
  const { result } = await ask('session/new', { cwd: folder, mcpServers: [] })
  const sessionId = result?.sessionId
  return {
    turn: async (text: string) => {
      came = []
      const answer = await ask('session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text }],
      })
      return { ended: answer.result?.stopReason ?? answer.error?.data, came }
    },
  }
}

const LIMIT = 'exceeded retry limit, last status: 429 Too Many Requests'
const FAILED = {
  message: LIMIT,
  codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 429 } },
}

// The stand-in is a shell script. What the adapter makes of Codex's words is the same on Windows.
const notOnWindows = test.skipIf(process.platform === 'win32')

notOnWindows(
  'a turn Codex’s servers failed is one that failed, with what it did before',
  async () => {
    const chat = await open()
    expect(await chat.turn('says runs retries breaks failed')).toEqual({
      ended: FAILED,
      came: ['Half an answer.', 'command', LIMIT],
    })
    // Codex doesn't always say so before the turn is over.
    expect(await chat.turn('says failed')).toEqual({ ended: FAILED, came: ['Half an answer.'] })
    // The chat goes on.
    expect(await chat.turn('says completed')).toEqual({
      ended: 'end_turn',
      came: ['Half an answer.'],
    })
  },
)

notOnWindows('an error Codex gets past doesn’t fail its turn', async () => {
  const chat = await open()
  expect(await chat.turn('retries says completed')).toMatchObject({ ended: 'end_turn' })
  expect(await chat.turn('warns says completed')).toMatchObject({ ended: 'end_turn' })
})
