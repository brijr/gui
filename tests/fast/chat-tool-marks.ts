// Isolated process: the Electron stub must not replace modules used by other fast tests.
import { mock } from 'bun:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AGENTS, type AgentId } from '../../src/shared/types'
import { ELECTRON_EXPORTS } from '../electron-stand-in'
import { asksCodex, listTools, type Marks } from '../tool-marks'
import { remove } from './remove'

// Each agent Gui knows starts in a chat, which hands it Gui's tools: Codex alone may act on the
// page unasked, and only a custom agent's name says 'codex' too.

const userData = await mkdtemp(join(tmpdir(), 'gui-tool-marks-'))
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

const agent = {
  command: process.execPath,
  args: [join(import.meta.dirname, '..', 'fixtures', 'fake-acp-agent.ts')],
  env: { FAKE_LOG: join(userData, 'log'), FAKE_PLAN: join(userData, 'plan') },
}
await writeFile(join(userData, 'log'), '')
await writeFile(join(userData, 'plan'), '{}')
await writeFile(join(userData, 'agents.json'), JSON.stringify({ codex: agent }))
await writeFile(
  join(userData, 'stand-ins.json'),
  JSON.stringify(Object.fromEntries(AGENTS.map(({ id }) => [id, agent]))),
)
process.env.GUI_AGENT_STAND_INS = join(userData, 'stand-ins.json')

const history = await import('../../src/main/history')
const { agentHealth } = await import('../../src/main/agent-status')
const { ChatController } = await import('../../src/main/chat')
const { startMcpServer } = await import('../../src/main/mcp-server')
const { trust } = await import('../../src/main/trust')

const health = agentHealth as unknown as {
  check: (id: AgentId) => Promise<void>
  set: (id: AgentId, patch: object) => void
}
health.check = () => Promise.resolve()
await agentHealth.rescan()

const root = join(userData, 'project')
await mkdir(root)
await trust(root)

/** What a chat with `agentId` hands it, as the agent then reads it. */
async function told(agentId: AgentId) {
  health.set(agentId, { status: 'ready' })
  const mcp = await startMcpServer({} as never, {} as never, {} as never)
  let config: object | null = null
  const file = await history.claimHistoryFile(root)
  const checkpoints = {
    snapshot: async () => 'a'.repeat(40),
    diff: async () => [],
    turnSlot: () => ({ ready: Promise.resolve(), release: noop }),
    storeEarly: () => new Promise(noop),
  }
  const chat = new ChatController(root, checkpoints as never, {
    agentId,
    docked: false,
    saved: null,
    historyFile: file,
    recordings: { retain: noop, attachments: async () => [] } as never,
    toolAccess: (onReach) => {
      const access = mcp.session(onReach)
      return {
        ...access,
        config: (...given) => {
          const made = access.config(...given)
          config = made
          return made
        },
      }
    },
    viewport: () => null,
    startupReport: () => '',
  })
  const end = new Promise<void>((resolve) => chat.once('turnEnd', () => resolve()))
  assert.equal(chat.send('Hi'), true, agentId)
  await end
  assert.ok(config, agentId)
  const marks = await listTools(config)
  await chat.dispose()
  history.releaseHistoryFile(file)
  mcp.close()
  return marks
}

const asks = (marks: Map<string, Marks>, name: string) => {
  const mark = marks.get(name)
  assert.ok(mark, name)
  return asksCodex(mark)
}

try {
  for (const id of [...AGENTS.map((each) => each.id), 'custom:codex' as AgentId]) {
    const marks = await told(id)
    assert.equal(asks(marks, 'preview_click'), id !== 'codex', id)
    if (id === 'codex') assert.equal(asks(marks, 'preview_open_website'), true)
  }
  console.log('Tool marks passed.')
} finally {
  // What stays in the temporary folder says nothing of Gui: a test that passed still does.
  await remove(userData).catch((error) => console.log(`Left behind: ${error.message}`))
}
process.exit(0)
