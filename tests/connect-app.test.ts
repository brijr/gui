import { afterAll, afterEach, beforeEach, expect, mock, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { WindowState } from '../src/shared/types'
import { ELECTRON_EXPORTS } from './electron-stand-in'

// "Enter address": the user types where their own app runs, and Connect stands for the two cards
// that would come next. So it has to give what those give, and nothing more.

mock.module('electron', () => ({ ...ELECTRON_EXPORTS }))
const { ProjectTab } = await import('../src/main/tab')
const { nameGuard } = await import('../src/main/name-guard')
const { getStartCommand, saveStartCommand } = await import('../src/main/start-commands')
const { isTrusted, NOTHING_AGREED, trustedScripts, untrust } = await import('../src/main/trust')

const root = mkdtempSync(join(realpathSync(tmpdir()), 'gui-connect-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

const { leads } = nameGuard
const HERE = { to: 'here', address: '127.0.0.1' } as const
beforeEach(() => {
  nameGuard.leads = async (url) =>
    url.includes('myapp.test') ? HERE : { to: 'elsewhere', address: null }
})
afterEach(async () => {
  nameGuard.leads = leads
  await untrust(root)
  await saveStartCommand(root, null)
})

/** A tab with the project open, and what its names, its chat and its start hear. */
function opened({ said = 'own' as unknown } = {}) {
  const heard: string[] = []
  const at = { generation: 1 }
  const tab = Object.assign(Object.create(ProjectTab.prototype), {
    state: { project: { root, name: 'site' }, remote: null } as unknown as WindowState,
    resources: {
      generation: 1,
      stillCurrent: (generation: number) => generation === at.generation,
      names: {
        enter: async (url: string) => {
          heard.push(`yes to ${url}`)
          return said
        },
      },
      chat: { agreed: () => heard.push('the waiting message goes') },
    },
    retryStartup: async () => heard.push('starts over'),
  })
  const connect = (address: string, trusting: boolean): Promise<void> =>
    tab.connectApp(address, trusting)
  return { tab, heard, at, connect }
}

test('Connect says it’s their app and trusts the folder, and agrees to none of its scripts', async () => {
  const { heard, connect } = opened()
  await connect('https://myapp.test', true)
  expect(heard).toEqual(['yes to https://myapp.test/', 'the waiting message goes', 'starts over'])
  expect(await isTrusted(root)).toBe(true)
  expect(await trustedScripts(root)).toEqual(NOTHING_AGREED)
  expect(await getStartCommand(root)).toEqual({
    mode: 'attach',
    url: 'https://myapp.test/',
    logFile: null,
  })
})

test('an address Gui refuses leaves nothing trusted, kept or started', async () => {
  const { heard, connect } = opened()
  for (const address of [
    'http://example.com:3000',
    'http://me:pass@localhost:3000',
    'ftp://x',
    ' ',
  ])
    await expect(connect(address, true)).rejects.toThrow()
  expect(heard).toEqual([])
  // Nor one that turns out to lead elsewhere only as the yes is kept.
  const moved = opened({ said: { refused: 'The address leads somewhere else.' } })
  await expect(moved.connect('https://myapp.test', true)).rejects.toThrow('leads somewhere else')
  expect(moved.heard).toEqual(['yes to https://myapp.test/'])
  expect(await isTrusted(root)).toBe(false)
  expect(await getStartCommand(root)).toBeNull()
})

test('a card without the words about the folder doesn’t trust it: that’s asked as ever', async () => {
  const { heard, connect } = opened()
  await connect('localhost:3000', false)
  expect(await isTrusted(root)).toBe(false)
  expect(heard).toEqual(['yes to http://localhost:3000/', 'starts over'])
})

test('nothing is trusted for a project that closed while the address was looked up', async () => {
  const { heard, at, connect } = opened()
  nameGuard.leads = async () => {
    at.generation++
    return HERE
  }
  await connect('https://myapp.test', true)
  expect(heard).toEqual([])
  expect(await isTrusted(root)).toBe(false)
  expect(await getStartCommand(root)).toBeNull()
})
