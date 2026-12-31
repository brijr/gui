// The message box while its agent is set up. Run by tests/composer-setup.test.ts in a process of its
// own: the renderer's modules keep the stand-in page they were loaded with.
import { expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import type { AgentHealth, ChatFloat, ChatMeta } from '../../src/shared/types'

// The renderer's modules look at the page as they load; provide a minimal stand-in.
const matchMedia = () => ({ matches: false, addEventListener: () => undefined })
const page = {
  window: { gui: { getSymbols: () => Promise.resolve({}) }, matchMedia },
  // ProseMirror reads the browser's quirks off the page's own element.
  document: { addEventListener: () => undefined, documentElement: { style: {} } },
  matchMedia,
  getComputedStyle: () => ({ getPropertyValue: () => '' }),
}
Object.assign(globalThis, page)

const { Composer } = await import('../../src/renderer/src/chat/composer')
const { composerRoom } = await import('../../src/renderer/src/chat/chat-panel')
const { useChat } = await import('../../src/renderer/src/chat/store')

/** The message box of a first chat, with its agent as `health` says. */
function box(health: Partial<AgentHealth>, more: Partial<ChatMeta> = {}) {
  const agent = { id: 'claude', name: 'Claude Code', enabled: true, message: null, ...health }
  const meta = {
    agent,
    agentId: 'claude',
    agentName: 'Claude Code',
    agents: [],
    autoApprove: true,
    canSelect: true,
    commands: [],
    problems: [],
    queue: [],
    selection: [],
    status: 'idle',
    ...more,
  } as unknown as ChatMeta
  return renderToStaticMarkup(<Composer meta={meta} running={false} />)
}

// A first chat with an agent to set up: the card, the hint to try Design mode and the note about
// Auto were more than a floating chat has room for, so Send was cut off under them.
test('while the agent is being set up, its card has the place of the Design mode hint', () => {
  const setups: Partial<AgentHealth>[] = [
    { status: 'not-installed', install: 'install' },
    { status: 'not-installed', install: 'update' },
    { status: 'installing', install: 'install' },
    { status: 'signed-out' },
    { status: 'signing-in' },
    { status: 'too-old' },
  ]
  for (const health of setups) {
    const html = box(health)
    expect(html).toContain('Set up Claude Code')
    expect(html).not.toContain('Point something out')
    expect(html).toContain('Auto is on: your agent')
  }
  // A download that failed keeps the card while a message waits for it.
  const failed = { status: 'error', install: 'update' } as const
  expect(box(failed, { queuePauseReason: 'setup' })).not.toContain('Point something out')
})

test('once it is ready, the hint is there', () => {
  expect(box({ status: 'ready' })).toContain('Point something out')
  expect(box({ status: 'checking' })).toContain('Point something out')
  expect(box({ status: 'error' })).toContain('Point something out')
})

// Three fifths of the smallest window's panel cut Send off under the card.
test('before the first message, the message box has the whole panel', () => {
  const room = (panelHeight: number, collapsed: boolean, first: boolean) =>
    composerRoom({ panelHeight, collapsed } as ChatFloat, first)
  // The panel of a 960x640 window: its borders, and the header once that shows, are not the box's.
  expect(room(360, true, true)).toBe(358)
  expect(room(360, false, true)).toBe(322)
  // With a conversation, and before the panel's height is known, it's as it was.
  expect(room(360, true, false)).toBe(216)
  expect(room(360, false, false)).toBe(216)
  expect(room(0, true, true)).toBeUndefined()
  // Beside the preview, where the panel's height is the window's.
  const form = () =>
    box({ status: 'too-old' })
      .match(/<form class="([^"]*)"/)?.[1]
      ?.split(' ')
  expect(form()).toContain('shrink')
  expect(form()).not.toContain('max-h-3/5')
  // What a render to text reads the chat from.
  Object.assign(useChat.getInitialState(), { turnIds: ['first'] })
  expect(form()).toContain('max-h-3/5')
  expect(form()).not.toContain('shrink')
})
