import { expect, test } from 'bun:test'
import { Openings } from '../src/main/openings'
import { deferred } from './deferred'

const tabFor = (key: string) => ({
  projectRoot: key as string | null,
  remoteOrigin: null as string | null,
})

test('a double-click finds the project already opening', async () => {
  const openings = new Openings()
  const opened = deferred<void>()
  const opening = openings.during('/app', tabFor('/app'), () => opened.promise)
  expect([openings.has('/app'), openings.has('/other')]).toEqual([true, false])
  opened.resolve()
  await opening
  expect(openings.has('/app')).toBe(false)
})

test('a project whose tab was closed while it opened can be opened again right away', async () => {
  const openings = new Openings()
  const first = { tab: tabFor('/app'), opened: deferred<void>() }
  const second = { tab: tabFor('/app'), opened: deferred<void>() }
  const winding = openings.during('/app', first.tab, () => first.opened.promise)
  first.tab.projectRoot = null
  expect(openings.has('/app')).toBe(false)

  // The first is over only now, which mustn't end the second.
  const again = openings.during('/app', second.tab, () => second.opened.promise)
  first.opened.resolve()
  await winding
  expect(openings.has('/app')).toBe(true)
  second.opened.resolve()
  await again
})

test('one that fails is no longer opening', async () => {
  const openings = new Openings()
  const failing = openings.during('/app', tabFor('/app'), () => Promise.reject(new Error('no')))
  await expect(failing).rejects.toThrow('no')
  expect(openings.has('/app')).toBe(false)
})
