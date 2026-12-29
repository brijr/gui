import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import { waitFor } from './helpers/env'
import type { ConsentPrompt, GuiSession } from './helpers/session'
import { expect, test } from './helpers/test'
import { installToolAgent } from './helpers/tool-agent'

// A canvas Gui didn't make (written by another tool, cloned, moved) opens to look at, but its
// folder can hold agent settings that run commands, so its agent starts only once the user
// agrees. It has no setup card: the first message asks in a sheet. Trust is by folder.

const NOT_STARTED =
  'Not started: you haven’t let your agent work in this canvas. Your next message asks again.'
/** The stand-in agent writes this in its folder: there only once it has run there. */
const RAN = 'agent-ran.txt'
const MESSAGE = `TOOLS ${JSON.stringify([{ write: { path: RAN, text: 'ran' } }])}`

/** A canvas as a tool outside Gui would write it. */
function writeCanvas(folder: string, name: string) {
  mkdirSync(join(folder, 'frames'), { recursive: true })
  const frame = { id: 'home', name: 'Home', x: 0, y: 0, width: 800, height: 600 }
  const manifest = {
    version: 1,
    name,
    createdAt: 1,
    frames: [frame],
    sections: [],
    camera: null,
  }
  writeFileSync(join(folder, 'canvas.json'), JSON.stringify(manifest))
  writeFileSync(join(folder, 'frames', 'home.html'), '<!doctype html><h1>Home</h1>')
}

/** File › Open on the folder, its sheet answered with it, in the start screen shown. */
async function openCanvas(session: GuiSession, folder: string) {
  await session.app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = (() =>
      Promise.resolve({ canceled: false, filePaths: [path] })) as typeof dialog.showOpenDialog
  }, folder)
  await session.chrome.evaluate(() => window.gui.openProject())
  await waitFor(async () => {
    const state = await session.state()
    return state.board !== null && state.project?.root === folder
  }, `the canvas at ${folder}`)
}

const asks = async (session: GuiSession) =>
  (await session.consentPrompts()).filter((prompt) => prompt.message.startsWith('Let your agent'))

const trusted = (session: GuiSession): string[] => {
  const file = join(session.fixture.userData, 'trusted-projects.json')
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : []
}

const send = (chat: Page) => chat.evaluate((text) => window.gui.send(text), MESSAGE)

/** A new tab on its start screen, with the page its chat is in. */
async function newTab(session: GuiSession): Promise<Page> {
  const known = session.app.context().pages()
  await session.chrome.evaluate(() => window.gui.newTab())
  const find = () =>
    session.app
      .context()
      .pages()
      .find((page) => page.url().endsWith('/chat.html') && !known.includes(page))
  const chat = await waitFor(find, 'the new tab’s chat')
  await chat.waitForFunction(() => 'gui' in window)
  return chat
}

/** Sends the message to the stand-in agent, after `had` turns; how its turn ended. */
async function takeTurn(chat: Page, had = 0) {
  await chat.evaluate(() => window.gui.setAgent('grok'))
  await waitFor(
    () => chat.evaluate(async () => (await window.gui.getChat()).meta.agentId === 'grok'),
    'the stand-in agent',
  )
  expect(await send(chat)).toBe(true)
  return waitFor(async () => {
    const turn = (await chat.evaluate(() => window.gui.getChat())).turns[had]
    return turn && turn.status !== 'running' && turn.status
  }, 'its turn to end')
}

test('a canvas made outside Gui asks before its agent starts, and again once trust is revoked', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite', trusted: false, open: 'recent' })
  await session.declineConsentDialogs()
  const folder = join(session.fixture.base, 'landing')
  writeCanvas(folder, 'Landing')
  await openCanvas(session, folder)
  await installToolAgent(session)

  // Looking at it asks nothing.
  expect((await session.state()).board?.frames.map((frame) => frame.id)).toEqual(['home'])
  expect(await asks(session)).toEqual([])

  expect(await send(session.chat)).toBe(true)
  const declined = await session.waitForTurn(0)
  expect(declined.turn.status).toBe('cancelled')
  expect(declined.turn.items).toEqual([expect.objectContaining({ text: NOT_STARTED })])
  const [prompt, ...more] = await asks(session)
  expect(more).toEqual([])
  expect(prompt?.message).toBe('Let your agent work in Landing?')
  expect(prompt?.detail).toContain('.claude/settings.json')
  expect(prompt?.detail.endsWith(`\n\n${folder}`)).toBe(true)
  expect(existsSync(join(folder, RAN))).toBe(false)
  expect(trusted(session)).toEqual([])

  await session.expandChat()
  const retry = session.chat.getByRole('button', { name: 'Retry' })
  await expect(retry).toBeVisible()
  for (const colorScheme of ['light', 'dark'] as const) {
    await session.chrome.emulateMedia({ colorScheme })
    await session.chat.emulateMedia({ colorScheme })
    await session.shot(`declined-${colorScheme}`)
  }

  // Declined again: still blocked. Agreed: that same message goes to the agent.
  await retry.click()
  expect((await session.waitForTurn(1)).turn.status).toBe('cancelled')
  expect(existsSync(join(folder, RAN))).toBe(false)
  await session.acceptConsentDialogs()
  await retry.click()
  const ran = await session.waitForTurn(2)
  expect(ran.turn.status).toBe('done')
  expect(ran.turn.prompt).toBe(MESSAGE)
  expect(existsSync(join(folder, RAN))).toBe(true)
  expect(trusted(session)).toEqual([folder])
  expect(await asks(session)).toHaveLength(3)

  await send(session.chat)
  expect((await session.waitForTurn(3)).turn.status).toBe('done')
  expect(await asks(session)).toHaveLength(3)

  // Listed in Settings, where it can be revoked: the next message asks again.
  await session.chrome.evaluate(() => window.gui.openSettings('projects'))
  const settings = await waitFor(
    () =>
      session.app
        .context()
        .pages()
        .find((page) => page.url().endsWith('/settings.html')),
    'the settings window',
  )
  await settings.getByRole('button', { name: `Revoke trust for ${folder}` }).click()
  await waitFor(() => trusted(session).length === 0, 'trust to be revoked')
  await session.declineConsentDialogs()
  await send(session.chat)
  expect((await session.waitForTurn(4)).turn.status).toBe('cancelled')
  expect(await asks(session)).toHaveLength(4)
})

test('trust is by folder: a canvas in a trusted repo and a moved one ask, one Gui made doesn’t', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite', open: 'recent' })
  await session.declineConsentDialogs()
  const { root, base } = session.fixture

  // The repo is trusted; the canvas inside it has settings of its own.
  const inside = join(root, 'design', 'landing')
  writeCanvas(inside, 'Landing')
  await openCanvas(session, inside)
  await installToolAgent(session)
  expect(await takeTurn(session.chat)).toBe('cancelled')
  expect(await asks(session)).toHaveLength(1)

  // Made by Gui: never asks.
  const made = join(base, 'made')
  await session.app.evaluate(({ dialog }, path) => {
    dialog.showSaveDialog = (() =>
      Promise.resolve({ canceled: false, filePath: path })) as typeof dialog.showSaveDialog
  }, made)
  const madeChat = await newTab(session)
  await session.chrome.getByRole('button', { name: /New canvas/ }).click()
  await waitFor(async () => (await session.state()).project?.root === made, 'the new canvas')
  expect(await takeTurn(madeChat)).toBe('done')
  expect(await asks(session)).toHaveLength(1)

  // Moved (its tab closed first), it has its chat, and asks: trust is by path.
  const { activeTab } = await session.state()
  const movedChat = await newTab(session)
  await session.chrome.evaluate((id) => window.gui.closeTab(id), activeTab)
  const moved = join(base, 'moved')
  // A folder can't be renamed on Windows while anything still has it open.
  if (process.platform === 'win32') cpSync(made, moved, { recursive: true })
  else renameSync(made, moved)
  await openCanvas(session, moved)
  // A copy starts without one.
  const had = process.platform === 'win32' ? 0 : 1
  await waitFor(
    async () => (await movedChat.evaluate(() => window.gui.getChat())).turns.length === had,
    'the chat it had',
  )
  rmSync(join(moved, RAN), { force: true })
  expect(await takeTurn(movedChat, had)).toBe('cancelled')
  expect(existsSync(join(moved, RAN))).toBe(false)
  expect(await asks(session)).toHaveLength(2)
  expect(trusted(session)).not.toContain(moved)
})

test('a yes that comes after the canvas was closed trusts nothing', async ({ launch }) => {
  const session = await launch({ fixture: 'vite', trusted: false, open: 'recent' })
  const folder = join(session.fixture.base, 'landing')
  writeCanvas(folder, 'Landing')
  await openCanvas(session, folder)
  await installToolAgent(session)

  // The sheet stays up until the test answers it.
  await session.app.evaluate(({ dialog }) => {
    const store = globalThis as unknown as {
      guiConsentPrompts: ConsentPrompt[]
      guiAnswer: (response: number) => void
      guiSignal?: AbortSignal
    }
    store.guiConsentPrompts = []
    dialog.showMessageBox = ((...args: unknown[]) => {
      const options = args.at(-1) as ConsentPrompt & { signal?: AbortSignal }
      store.guiConsentPrompts.push({ message: options.message, detail: options.detail })
      store.guiSignal = options.signal
      return new Promise((resolve) => {
        store.guiAnswer = (response) => resolve({ response, checkboxChecked: false })
      })
    }) as typeof dialog.showMessageBox
  })
  await send(session.chat)
  await waitFor(async () => (await asks(session)).length === 1, 'the sheet')
  expect((await session.chatSnapshot()).turns[0]?.status).toBe('running')
  const { activeTab } = await session.state()
  await session.chrome.evaluate(() => window.gui.newTab())
  await session.chrome.evaluate((id) => window.gui.closeTab(id), activeTab)
  await waitFor(async () => (await session.state()).tabs.length === 1, 'the canvas closed')
  // Closing it takes the sheet down; a yes that was already on its way counts for nothing.
  const aborted = await session.app.evaluate(() => {
    const store = globalThis as unknown as {
      guiAnswer: (response: number) => void
      guiSignal?: AbortSignal
    }
    store.guiAnswer(0)
    return store.guiSignal?.aborted
  })
  expect(aborted).toBe(true)
  await openCanvas(session, folder)
  expect(trusted(session)).toEqual([])
  expect(existsSync(join(folder, RAN))).toBe(false)
})
