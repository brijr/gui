// Isolated process, run by tests/permission-options.test.ts as on a Mac, on Windows and on Linux.
import { mock } from 'bun:test'
import assert from 'node:assert/strict'
import { renderToStaticMarkup } from 'react-dom/server'
import * as platform from '../../src/shared/platform'
import type { PermissionChoice, Turn } from '../../src/shared/types'

const system = process.argv[2]
const mac = system === 'mac'
mock.module('../../src/shared/platform', () => ({
  ...platform,
  IS_MAC: mac,
  IS_WINDOWS: system === 'windows',
  IS_LINUX: system === 'linux',
}))
// The renderer's modules look at the page as they load; provide a minimal stand-in.
const matchMedia = () => ({ matches: false, addEventListener: () => undefined })
Object.assign(globalThis, {
  window: { gui: { getSymbols: () => Promise.resolve({}) }, matchMedia },
  document: { addEventListener: () => undefined, documentElement: { style: {} } },
  matchMedia,
  getComputedStyle: () => ({ getPropertyValue: () => '' }),
})
const { TurnView } = await import('../../src/renderer/src/chat/turn-view')

const ALLOW = { optionId: 'once', name: 'Allow', kind: 'allow_once' }
const REJECT = { optionId: 'no', name: 'Reject', kind: 'reject_once' }

/** The classes of what holds a waiting card's options. */
function holder(options: PermissionChoice[]) {
  const card = { id: 'card', kind: 'permission', toolKind: 'execute', title: 'npm test', options }
  const items = [{ ...card, resolved: null, locations: [], diff: [] }]
  const turn = { id: 'turn', status: 'running', prompt: '', items }
  const html = renderToStaticMarkup(<TurnView turn={turn as unknown as Turn} showRedo={false} />)
  return /@container"><div class="([^"]*)"/.exec(html)?.[1]
}

const HALVES = 'grid grid-cols-2 gap-2 @sm:flex @sm:justify-end'
// "Don’t allow Ctrl+Backspace" is wider than half a narrow card, "Don’t allow ⌘⌫" isn't.
assert.equal(
  holder([ALLOW, REJECT]),
  mac ? HALVES : 'flex flex-col gap-2 @sm:flex-row @sm:flex-wrap @sm:justify-end',
)
// Answers no key gives are as wide on every system.
assert.equal(
  holder([
    { ...ALLOW, name: 'Allow all searches', kind: 'allow_always' },
    { ...REJECT, name: 'Never allow this', kind: 'reject_always' },
  ]),
  HALVES,
)
assert.equal(
  holder([{ ...ALLOW, name: 'Allow all searches in this chat', kind: 'allow_always' }, REJECT]),
  'flex flex-col gap-2',
)

console.log(`Permission options on ${system} passed.`)
process.exit(0)
