import { afterAll, afterEach, expect, mock, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Isolated process, run by tests/agent-sign-in-report.test.ts with `bun test`: Gui's own
// AgentSession talks ACP to a stand-in for Claude's adapter (a script, no login and no model),
// with the login shell's env stubbed, and a run keeps the first stubs it loads.
//
// claude-agent-acp starts a session when Claude Code isn't signed in, and only the first prompt
// fails. It does say so: `_auth/status_update` with `authStatus.kind: 'none'`, an extension it
// names in its capabilities. A check reads that, so the user is asked to sign in before their
// first message rather than by its failure.

const dir = mkdtempSync(join(tmpdir(), 'gui-sign-in-report-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

mock.module('electron', () => ({
  app: { isPackaged: false, getPath: () => dir, on: () => undefined },
  shell: {},
}))
mock.module('../../src/main/shell-env', () => ({
  getShellEnv: async () => ({ PATH: process.env.PATH ?? '', HOME: dir }),
  onShellEnvArrived: () => () => undefined,
  addToPath: async () => undefined,
}))

/**
 * Speaks just enough ACP. Its mode (argv[2]) says what it reports: `signed-out` and
 * `signed-in` as it answers initialize, as the adapter's own read of the login usually lands;
 * `late` only after the session is up; `silent` nothing; `unnamed` reports signed out without
 * naming the extension.
 */
const AGENT = String.raw`
const mode = process.argv[2]
const write = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
const report = (kind) =>
  write({ method: '_auth/status_update', params: { authStatus: { kind, label: kind } } })
const handle = ({ id, method }) => {
  if (id === undefined || !method) return
  if (method === 'initialize') {
    write({
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: mode === 'unnamed' ? {} : { _meta: { authStatus: {} } },
        authMethods: [
          {
            id: 'claude-ai-login',
            name: 'Claude Subscription',
            description: 'Use Claude subscription',
            type: 'terminal',
            args: ['--cli', 'auth', 'login', '--claudeai'],
          },
        ],
      },
    })
    if (mode === 'signed-out' || mode === 'unnamed') report('none')
    if (mode === 'signed-in') report('account')
    return
  }
  if (method === 'session/new') {
    write({ id, result: { sessionId: 'check' } })
    if (mode === 'late') setTimeout(() => report('none'), 150)
    return
  }
  write({ id, error: { code: -32601, message: 'Method not found' } })
}
let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  for (let end = buffer.indexOf('\n'); end !== -1; end = buffer.indexOf('\n')) {
    const line = buffer.slice(0, end).trim()
    buffer = buffer.slice(end + 1)
    if (line) handle(JSON.parse(line))
  }
})
`
const script = join(dir, 'claude-adapter.cjs')
writeFileSync(script, AGENT)
const standIns = join(dir, 'stand-ins.json')
process.env.GUI_AGENT_STAND_INS = standIns

const { AgentAuthError, AgentSession } = await import('../../src/main/agent')

const noop = {
  onUpdate: () => undefined,
  onPermission: (_request: unknown, resolve: (id: string | null) => void) => resolve(null),
  onExit: () => undefined,
}
const sessions: InstanceType<typeof AgentSession>[] = []
afterEach(() => {
  for (const session of sessions.splice(0)) session.dispose()
})

/** Claude's check session, run against the stand-in in `mode`. */
async function started(mode: string) {
  writeFileSync(
    standIns,
    JSON.stringify({ claude: { command: process.execPath, args: [script, mode] } }),
  )
  // Windows keeps a child's working directory locked until the child has exited.
  const session = new AgentSession('claude', import.meta.dirname, noop)
  sessions.push(session)
  await session.start({ mcpServers: [] })
  return session
}

test('an agent that reports it isn’t signed in needs a sign-in, with its own sign-in method', async () => {
  const session = await started('signed-out')
  const error = await session.signInRequired(2_000)
  expect(error).toBeInstanceOf(AgentAuthError)
  expect(error?.message).toBe('Claude Code is not signed in.')
  expect(error?.methods.map((method) => [method.id, method.terminalArgs])).toEqual([
    ['claude-ai-login', ['--cli', 'auth', 'login', '--claudeai']],
  ])
})

test('one that reports a login doesn’t', async () => {
  const session = await started('signed-in')
  expect(await session.signInRequired(2_000)).toBeNull()
})

test('a report that comes just after the session is up still counts', async () => {
  const session = await started('late')
  expect(await session.signInRequired(2_000)).toBeInstanceOf(AgentAuthError)
})

test('an agent that says nothing is taken as it was before: ready, after a short wait', async () => {
  const session = await started('silent')
  const begun = Date.now()
  expect(await session.signInRequired(300)).toBeNull()
  expect(Date.now() - begun).toBeGreaterThanOrEqual(250)
})

test('a report from an agent that doesn’t name the extension is ignored, without waiting', async () => {
  const session = await started('unnamed')
  const begun = Date.now()
  expect(await session.signInRequired(2_000)).toBeNull()
  expect(Date.now() - begun).toBeLessThan(1_000)
})
