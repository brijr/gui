import { afterEach, beforeEach, expect, mock, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// GUI_AGENT_STAND_INS: which built-in agents an app test may start. Resolving one is the step
// every start goes through (agent.ts), a check's as well as a chat's.

let dir: string
const app = { isPackaged: false, getPath: () => dir, on: () => undefined }
mock.module('electron', () => ({ app, shell: {} }))
const { AGENTS } = await import('../src/shared/types')
const { AgentMissingError } = await import('../src/main/agent-binaries')
const { resolveAgent } = await import('../src/main/agents')

const saved = process.env.GUI_AGENT_STAND_INS
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'gui-stand-ins-'))
  process.env.GUI_AGENT_STAND_INS = join(dir, 'stand-ins.json')
})
afterEach(() => {
  app.isPackaged = false
  if (saved === undefined) delete process.env.GUI_AGENT_STAND_INS
  else process.env.GUI_AGENT_STAND_INS = saved
  rmSync(dir, { recursive: true, force: true })
})

/** The built-in agents that would start, the rest being refused as not installed. */
async function startable() {
  const ids: string[] = []
  for (const { id } of AGENTS) {
    const error = await resolveAgent(id).then(
      () => null,
      (reason: unknown) => reason,
    )
    if (error === null) ids.push(id)
    else expect(error).toBeInstanceOf(AgentMissingError)
  }
  return ids
}
const everyone = AGENTS.map(({ id }) => id as string)

test('a test run starts Claude Code, Codex and its stand-ins, none of the other installed agents', async () => {
  // No test has written the file yet.
  expect(await startable()).toEqual(['claude', 'codex'])
  writeFileSync(join(dir, 'stand-ins.json'), JSON.stringify({ muse: { command: '/bin/fake' } }))
  expect(await startable()).toEqual(['claude', 'codex', 'muse'])
  expect((await resolveAgent('muse')).launch).toMatchObject({ command: '/bin/fake' })
  // The user's own agents (agents.json) are the test's too: its profile is its own.
  writeFileSync(join(dir, 'agents.json'), JSON.stringify({ Mine: { command: '/bin/mine' } }))
  expect((await resolveAgent('custom:Mine')).launch).toMatchObject({ command: '/bin/mine' })
})

test('without it, and in the packaged app, every agent can start', async () => {
  app.isPackaged = true
  expect(await startable()).toEqual(everyone)
  app.isPackaged = false
  // As the runs with real agents set it (smoke/agents.spec.ts).
  process.env.GUI_AGENT_STAND_INS = ''
  expect(await startable()).toEqual(everyone)
})
