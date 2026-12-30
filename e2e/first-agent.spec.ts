import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AGENTS } from '../src/shared/types'
import { electronExecutable, waitFor } from './helpers/env'
import type { GuiSession } from './helpers/session'
import { expect, test } from './helpers/test'

// Which agent to use, on Gui's first start (src/main/first-agent.ts). Claude Code and Codex are
// there, signed out, and the others are stand-ins on the PATH (agent-homes.ts).

const prefs = (session: GuiSession) =>
  JSON.parse(readFileSync(join(session.fixture.userData, 'prefs.json'), 'utf8'))

/** Presses Open project… and answers its sheet with the fixture. */
async function openProject(session: GuiSession) {
  await session.app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = (() =>
      Promise.resolve({ canceled: false, filePaths: [path] })) as typeof dialog.showOpenDialog
  }, session.fixture.root)
  await session.chrome.getByRole('button', { name: 'Open project…' }).click()
}

/** Speaks ACP on stdio as far as a check goes. */
const READY = String.raw`
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  for (const line of chunk.split('\n').filter(Boolean)) {
    const { id, method } = JSON.parse(line)
    if (id === undefined) continue
    const result = method === 'initialize' ? { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } : { sessionId: 's' }
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
  }
})
`

test('a first start asks which agent, moves nothing as it does, and the answer lasts', async ({
  launch,
}) => {
  const scratch = mkdtempSync(join(tmpdir(), 'gui-first-agent-'))
  // The login shell takes a while, and with it what's installed: the start screen is up by then.
  const shell = join(scratch, 'shell')
  writeFileSync(shell, '#!/bin/sh\nsleep 3\nexec /bin/sh "$@"\n')
  chmodSync(shell, 0o755)
  try {
    const session = await launch({
      fixture: 'vite',
      open: 'nothing',
      prefs: null,
      env: { SHELL: shell },
    })
    const { chrome } = session
    const open = chrome.getByRole('button', { name: 'Open project…' })
    const question = chrome.getByRole('region', { name: 'Which agent do you use?' })
    const agent = (name: string) => question.getByRole('button', { name })
    await expect(open).toBeVisible()
    expect((await session.state()).firstAgent).toBe('finding')
    await expect(question).toHaveCount(0)
    await expect(chrome.getByText('Connect your AI')).toHaveCount(0)
    const before = await open.boundingBox()

    await expect(question).toBeVisible()
    expect(await open.boundingBox()).toEqual(before)
    await expect(agent('Claude Code')).toHaveAttribute('aria-current', 'true')
    await expect(agent('Antigravity CLI Gemini')).toBeVisible()
    await session.shot('first-start')
    // The checks end meanwhile: a word at the row's end, and nothing moves.
    await expect(agent('Codex')).toContainText('Not signed in')
    expect(await open.boundingBox()).toEqual(before)

    // Picked: what it needs next is under it, and the question stays with it.
    await agent('Codex').click()
    await expect(agent('Codex')).toHaveAttribute('aria-current', 'true')
    await expect(agent('Claude Code')).not.toHaveAttribute('aria-current', 'true')
    await expect(question.getByText('Sign in to Codex to start.')).toBeVisible()
    await session.shot('first-start-picked')
    await expect.poll(() => prefs(session).agentChosen).toBe(true)
    expect(prefs(session).agentId).toBe('codex')

    await openProject(session)
    await waitFor(async () => (await session.state()).project, 'the project')
    await waitFor(async () => (await session.chatSnapshot()).meta.agentId === 'codex', 'its chat')

    // Google's agent is called Antigravity CLI: the search finds it by the name people know.
    await session.expandChat()
    await session.chat.getByRole('button', { name: /^(Model|Agent): / }).click()
    const picker = session.chat.getByRole('dialog', { name: 'Choose a model' })
    await session.chat.keyboard.type('gemini')
    await expect(picker.getByRole('option', { name: /^Antigravity CLI Gemini/ })).toBeVisible()
    await session.chat.keyboard.press('Enter')
    await expect(picker.getByRole('tab', { name: 'Antigravity CLI' })).toHaveAttribute(
      'aria-selected',
      'true',
    )
    await session.chat.keyboard.press('Escape')

    // Not asked again: signed out, it's what Gui offers to connect, as ever.
    await chrome.evaluate(() => window.gui.newTab())
    await expect(chrome.getByText('Connect your AI')).toBeVisible()
    await expect(chrome.getByText('Continue with Gemini')).toBeVisible()
    await expect(chrome.getByText('For Gemini, Gui opens Google’s page')).toHaveCount(0)
    await expect(question).toHaveCount(0)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

test('with only Google’s agent there, a first start picks it, and an ignored question is settled by opening a project', async ({
  launch,
}) => {
  const scratch = mkdtempSync(join(tmpdir(), 'gui-first-agent-'))
  const script = join(scratch, 'agent.cjs')
  writeFileSync(script, READY)
  const command = electronExecutable()
  const standIn = { command, args: [script], env: { ELECTRON_RUN_AS_NODE: '1' } }
  const standIns = join(scratch, 'stand-ins.json')
  writeFileSync(standIns, JSON.stringify({ antigravity: standIn }))
  try {
    const session = await launch({
      fixture: 'vite',
      open: 'nothing',
      // What a first start saves before the start screen, with the computer's other agents off.
      prefs: {
        agentChosen: false,
        disabledAgents: AGENTS.map(({ id }) => id).filter((id) => id !== 'antigravity'),
      },
      env: { GUI_AGENT_STAND_INS: standIns },
    })
    const { chrome } = session
    const row = chrome.getByRole('region', { name: 'Agent' })
    await expect(row).toContainText(/Antigravity CLI\s*Gemini\s*Ready/)
    await expect(chrome.getByText('Connect your AI')).toHaveCount(0)
    await session.shot('first-start-google')

    // A second one: now it's a question. Opening a project without answering is an answer.
    await chrome.evaluate(() => window.gui.setAgentEnabled('codex', true))
    const question = chrome.getByRole('region', { name: 'Which agent do you use?' })
    await expect(question).toBeVisible()
    expect(prefs(session).agentChosen).toBe(false)
    await openProject(session)
    await waitFor(
      async () => (await session.chatSnapshot()).meta.agentId === 'antigravity',
      'its chat on the agent that was picked',
    )
    await expect.poll(() => prefs(session).agentChosen).toBe(true)
    expect(prefs(session).agentId).toBe('antigravity')
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})
