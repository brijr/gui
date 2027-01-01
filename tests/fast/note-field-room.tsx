// Isolated process, run by tests/note-field-room.test.ts as on a Mac, on Windows and on Linux.
import { mock } from 'bun:test'
import assert from 'node:assert/strict'
import { renderToStaticMarkup } from 'react-dom/server'
import * as platform from '../../src/shared/platform'
import type { NoteFieldMode } from '../../src/shared/types'

const system = process.argv[2]
const mac = system === 'mac'
mock.module('../../src/shared/platform', () => ({
  ...platform,
  IS_MAC: mac,
  IS_WINDOWS: system === 'windows',
  IS_LINUX: system === 'linux',
}))
// The renderer's modules reach for `window.gui` as they load; provide a minimal stand-in.
Object.assign(globalThis, { window: { gui: { getSymbols: () => Promise.resolve({}) } } })
const { PickNoteField } = await import('../../src/renderer/src/pick/note-field')

const none = () => undefined
/** The classes of what holds the keys, and of "For agent", in a field that is for `mode`. */
function row(mode: NoteFieldMode) {
  const html = renderToStaticMarkup(
    <PickNoteField
      number={1}
      rect={{ x: 40, y: 40, width: 200, height: 40 }}
      room={{ width: 900, height: 600 }}
      value=""
      mode={mode}
      onChange={none}
      onSave={none}
      onSubmit={none}
      onComment={none}
      onCancel={none}
      onRemove={none}
    />,
  )
  return {
    keys: /border-t-hairline[^>]*><span class="([^"]*)"/.exec(html)?.[1]?.split(' ') ?? [],
    agent: /<span class="([^"]*)"[^>]*>For agent</.exec(html)?.[1]?.split(' ') ?? null,
  }
}

const LINE = 'flex items-center gap-1.5 whitespace-nowrap text-caption text-subtle select-none'
for (const mode of ['comment', 'feedback', 'remote', 'note'] as const) {
  const { keys, agent } = row(mode)
  // On a Mac, where keys are symbols, all on one line as ever.
  if (mac) assert.equal(keys.join(' '), LINE)
  // Keys with names: what there's no room for goes under the rest, not over the trash button.
  else for (const needed of ['min-w-0', 'flex-wrap']) assert.ok(keys.includes(needed), needed)
  assert.equal(agent !== null, mode === 'remote')
  if (agent) assert.equal(agent.includes('shrink-0'), !mac)
}

console.log(`Note field on ${system} passed.`)
process.exit(0)
