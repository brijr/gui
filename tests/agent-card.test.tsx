import { afterAll, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { type AgentHealth, type ChatMeta, needsSetup } from '../src/shared/types'

// The renderer's modules reach for `window.gui` as they load; provide a minimal stand-in.
const realWindow = globalThis.window
globalThis.window = {
  gui: { getSymbols: () => Promise.resolve({}) },
} as unknown as Window & typeof globalThis
afterAll(() => {
  globalThis.window = realWindow
})

const { AgentNextStep } = await import('../src/renderer/src/agents/agent-card')
const { AgentList } = await import('../src/renderer/src/agents/agent-list')
const { AgentRow } = await import('../src/renderer/src/settings/agent-row')
const { AgentSetup, shouldShowAgentSetup } = await import('../src/renderer/src/chat/agent-setup')

function claude(overrides: Partial<AgentHealth>): AgentHealth {
  return {
    id: 'claude',
    name: 'Claude Code',
    command: null,
    installUrl: null,
    enabled: true,
    status: 'not-installed',
    message: null,
    detail: null,
    signIn: null,
    install: 'install',
    progress: null,
    update: null,
    binary: null,
    models: null,
    ...overrides,
  }
}

const render = (health: AgentHealth) =>
  renderToStaticMarkup(
    <AgentNextStep name={health.name} health={health} onSetUp={async () => undefined} />,
  )

// Someone whose own Claude Code is too old for Gui already has it: the button installs a copy
// for Gui and leaves theirs alone, as Settings has long said. Check again looks for theirs again.

test('with their own Claude Code too old, the button installs it for Gui, beside Check again', () => {
  const html = render(
    claude({
      install: 'update',
      message:
        'Gui needs Claude Code 2.1.296 or newer (yours is 2.1.200). Run `claude update` in a terminal, then check again, or let Gui install its own copy.',
    }),
  )
  expect(html).toContain('Install Claude Code for Gui')
  expect(html).toContain('Check again')
})

test('without one, it installs Claude Code, with nothing to check again', () => {
  const html = render(claude({ install: 'install' }))
  expect(html).toContain('Install Claude Code<')
  expect(html).not.toContain('for Gui')
  expect(html).not.toContain('Check again')
})

// OpenCode, Antigravity and Muse Code are the user's own: too old, one button updates theirs. It
// used to be a red error with the command in its sentence, and Try again.

const old: Partial<AgentHealth> = {
  id: 'opencode',
  name: 'OpenCode',
  command: 'opencode',
  installUrl: 'https://opencode.ai/terminal',
  status: 'too-old',
  message: 'Gui needs OpenCode 1.0.0 or newer. You have 0.14.7.',
  install: null,
  update: { version: '0.14.7', command: 'opencode upgrade', inTerminal: true },
}
const opencode = (overrides: Partial<AgentHealth> = {}) => claude({ ...old, ...overrides })
const onWindows = opencode({
  update: { version: '0.14.7', command: 'opencode upgrade', inTerminal: false },
})
const updating = opencode({
  status: 'updating',
  message: 'Updating in Terminal. Come back to Gui when it’s done.',
})
const row = (health: AgentHealth) =>
  renderToStaticMarkup(<AgentRow agentId={health.id} name={health.name} health={health} />)

test('too old: both versions, the command to read, and one button that updates it', () => {
  const html = render(opencode())
  expect(html).toContain('Gui needs OpenCode 1.0.0 or newer. You have 0.14.7.')
  expect(html).toContain('>opencode upgrade</code>')
  expect(html).toContain('Update OpenCode<')
  expect(html).toContain('Check again')
  expect(html).not.toContain('Try again')
  expect(html).not.toContain('text-danger')
})

test('while it updates, it says to come back, with a way to look again', () => {
  const html = render(updating)
  expect(html).toContain('Come back to Gui when it’s done.')
  expect(html).toContain('Check again')
  expect(html).not.toContain('Update OpenCode')
})

test('on Windows, where Gui can’t open a terminal, the button copies the command', () => {
  for (const html of [render(onWindows), row(onWindows)]) {
    expect(html).toContain('Copy command')
    expect(html).toContain('>opencode upgrade</code>')
    expect(html).not.toContain('Update OpenCode')
  }
})

test('Settings and the start screen say it needs an update, not that it’s unavailable', () => {
  const start = renderToStaticMarkup(<AgentList agents={[opencode()]} agentId="opencode" />)
  for (const html of [row(opencode()), start]) {
    expect(html).toContain('Update needed')
    expect(html).toContain('You have 0.14.7.')
    expect(html).toContain('>opencode upgrade</code>')
    expect(html).toContain('Update OpenCode<')
    expect(html).not.toContain('Unavailable')
    expect(html).not.toContain('Try again')
  }
  expect(row(updating)).toContain('Updating')
  expect(row(updating)).not.toContain('Update OpenCode')
})

test('the chat shows it over the message box before anything is sent', () => {
  for (const agent of [opencode(), updating]) {
    const meta = { agent, queuePauseReason: null } as ChatMeta
    expect(shouldShowAgentSetup(meta)).toBe(true)
    expect(renderToStaticMarkup(<AgentSetup meta={meta} />)).toContain('Set up OpenCode')
  }
})

// Issue #89: an OpenCode installed only in WSL. Trying again can't help; Windows' own can.
test('an agent that runs in WSL is to be installed on Windows, in the chat and in Settings', () => {
  const message =
    'This OpenCode runs in WSL and can’t open Windows folders. Install OpenCode on Windows to use it in Gui.'
  const inWsl = opencode({ status: 'error', message, update: null, inWsl: true })
  const card = render(inWsl)
  expect(card).toContain(message)
  expect(card).toContain('Install from website')
  expect(card).toContain('Check again')
  expect(card).not.toContain('Try again')
  expect(row(inWsl)).toContain(message)
  expect(row(inWsl)).toContain('Install OpenCode from its website')
  // Messages wait behind that card, as for one that isn't installed: sending again can't help.
  expect(needsSetup(inWsl)).toBe(true)
  expect(shouldShowAgentSetup({ agent: inWsl, queuePauseReason: null } as ChatMeta)).toBe(true)
  expect(needsSetup({ ...inWsl, inWsl: false })).toBe(false)

  // Any other error, and an agent of the user's own with no install page, as they were.
  for (const other of [{ inWsl: false }, { installUrl: null }]) {
    const html = render({ ...inWsl, ...other })
    expect(html).toContain('Try again')
    expect(html).not.toContain('Install from website')
    expect(row({ ...inWsl, ...other })).not.toContain('from its website')
  }
})

// The browser's tab closed, "Continue in your browser…" stood there for five minutes with nothing
// to press in the chat, and a button that took no press in Settings.

test('while a sign-in waits in the browser, its button is there to press again', () => {
  const waiting = claude({
    status: 'signing-in',
    message: 'Continue in your browser to sign in…',
    signIn: { methodId: 'claude-ai-login', label: 'Sign in with Claude' },
  })
  for (const html of [render(waiting), row(waiting)]) {
    expect(html).toContain('Continue in your browser')
    const button = /<button(?:(?!<button).)*?Sign in with Claude/.exec(html)?.[0]
    expect(button).toBeDefined()
    expect(button).not.toMatch(/ disabled=|aria-disabled="true"|aria-busy/)
  }
  expect(row({ ...waiting, status: 'checking' })).toMatch(/<button[^>]* disabled=/)
})
