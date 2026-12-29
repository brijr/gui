import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Edit } from '../fixtures/edit-agent'
import { type Files, open, userData } from './chat-undo/setup'

// A chat with an agent in it, for the cases of what a turn changes in a folder with a git
// repository of its own: only what the agent says that it did tells of that.

const plan = join(userData, 'plan.json')
const agent = {
  command: process.execPath,
  args: [join(import.meta.dirname, '..', 'fixtures', 'edit-agent.ts')],
  env: { EDIT_PLAN: plan },
}
writeFileSync(join(userData, 'stand-ins.json'), JSON.stringify({ claude: agent }))
process.env.GUI_AGENT_STAND_INS = join(userData, 'stand-ins.json')
const { agentHealth } = await import('../../src/main/agent-status')
const { trust } = await import('../../src/main/trust')
const health = agentHealth as unknown as {
  check: () => Promise<void>
  set: (id: string, patch: object) => void
}
health.check = () => Promise.resolve()
await agentHealth.rescan()
health.set('claude', { status: 'ready' })

export const git = (dir: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=a', '-c', 'user.email=a@a.a', ...args], {
    cwd: dir,
    stdio: 'ignore',
  })
export const commit = (dir: string) => {
  git(dir, 'init', '-q')
  git(dir, 'add', '-A')
  git(dir, 'commit', '-qm', 'first')
}

export const uncovered = (name: string) =>
  `Undo doesn’t cover ${name}. Gui doesn’t record folders with a git repository of their own.`
export const left = (name: string, action = 'Undo') =>
  `${action} left ${name} alone. Gui doesn’t record folders with a git repository of their own, so it can’t ${action.toLowerCase()} changes to them.`

const START = { 'app.ts': 'old\n', 'web/page.ts': 'old\n', 'web/a/b.ts': 'old\n' }

/** A project whose folder "web" is made ready by `prepare`, with an agent in its chat. */
export async function start(name: string, prepare: (root: string) => void, files: Files = {}) {
  const tab = await open(name, { ...START, ...files })
  const root = join(userData, name)
  await trust(root)
  prepare(root)
  return {
    ...tab,
    root,
    async ask(...edits: Edit[]) {
      writeFileSync(plan, JSON.stringify(edits))
      const end = new Promise((resolve) => tab.chat.once('turnEnd', resolve))
      assert.equal(tab.chat.send('Go'), true)
      await end
      const turn = tab.chat.snapshot().turns.at(-1)
      assert.equal(turn?.status, 'done', turn?.error ?? '')
      return { id: turn.id, changed: turn.changes?.map(({ path }) => path) }
    },
  }
}
export const write = (path: string, text = 'new\n') => ({ write: path, text })
