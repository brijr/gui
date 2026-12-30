import { afterAll, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import type { AgentHealth, ChatMeta } from '../src/shared/types'

// The renderer's modules look at the page as they load; provide a minimal stand-in.
const matchMedia = () => ({ matches: false, addEventListener: () => undefined })
const page = {
  window: { gui: { getSymbols: () => Promise.resolve({}) }, matchMedia },
  // ProseMirror reads the browser's quirks off the page's own element.
  document: { addEventListener: () => undefined, documentElement: { style: {} } },
  matchMedia,
  getComputedStyle: () => ({ getPropertyValue: () => '' }),
}
const names = Object.keys(page) as (keyof typeof page)[]
const real = names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
Object.assign(globalThis, page)
afterAll(() => {
  for (const [name, was] of real) {
    if (was) Object.defineProperty(globalThis, name, was)
    else Reflect.deleteProperty(globalThis, name)
  }
})

const { Composer } = await import('../src/renderer/src/chat/composer')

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
