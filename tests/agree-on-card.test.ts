import { afterAll, expect, mock, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { WindowState } from '../src/shared/types'
import { ELECTRON_EXPORTS } from './electron-stand-in'

mock.module('electron', () => ELECTRON_EXPORTS)
const { ProjectTab } = await import('../src/main/tab')
const { isTrusted, untrust } = await import('../src/main/trust')

const root = mkdtempSync(join(realpathSync(tmpdir()), 'gui-agree-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

test('the message that waits hears of a yes to what the card shows, once it’s kept, and of nothing else', async () => {
  const heard: boolean[] = []
  const chat = { agreed: () => heard.push(true) }
  const project = { root, name: 'site' }
  const tab = Object.assign(Object.create(ProjectTab.prototype), {
    state: { project, setup: null } as unknown as WindowState,
    resources: { chat },
    consent: null,
    agentStarting: 0,
    disposed: false,
    patch: (patch: object) => Object.assign(tab.state, patch),
    refreshBranch() {},
  })
  const confirm = (agreed: string | null): Promise<boolean> => tab.confirmFolder(project, agreed)
  expect(await confirm(null)).toBe(false)
  const { consent } = tab.state.setup
  // In the words it always had: they cover the agent, which is what a waiting message starts.
  expect(consent.action).toBe('trust')
  expect(consent.details[0].text).toStartWith('Your agent will work in this folder too.')
  // The card again, and a press on one that shows something else by now.
  expect(await confirm(null)).toBe(false)
  expect(await confirm('another')).toBe(false)
  expect([heard, await isTrusted(root)]).toEqual([[], false])
  // Another project opens in the tab just as they agree: it isn't told.
  const other = { agreed: () => heard.push(false) }
  const agreed = confirm(consent.id)
  setTimeout(() => (tab.resources = { chat: other }), 0)
  expect(await agreed).toBe(true)
  expect([heard, await isTrusted(root)]).toEqual([[true], true])
  // Trusted already, there's nothing to agree to.
  expect(await confirm(null)).toBe(true)
  expect(heard).toEqual([true])
  await untrust(root)
})
