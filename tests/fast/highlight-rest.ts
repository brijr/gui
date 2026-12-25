// Isolated process: a tab's picks and their outline in the page, with Electron, the page and
// the clock stood in for (fake timers, and an import of the tab that starts the app's own).
import { jest, mock } from 'bun:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import type { WebContents } from 'electron'
import type { Picked } from '../../src/shared/types'
import { ELECTRON_EXPORTS } from '../electron-stand-in'

const noop = () => undefined
mock.module('electron', () => ({
  ...ELECTRON_EXPORTS,
  app: Object.assign(new EventEmitter(), {
    isPackaged: false,
    getPath: () => '/nowhere',
    getAppPath: () => '/nowhere',
    getVersion: () => '0.0.0',
    whenReady: () => new Promise(noop),
  }),
}))
const { ProjectTab } = await import('../../src/main/tab')
const { HIGHLIGHT_MS, Inspector } = await import('../../src/main/inspector')
jest.useFakeTimers()

const settle = async () => {
  for (let turn = 0; turn < 30; turn++) await Promise.resolve()
}
const pass = async (ms: number) => {
  await settle()
  jest.advanceTimersByTime(ms)
  await settle()
}

/** A tab with these picks in its message (the node's number is the pick's), Design mode off. */
function openTab(...nodes: number[]) {
  const page = { outlined: null as unknown, draws: 0 }
  const dbg = Object.assign(new EventEmitter(), {
    isAttached: () => true,
    sendCommand: async (method: string, params: Record<string, unknown> = {}) => {
      if (method === 'Overlay.highlightNode') {
        page.outlined = params.backendNodeId
        page.draws++
      }
      if (method === 'Overlay.hideHighlight') page.outlined = null
      if (method === 'DOM.getDocument') return { root: { nodeId: 1 } }
      if (method === 'DOM.querySelector') return { nodeId: 2 }
      if (method === 'DOM.describeNode') return { node: { backendNodeId: 9 } }
      return {}
    },
  })
  const wc = Object.assign(new EventEmitter(), { debugger: dbg, isDestroyed: () => false })
  const chat = {
    meta: { selection: [] as Picked[] },
    setSelection: (selection: Picked[]) => {
      chat.meta = { selection }
      tab.onSelection(selection)
    },
  }
  const shown = { active: true }
  const tab = Object.assign(Object.create(ProjectTab.prototype), {
    inspector: new Inspector(wc as unknown as WebContents, () => 1),
    host: { isActive: () => shown.active },
    picker: { picking: false, flashResolved: noop },
    resources: { chat },
    state: { remote: null, preview: { visible: true, target: 'web' } },
    feedbackTracker: { resolveSubmitted: () => [] },
    droppedPicks: new Map(),
    pickedNodes: new Map(nodes.map((node) => [`${node}`, node])),
    cleanRegionShots: new Map(),
    shownSelection: [],
    highlightedPick: null,
    hoveredPick: null,
    rehighlightGeneration: 0,
    rehighlightShown: false,
    syncOutlined: noop,
    showFeedbackNotice: noop,
  })
  chat.setSelection(nodes.map((node) => ({ id: `${node}` }) as Picked))
  return { tab, chat, page, shown }
}

const cases: Record<string, () => Promise<void>> = {
  'Resting and pointing at the marker again': async () => {
    const { tab, chat, page } = openTab(7)
    const picks = chat.meta.selection
    await pass(HIGHLIGHT_MS - 1)
    assert.equal(page.outlined, 7)
    await pass(1)
    assert.equal(page.outlined, null)
    assert.equal(chat.meta.selection, picks)

    // It stays while the pointer does, whatever else changes, and is drawn just once.
    tab.hoverSelection('7')
    chat.setSelection([{ id: '7', note: 'Bigger' } as Picked])
    await pass(HIGHLIGHT_MS * 5)
    assert.deepEqual(page, { outlined: 7, draws: 2 })
    tab.hoverSelection(null)
    await pass(HIGHLIGHT_MS - 1)
    assert.deepEqual(page, { outlined: 7, draws: 2 })
    await pass(1)
    assert.equal(page.outlined, null)
  },
  'Pointing at it before it rests': async () => {
    const { tab, page } = openTab(7)
    await pass(HIGHLIGHT_MS - 1)
    tab.hoverSelection('7')
    await pass(HIGHLIGHT_MS * 5)
    assert.equal(page.outlined, 7)
  },
  'Nothing but the user brings it back': async () => {
    const { tab, chat, page } = openTab(6, 7)
    await pass(HIGHLIGHT_MS)
    // The chat's own news, such as a note saved, names the same picks again.
    chat.setSelection([...chat.meta.selection])
    // An agent checks one off.
    tab.resolvePicks(['7'])
    await pass(1)
    assert.deepEqual(page, { outlined: null, draws: 1 })
    assert.equal(chat.meta.selection.length, 1)
  },
  'Another tab in front': async () => {
    // A pick read, or a turn done, once its tab is out of sight.
    const { tab, chat, page, shown } = openTab()
    shown.active = false
    tab.pickedNodes.set('7', 7)
    chat.setSelection([{ id: '7' } as Picked])
    await pass(1)
    chat.setSelection([])
    await tab.highlightSelector('.save')
    assert.equal(page.draws, 0)
  },
  'The element a turn edited': async () => {
    const { tab, page } = openTab()
    await tab.highlightSelector('.save')
    assert.equal(page.outlined, 9)
    await pass(HIGHLIGHT_MS)
    tab.syncHighlight()
    await pass(1)
    assert.deepEqual(page, { outlined: null, draws: 1 })
  },
}
for (const [name, run] of Object.entries(cases)) {
  await run()
  console.log(`${name} passed.`)
}
// Importing the tab starts timers and listeners of the app's own.
process.exit(process.exitCode ?? 0)
