// Gui's own copy of Claude Code, behind the adapter Gui comes with, as a chat starts them. Its
// model is a server on this computer, and nothing else can be reached.
import { mock } from 'bun:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, realpath } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { agentBinaries } from '../../scripts/agent-binaries'
import { ELECTRON_EXPORTS } from '../electron-stand-in'
import { remove } from './remove'

/** What Gui's own copy has to offer. A newer model goes in here as Gui's copy gets it. */
const MODELS = ['Opus 5.6', 'Sonnet 5.6', 'Fable 5.2', 'Haiku 5.5']

const root = join(import.meta.dirname, '..', '..')
const dir = await mkdtemp(join(await realpath(tmpdir()), 'gui-own-claude-'))
const project = join(dir, 'project')
for (const folder of [project, join(dir, 'config'), join(dir, 'tmp')]) mkdirSync(folder)

/** The next answers of the model, and which model was asked. Titles and the like get a plain "ok". */
type Answer = { command: string } | { text: string }
let answers: Answer[] = []
const asked: string[] = []
const api = createServer((request, response) => {
  let body = ''
  request.on('data', (chunk) => (body += chunk))
  request.on('end', () => {
    if (request.method !== 'POST' || !request.url?.startsWith('/v1/messages')) {
      return response.writeHead(404).end('{}')
    }
    const { model, tools } = JSON.parse(body) as { model: string; tools?: unknown[] }
    const works = (tools?.length ?? 0) > 2
    if (works) asked.push(model)
    const answer = (works && answers.shift()) || { text: 'ok' }
    const says = 'text' in answer
    const block = says
      ? { type: 'text', text: '' }
      : { type: 'tool_use', id: `toolu_${asked.length}`, name: 'Bash', input: {} }
    const delta = says
      ? { type: 'text_delta', text: answer.text }
      : {
          type: 'input_json_delta',
          partial_json: JSON.stringify({ command: answer.command, description: 'Deploy' }),
        }
    const usage = { input_tokens: 1, output_tokens: 1 }
    const message = { id: `msg_${asked.length}`, type: 'message', role: 'assistant', model }
    const events = [
      { type: 'message_start', message: { ...message, content: [], stop_reason: null, usage } },
      { type: 'content_block_start', index: 0, content_block: block },
      { type: 'content_block_delta', index: 0, delta },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: says ? 'end_turn' : 'tool_use' }, usage },
      { type: 'message_stop' },
    ]
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    for (const event of events) {
      response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    }
    response.end()
  })
})
await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve))
const server = `http://127.0.0.1:${(api.address() as AddressInfo).port}`

const env: NodeJS.ProcessEnv = {
  PATH: process.env.PATH,
  HOME: dir,
  USERPROFILE: dir,
  TMPDIR: join(dir, 'tmp'),
  CLAUDE_CONFIG_DIR: join(dir, 'config'),
  ANTHROPIC_BASE_URL: server,
  ANTHROPIC_API_KEY: 'made-up',
  // Nothing leaves this computer. Without usage data Claude Code has no safety check either.
  HTTPS_PROXY: 'http://127.0.0.1:1',
  NO_PROXY: '127.0.0.1',
  DISABLE_TELEMETRY: '1',
  DISABLE_ERROR_REPORTING: '1',
  DISABLE_AUTOUPDATER: '1',
  OLDER_LOG: join(dir, 'older.json'),
}
// What Windows itself needs to start a program.
for (const name of ['SystemRoot', 'ComSpec', 'PATHEXT', 'TEMP', 'APPDATA', 'LOCALAPPDATA']) {
  if (process.env[name]) env[name] = process.env[name]
}

mock.module('electron', () => ({
  ...ELECTRON_EXPORTS,
  app: Object.assign(new EventEmitter(), {
    isPackaged: false,
    getPath: () => dir,
    getAppPath: () => root,
    getVersion: () => '0.0.0',
  }),
}))
const shellEnv = { ...(await import('../../src/main/shell-env')) }
mock.module('../../src/main/shell-env', () => ({ ...shellEnv, getShellEnv: async () => env }))

// Gui's own copy, by the pin it's downloaded by, and never the one of whoever runs this.
const pin = agentBinaries(root).claude[`${process.platform}-${process.arch}`]
assert.ok(pin, 'Gui has no copy for this computer')
const own = { path: join(root, 'node_modules', pin.devDir, pin.bin), version: pin.cliVersion }
let runs = own
const binaries = { ...(await import('../../src/main/agent-binaries')) }
mock.module('../../src/main/agent-binaries', () => ({
  ...binaries,
  requireAgentBinary: async () => ({ ...runs, source: 'gui' }),
}))
const { AgentSession } = await import('../../src/main/agent')

const heard = { asks: 0, noCheck: 0 }
async function session<T>(act: (agent: InstanceType<typeof AgentSession>) => Promise<T>) {
  const agent = new AgentSession('claude', project, {
    onUpdate: () => undefined,
    onExit: () => undefined,
    onNoCheck: () => {
      heard.noCheck++
      return false
    },
    // Auto, which says yes to whatever it's asked.
    onPermission: ({ options }, resolve) => {
      heard.asks++
      resolve(options.find(({ kind }) => kind === 'allow_once')?.optionId ?? null)
    },
  })
  try {
    return await act(agent)
  } finally {
    agent.dispose()
  }
}
const tools = { type: 'http' as const, name: 'gui', url: `${server}/mcp`, headers: [] }
const secret = [{ name: 'Authorization', value: 'Bearer only-for-claude' }]
const says = (text: string) => [{ type: 'text' as const, text }]

try {
  await session(async (agent) => {
    const { models } = await agent.start({ mcpServers: [], permissions: 'auto' })
    const offered = models?.model.options ?? []
    const names = offered.map(({ name }) => name)
    for (const name of MODELS) assert.ok(names.includes(name), `${name} isn’t in ${names}`)

    // The one that's picked is the one that's asked.
    const sonnet = offered.find(({ name }) => name === 'Sonnet 5.6')
    await agent.setConfigOption(models?.model.id ?? '', sonnet?.value ?? '')
    answers = [{ text: 'Hi' }]
    await agent.prompt(says('Hi'))
    assert.deepEqual(asked, ['claude-sonnet-5-6'])

    // Its safety check can't run here, so it does nothing that needs one, and Gui hears of it.
    writeFileSync(join(project, 'deploy.sh'), 'touch deployed\n')
    answers = [{ command: 'sh ./deploy.sh' }, { text: 'Done' }]
    await agent.prompt(says('Deploy it'))
    assert.equal(existsSync(join(project, 'deployed')), false, 'it ran, and nobody had checked it')
    assert.deepEqual(heard, { asks: 0, noCheck: 1 })
  })

  // An older one of the user's own gets its settings and Gui's tools the way it can take them.
  const older = (version: string) => {
    runs = { path: join(root, 'tests', 'fixtures', 'older-claude.js'), version }
    return session((agent) =>
      agent.start({ mcpServers: [{ ...tools, headers: secret }], permissions: 'auto' }),
    ).then(
      () => assert.fail('it has no session to give'),
      (error: Error) => error.message,
    )
  }
  await older(pin.minCliVersion)
  const { args, first } = JSON.parse(readFileSync(env.OLDER_LOG ?? '', 'utf8'))
  assert.match(args[args.indexOf('--mcp-config') + 1], /only-for-claude/)
  assert.match(args[args.indexOf('--settings') + 1], /preview_open_website/)
  assert.notEqual(first.request.askWhenAutoModeCannotCheck, true)
  // A newer one is told in private: any program can read a command line.
  assert.match(await older('2.1.327'), /unknown option '--initialize-fields/)
  console.log('Gui’s own Claude Code passed.')
} finally {
  api.close()
  await remove(dir)
}
process.exit(0)
