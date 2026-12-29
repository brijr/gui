import { expect, mock, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import type { WebContents } from 'electron'
import type { ProjectTab as Tab } from '../src/main/tab'
import { ELECTRON_EXPORTS } from './electron-stand-in'

mock.module('electron', () => ELECTRON_EXPORTS)
const { ProjectTab } = await import('../src/main/tab')
const { Inspector } = await import('../src/main/inspector')

const URL = 'http://127.0.0.1:4000/'
const PREVIEW = 7

/** A plain HTML project (or another) in a tab just made, whose blank page answers when told. */
function opening({ staticSite = true, early = false } = {}) {
  const answers: (() => void)[] = []
  const dbg = Object.assign(new EventEmitter(), {
    isAttached: () => true,
    sendCommand: (method: string) =>
      method === 'Page.addScriptToEvaluateOnNewDocument'
        ? new Promise((resolve) => {
            answers.push(() => resolve({ identifier: '1' }))
          })
        : Promise.resolve({}),
  })
  const wc = Object.assign(new EventEmitter(), {
    id: PREVIEW,
    debugger: dbg,
    isDestroyed: () => false,
  })
  const inspector = new Inspector(wc as unknown as WebContents, () => 1)
  const tab: Tab = Object.assign(Object.create(ProjectTab.prototype), {
    disposed: false,
    state: { project: { staticSite } },
    preview: { webContents: wc },
    early: { answered: () => early },
    inspector,
  })
  const page = { shown: 0 }
  return {
    inspector,
    page,
    /** The script asked for first and not answered yet is in place */
    placed: async () => {
      answers.shift()?.()
      await sleep(0)
    },
    /** The page's first bytes came: whether the tab holds them back */
    comes: (id = PREVIEW) => {
      const show = () => void page.shown++
      return tab.pageAnswered(id, URL, 200, { show, again: () => undefined })
    },
  }
}

test('a plain HTML page shows once the script that notes its texts is in place', async () => {
  const { inspector, page, placed, comes } = opening()
  inspector.takeNotes('notes')
  expect(comes()).toBe(true)
  await sleep(20)
  expect(page.shown).toBe(0)
  await placed()
  expect(page.shown).toBe(1)
  // From then on none is held.
  expect(comes()).toBe(false)
})

test('nothing else is held: another project’s page, another tab’s, one that Gui looks at first', async () => {
  for (const [options, id, held] of [
    [{ staticSite: false }, PREVIEW, false],
    [{}, PREVIEW + 1, false],
    [{ early: true }, PREVIEW, true],
  ] as const) {
    const { inspector, page, placed, comes } = opening(options)
    inspector.takeNotes('notes')
    expect(comes(id)).toBe(held)
    await placed()
    expect(page.shown).toBe(0)
  }
})

test('a blank page that never answers doesn’t hold the page up for long', async () => {
  const { inspector, page, comes } = opening()
  inspector.takeNotes('notes')
  const start = performance.now()
  comes()
  while (!page.shown && performance.now() - start < 4000) await sleep(5)
  expect(page.shown).toBe(1)
  expect(performance.now() - start).toBeGreaterThan(400)
})

test('the script of the project before this one, in the same tab, isn’t the one it waits for', async () => {
  const { inspector, page, placed, comes } = opening()
  inspector.takeNotes('another project’s')
  inspector.takeNotes('notes')
  await placed()
  comes()
  await sleep(20)
  expect(page.shown).toBe(0)
  await placed()
  expect(page.shown).toBe(1)
})
