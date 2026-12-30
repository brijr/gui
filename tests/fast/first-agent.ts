// Isolated process, one for each case (tests/first-agent.test.ts): Gui reads prefs.json once.
import { mock } from 'bun:test'
import assert from 'node:assert/strict'
import {
  copyFileSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentId, WindowState } from '../../src/shared/types'
import { ELECTRON_EXPORTS } from '../electron-stand-in'

const userData = realpathSync(mkdtempSync(join(tmpdir(), 'gui-first-agent-')))
mock.module('electron', () => ({
  ...ELECTRON_EXPORTS,
  app: {
    ...ELECTRON_EXPORTS.app,
    getPath: () => userData,
    getAppPath: () => userData,
    getVersion: () => '0.0.0',
    whenReady: () => new Promise(() => undefined),
  },
}))
const file = join(userData, 'prefs.json')
const save = (name: string, value: unknown) =>
  writeFileSync(join(userData, name), JSON.stringify(value))

const { agentHealth } = await import('../../src/main/agent-status')
const { firstAgent, pickInstalledAgent } = await import('../../src/main/first-agent')
const { flushPrefsSync, getPrefs, setPrefs } = await import('../../src/main/prefs')
const { setDefaultAgent } = await import('../../src/main/settings')
const { ProjectTab } = await import('../../src/main/tab')

/** What's installed, null until Gui knows, and the agents checked since. */
let installed: AgentId[] | null = null
const checked: AgentId[] = []
agentHealth.installed = () => installed
agentHealth.ensureChecked = (id) => void checked.push(id)

/** Gui finds out what's installed, as index.ts has it. */
function find(...agents: AgentId[]) {
  installed = agents
  pickInstalledAgent()
  return firstAgent()
}
/** The agent and the mark, in the file as the next launch reads them. */
function saved() {
  flushPrefsSync()
  const { agentId, agentChosen } = JSON.parse(readFileSync(file, 'utf8'))
  return [agentId, agentChosen]
}
const startScreen = () =>
  Object.assign(Object.create(ProjectTab.prototype), {
    state: { agentId: getPrefs().agentId, firstAgent: firstAgent() } as WindowState,
    resources: { chat: null },
    patch(patch: Partial<WindowState>) {
      Object.assign(this.state, patch)
    },
  })

const cases: Record<string, () => void> = {
  'nothing saved: one agent is picked, several are asked about, none is neither'() {
    assert.equal(firstAgent(), 'finding')
    // Something else is saved before the start screen shows ("Continue without signing in").
    setPrefs({ withoutAccount: true })
    assert.deepEqual(saved(), ['claude', false])
    assert.equal(find(), null)
    assert.equal(find('claude'), 'one')
    assert.deepEqual([getPrefs().agentId, checked], ['claude', []])
    assert.equal(find('claude', 'antigravity'), 'ask')
    assert.equal(getPrefs().agentId, 'claude')
  },

  'only Google’s agent: it’s the one, and it’s checked'() {
    const tab = startScreen()
    installed = ['antigravity']
    // A window that hears of it before it's picked doesn't show the wrong one.
    assert.equal(firstAgent(), 'finding')
    assert.equal(find('antigravity'), 'one')
    tab.showDefaultAgent()
    assert.deepEqual([tab.state.agentId, tab.state.firstAgent], ['antigravity', 'one'])
    assert.deepEqual(checked, ['antigravity'])
    // The user was never asked: a second agent is a question still.
    assert.deepEqual(saved(), ['antigravity', false])
    assert.equal(find('codex', 'antigravity'), 'ask')
    assert.equal(getPrefs().agentId, 'antigravity')
  },

  'several without Claude Code: the one picked already is there'() {
    assert.equal(find('codex', 'opencode'), 'ask')
    assert.equal(getPrefs().agentId, 'codex')
  },

  'picked on the start screen, by pressing the one picked already too'() {
    find('claude', 'codex')
    const tab = startScreen()
    tab.setAgent('claude')
    assert.deepEqual([tab.state.agentId, tab.state.firstAgent], ['claude', null])
    assert.deepEqual(saved(), ['claude', true])
    assert.equal(find('codex'), null)
    assert.equal(getPrefs().agentId, 'claude')
  },

  'picked in Settings'() {
    find('claude', 'codex')
    setDefaultAgent('codex')
    assert.deepEqual(saved(), ['codex', true])
    assert.equal(find('claude'), null)
  },

  'ignored: a chat starts on the one picked already, and that settles it'() {
    find('codex', 'opencode')
    const tab = startScreen()
    // The chat is made right after: far enough for what it starts with.
    const chat = () => tab.startChat(userData, file, null, {}, {}, () => false, null)
    tab.bindChat = () => {
      throw new Error('made')
    }
    tab.waitingNotice = () => null
    assert.throws(chat, /made/)
    assert.equal(tab.state.agentId, 'codex')
    assert.deepEqual(saved(), ['codex', true])
  },

  'settings as 0.1.0-alpha.60 writes them: never asked, never switched'() {
    copyFileSync(join(import.meta.dirname, '../fixtures/prefs-0.1.0-alpha.60.json'), file)
    assert.equal('agentChosen' in JSON.parse(readFileSync(file, 'utf8')), false)
    for (const agents of [['antigravity'], ['codex', 'opencode'], []]) {
      assert.equal(find(...agents), null)
      assert.deepEqual([getPrefs().agentId, checked], ['claude', []])
    }
    // Saved again, they say so.
    setPrefs({ rulers: true })
    assert.deepEqual(saved(), ['claude', true])
  },

  'projects opened with no setting ever changed: never asked, never switched'() {
    save('recent-projects.json', [{ root: '/shop', name: 'shop', openedAt: 1 }])
    assert.equal(find('antigravity'), null)
    assert.equal(getPrefs().agentId, 'claude')
  },

  'settings that can’t be made out: never asked, never switched'() {
    writeFileSync(file, '{ "agentId": "co')
    const error = console.error
    console.error = () => undefined
    assert.equal(find('antigravity'), null)
    console.error = error
    assert.equal(getPrefs().agentId, 'claude')
  },
}

const name = process.argv[2]
if (name) {
  try {
    cases[name]()
    console.log('passed')
  } finally {
    flushPrefsSync()
    rmSync(userData, { recursive: true, force: true })
  }
} else {
  rmSync(userData, { recursive: true, force: true })
  console.log(JSON.stringify(Object.keys(cases)))
}
// Importing the tab starts timers and listeners of the app's own.
process.exit(process.exitCode ?? 0)
