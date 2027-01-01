import { afterAll, afterEach, beforeEach, expect, mock, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { MenuItemConstructorOptions, WebContents } from 'electron'
import { IS_WINDOWS } from '../../src/shared/platform'
import type { AgentHealth, AgentId } from '../../src/shared/types'
import { ELECTRON_EXPORTS } from '../electron-stand-in'

// Isolated process, run by tests/only-if-installed.test.ts with `bun test`: Gui's own lists, on a
// PATH of the test's own. No agent is started.
//
// Cursor is offered only to someone who has it (AgentInfo.onlyIfInstalled). It never goes from
// under someone who chose it, and nothing comes and goes while Gui is still looking.

const dir = mkdtempSync(join(tmpdir(), 'gui-only-if-installed-'))
const bin = join(dir, 'bin')
mkdirSync(bin)

class Stub extends EventEmitter {}
const noop = () => undefined
mock.module('electron', () => ({
  ...ELECTRON_EXPORTS,
  app: Object.assign(new Stub(), {
    isPackaged: false,
    getPath: () => dir,
    getAppPath: () => dir,
    getVersion: () => '0.0.0',
    whenReady: () => new Promise(noop),
  }),
}))
/** Holds the login shell's answer, as a slow one does. */
let shell: Promise<void> = Promise.resolve()
mock.module('../../src/main/shell-env', () => ({
  getShellEnv: async () => {
    await shell
    return { PATH: bin, HOME: dir }
  },
  loginShellPath: () => bin,
  onShellEnvArrived: () => noop,
  refreshShellEnv: async () => undefined,
  addToPath: async () => undefined,
}))
delete process.env.GUI_AGENT_STAND_INS

const { AgentHealthStore, agentHealth } = await import('../../src/main/agent-status')
const { agentMenuItems } = await import('../../src/main/agents')
const { pickerFields } = await import('../../src/main/chat-models')
const { flushPrefsSync, setPrefs } = await import('../../src/main/prefs')
const { getSettings } = await import('../../src/main/settings')

// Starting agents is another test's.
const noChecks = (store: InstanceType<typeof AgentHealthStore>) => {
  store.check = async () => undefined
  return store
}
noChecks(agentHealth)

const cli = (name: string) => join(bin, IS_WINDOWS ? `${name}.cmd` : name)
function install(name: string) {
  writeFileSync(cli(name), '')
  chmodSync(cli(name), 0o755)
}

/** Where an agent shows, for someone in a chat with `chat`. */
async function lists(id: AgentId, chat: AgentId = 'claude') {
  const picker = pickerFields(chat, null)
  const items = agentMenuItems(agentHealth.offered(), null, null, noop, noop)
  const submenu = items.find((item) => item.label === 'Not Installed')?.submenu
  const missing = Array.isArray(submenu) ? submenu : []
  const { name } = agentHealth.list().find((agent) => agent.id === id) as AgentHealth
  const named = (menu: MenuItemConstructorOptions[]) => menu.some((item) => item.label === name)
  const settings = await getSettings({} as WebContents)
  const shown = {
    settings: settings.agents.find((agent) => agent.id === id)?.status,
    picker: picker.agents.find((agent) => agent.id === id)?.status,
    search: picker.unlistedAgents.find((agent) => agent.id === id)?.note,
    menu: named(items) ? 'listed' : named(missing) ? 'not installed' : undefined,
  }
  return Object.fromEntries(Object.entries(shown).filter(([, value]) => value !== undefined))
}
const NOT_INSTALLED = {
  settings: 'not-installed',
  search: 'Not installed',
  menu: 'not installed',
}
const FOUND = { settings: 'unknown', picker: 'unknown', menu: 'listed' }

beforeEach(async () => {
  rmSync(cli('cursor-agent'), { force: true })
  shell = Promise.resolve()
  setPrefs({ disabledAgents: [], agentId: 'claude' })
  await agentHealth.rescan()
})
const stores: InstanceType<typeof AgentHealthStore>[] = []
afterEach(() => {
  for (const store of stores.splice(0)) store.dispose()
})
afterAll(async () => {
  agentHealth.dispose()
  flushPrefsSync()
  await new Promise((resolve) => setTimeout(resolve, 100))
  rmSync(dir, { recursive: true, force: true })
})

test('without Cursor, no list names it; the others are listed as they were', async () => {
  expect(await lists('cursor')).toEqual({})
  expect(await lists('devin')).toEqual(NOT_INSTALLED)
})

test('with Cursor, it’s in every list', async () => {
  install('cursor-agent')
  await agentHealth.rescan()
  expect(await lists('cursor')).toEqual(FOUND)
})

test('installed while Gui is open, it comes as the user is back; taken away again, it goes', async () => {
  expect(await lists('cursor')).toEqual({})
  install('cursor-agent')
  await agentHealth.onAppFocus()
  expect(await lists('cursor')).toEqual(FOUND)
  rmSync(cli('cursor-agent'))
  await agentHealth.onAppFocus()
  expect(await lists('cursor')).toEqual({})
})

test('chosen and missing, it stays, and says it isn’t installed', async () => {
  // A chat made with it, while another agent is the default.
  const { picker, settings } = await lists('cursor', 'cursor')
  expect({ picker, settings }).toEqual({ picker: 'not-installed', settings: undefined })
  // Open in a tab, which index.ts tells the store of.
  const { inUse } = agentHealth
  agentHealth.inUse = (id) => id === 'cursor'
  expect(await lists('cursor')).toEqual(NOT_INSTALLED)
  agentHealth.inUse = inUse
  // The default agent.
  setPrefs({ agentId: 'cursor' })
  expect(await lists('cursor', 'cursor')).toEqual({
    settings: 'not-installed',
    picker: 'not-installed',
    menu: 'not installed',
  })
  // It has no page of its own to install it from any more.
  const cursor = agentHealth.list().find(({ id }) => id === 'cursor')
  expect(cursor?.installUrl).toBeNull()
})

/** A launch, its login shell slow: whether Cursor is offered while Gui looks, and once it has. */
async function launch() {
  let answer = noop
  shell = new Promise<void>((resolve) => {
    answer = resolve as typeof noop
  })
  const store = noChecks(new AgentHealthStore())
  stores.push(store)
  const offered = () => store.offered().some(({ id }) => id === 'cursor')
  const before = offered()
  const scan = store.rescan()
  await new Promise((resolve) => setTimeout(resolve, 5))
  expect(offered()).toBe(before)
  // Another agent is there as ever, and the one chosen, whatever it is.
  expect(store.offered().some(({ id }) => id === 'devin')).toBe(true)
  expect(store.offered('cursor').some(({ id }) => id === 'cursor')).toBe(true)
  answer()
  await scan
  return { store, before, after: offered() }
}

test('while Gui looks, it shows only to someone who had it', async () => {
  const never = await launch()
  expect([never.before, never.after]).toEqual([false, false])

  // Just installed: it comes once it’s found.
  install('cursor-agent')
  const first = await launch()
  expect([first.before, first.after]).toEqual([false, true])
  // A check finds it, signed in or not, which the next launch remembers.
  const store = first.store as unknown as {
    set: (id: AgentId, patch: Partial<AgentHealth>) => void
  }
  store.set('cursor', { status: 'signed-out' })
  first.store.dispose()
  const second = await launch()
  expect([second.before, second.after]).toEqual([true, true])
  second.store.dispose()

  // Uninstalled between two launches: gone once Gui has looked, and not there at all after.
  rmSync(cli('cursor-agent'))
  const third = await launch()
  expect([third.before, third.after]).toEqual([true, false])
  third.store.dispose()
  const fourth = await launch()
  expect([fourth.before, fourth.after]).toEqual([false, false])
})
