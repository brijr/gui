import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Turn } from '../src/shared/types'
import { electronExecutable, waitFor } from './helpers/env'
import { type GuiSession, standInsFile } from './helpers/session'
import { expect, test } from './helpers/test'

/** Stand-in ACP agent that advertises image support + slash commands and logs every prompt block. */
const AGENT_SCRIPT = String.raw`
const { appendFileSync } = require('node:fs')
const [log] = process.argv.slice(2)
const COMMANDS = [
  { name: 'compact', description: 'Summarize the conversation' },
  { name: 'review', description: 'Review changes', input: { hint: 'branch or PR' } },
]
const write = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
const notify = (sessionId, update) => write({ method: 'session/update', params: { sessionId, update } })
const handle = ({ id, method, params }) => {
  if (id === undefined || method === undefined) return
  if (method === 'initialize') {
    return write({
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { promptCapabilities: { image: true } },
        authMethods: [],
      },
    })
  }
  if (method === 'session/new') {
    write({ id, result: { sessionId: 'session-1' } })
    setTimeout(() => notify('session-1', { sessionUpdate: 'available_commands_update', availableCommands: COMMANDS }), 0)
    return
  }
  if (method === 'session/prompt') {
    appendFileSync(log, JSON.stringify(params.prompt) + '\n')
    return write({ id, result: { stopReason: 'end_turn' } })
  }
  write({ id, error: { code: -32601, message: 'Method not found' } })
}
let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  for (let end = buffer.indexOf('\n'); end !== -1; end = buffer.indexOf('\n')) {
    const line = buffer.slice(0, end).trim()
    buffer = buffer.slice(end + 1)
    if (line) handle(JSON.parse(line))
  }
})
`

type Block = { type: string; text?: string; mimeType?: string }

async function useStandIn(session: GuiSession) {
  const { base } = session.fixture
  const log = join(base, 'prompts.ndjson')
  const script = join(base, 'attachments-agent.cjs')
  writeFileSync(script, AGENT_SCRIPT)
  writeFileSync(
    standInsFile(session.fixture),
    JSON.stringify({
      pi: {
        command: electronExecutable(),
        args: [script, log],
        env: { ELECTRON_RUN_AS_NODE: '1' },
      },
    }),
  )
  await session.waitForPreview()
  await session.chrome.evaluate(() => window.gui.checkAgents('pi'))
  await waitFor(
    async () =>
      (await session.state()).agents.some((agent) => agent.id === 'pi' && agent.status === 'ready'),
    'Pi stand-in to be ready',
  )
  await session.chrome.evaluate(() => window.gui.setAgent('pi'))
  await waitFor(async () => {
    const { meta } = await session.chatSnapshot()
    return meta.agentId === 'pi' && meta.agent?.status === 'ready'
  }, 'Pi to be selected and ready')
  return {
    prompts: (): Block[][] =>
      existsSync(log)
        ? readFileSync(log, 'utf8')
            .split('\n')
            .filter(Boolean)
            .map((line) => JSON.parse(line) as Block[])
        : [],
  }
}

/** Valid 1x1 red PNG buffer. */
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
  'base64',
)

/** Valid 0.5s 8 kHz mono PCM WAV buffer so Chromium decodes duration & plays cleanly. */
function silentWav(): Buffer {
  const sampleRate = 8000
  const samples = 4000
  const dataSize = samples * 2
  const buf = Buffer.alloc(44 + dataSize)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(36 + dataSize, 4)
  buf.write('WAVE', 8)
  buf.write('fmt ', 12)
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(sampleRate, 24)
  buf.writeUInt32LE(sampleRate * 2, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36)
  buf.writeUInt32LE(dataSize, 40)
  return buf
}

function savedHistory(userData: string): Turn[] | null {
  const dir = join(userData, 'chats')
  if (!existsSync(dir)) return null
  const file = readdirSync(dir).find((name) => /^[0-9a-f]+\.json$/.test(name))
  if (!file) return null
  return (JSON.parse(readFileSync(join(dir, file), 'utf8')) as { turns: Turn[] }).turns
}

test('composer + menu opens unhighlighted, triggers / commands, and shows quiet @ empty hint', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await useStandIn(session)
  const { chat } = session

  const box = chat
    .getByRole('textbox', { name: /^Message / })
    .or(chat.getByRole('combobox', { name: /^Message / }))
  const addButton = chat.getByRole('button', { name: 'Add to message' })

  // Opening + menu shows all 4 items with none pre-highlighted until hovered or arrow-navigated.
  await addButton.click()
  const menu = chat.getByRole('menu', { name: 'Add to message' })
  await expect(menu.getByRole('menuitem', { name: 'Attach files…' })).toBeVisible()
  await expect(menu.getByRole('menuitem', { name: 'Attach folder…' })).toBeVisible()
  await expect(menu.getByRole('menuitem', { name: /Commands/ })).toBeVisible()
  await expect(menu.getByRole('menuitem', { name: /Mention attachment/ })).toBeVisible()
  await expect(menu.locator('[role="menuitem"].bg-selected')).toHaveCount(0)
  // Expanding from the collapsed floating box must leave the entire menu unclipped in view.
  const menuFit = await menu.evaluate((el) => {
    const rect = el.getBoundingClientRect()
    return { top: rect.top, bottom: rect.bottom, viewportHeight: window.innerHeight }
  })
  expect(menuFit.top).toBeGreaterThanOrEqual(0)
  expect(menuFit.bottom).toBeLessThanOrEqual(menuFit.viewportHeight)

  // Mention attachment with nothing attached shows quiet hint, which hides as soon as typing continues.
  await menu.getByRole('menuitem', { name: /Mention attachment/ }).click()
  await expect(chat.getByText('Attach files or images to mention them')).toBeVisible()
  await box.pressSequentially('media')
  await expect(chat.getByText('Attach files or images to mention them')).toBeHidden()

  // Typing an email never triggers the @ mention menu.
  await box.fill('Contact user@example.com')
  await expect(chat.getByText('Attach files or images to mention them')).toBeHidden()
  await expect(chat.getByRole('listbox', { name: 'Attached items' })).toHaveCount(0)

  // Commands entry inserts `/` and opens the active agent's live command menu.
  await box.fill('')
  await addButton.click()
  await menu.getByRole('menuitem', { name: /Commands/ }).click()
  const commands = chat.getByRole('listbox', { name: 'Commands' })
  await expect(commands.getByRole('option', { name: /\/compact/ })).toBeVisible()
  await expect(commands.getByRole('option', { name: /\/review/ })).toBeVisible()
})

test('mixed image + PDF + audio attachments render in composer, re-mention via @, stay visible after send, and reach the agent', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  const { prompts } = await useStandIn(session)
  const { chat, fixture } = session
  const { userData } = fixture

  const box = chat
    .getByRole('textbox', { name: /^Message / })
    .or(chat.getByRole('combobox', { name: /^Message / }))

  const imgPath = join(fixture.base, 'ref.png')
  const pdfPath = join(fixture.base, 'spec.pdf')
  const wavPath = join(fixture.base, 'my voice note.wav')
  writeFileSync(imgPath, TINY_PNG)
  writeFileSync(pdfPath, '%PDF-1.4\n%spec\n')
  writeFileSync(wavPath, silentWav())

  // Unified file picker attaches PNG + PDF + WAV simultaneously; re-picking same PDF deduplicates.
  await chat.locator('input[type="file"]').setInputFiles([imgPath, pdfPath, wavPath])
  await chat.locator('input[type="file"]').setInputFiles([pdfPath])

  const composerBox = chat.locator('[data-popover-anchor]')
  await expect(
    composerBox
      .getByRole('list', { name: 'Attached images' })
      .getByRole('img', { name: 'ref.png' }),
  ).toBeVisible()
  const composerFiles = composerBox.getByRole('list', { name: 'Attached files and folders' })
  await expect(composerFiles.getByText('spec.pdf')).toHaveCount(1)
  await expect(composerFiles.getByRole('button', { name: 'Play my voice note.wav' })).toBeVisible()
  await expect(box.locator('[data-piece="image"]')).toHaveCount(1)
  await expect(box.locator('[data-piece="path"]')).toHaveCount(2)

  // Deleting inline pieces keeps all attachments in the top strip; @ lists images, PDFs, and audio.
  await box.click()
  await box.press('ControlOrMeta+a')
  await box.press('Backspace')
  await expect(box.locator('[data-piece]')).toHaveCount(0)

  await box.pressSequentially('Compare @')
  const mentions = chat.getByRole('listbox', { name: 'Attached items' })
  await expect(mentions.getByRole('option', { name: /spec\.pdf/ })).toBeVisible()
  await expect(mentions.getByRole('option', { name: /my voice note\.wav/ })).toBeVisible()
  await expect(mentions.getByRole('option', { name: /ref\.png/ })).toBeVisible()
  await mentions.getByRole('option', { name: /spec\.pdf/ }).click()

  await box.pressSequentially('with @ref')
  await mentions.getByRole('option', { name: /ref\.png/ }).click()

  // Send with spec.pdf + ref.png mentioned inline and my voice note.wav kept unreferenced in strip.
  await box.press('Enter')
  const { turn } = await session.waitForTurn(0)
  expect(turn.status).toBe('done')

  // Sent bubble shows inline chips (no raw paths), AND above the bubble all 3 stay visible & audio stays playable!
  const bubble = chat.locator(`[data-user-message="${turn.id}"]`)
  await expect(bubble.locator('[data-file-ref="1"]')).toHaveText('spec.pdf')
  await expect(bubble.locator('[data-file-ref="1"]')).toHaveAttribute('title', pdfPath)
  await expect(bubble.locator('[data-image-ref="1"]')).toHaveText('ref.png')
  await expect(bubble).not.toContainText(fixture.base)

  const transcript = chat.locator('[data-chat-panel]')
  await expect(
    transcript.getByRole('list', { name: 'Attached images' }).getByRole('img', { name: 'ref.png' }),
  ).toBeVisible()
  const sentFiles = transcript.getByRole('list', { name: 'Attached files and folders' })
  await expect(sentFiles.getByText('spec.pdf')).toBeVisible()
  await expect(sentFiles.getByRole('button', { name: 'Play my voice note.wav' })).toBeVisible()

  // Stand-in agent received the image block, inline expanded spec.pdf path, and quoted trailing wav path.
  const sentBlocks = prompts()[0] ?? []
  const promptText = sentBlocks
    .filter((block) => block.type === 'text')
    .map((block) => block.text ?? '')
    .join('\n')
  expect(promptText).toContain(`Compare ${pdfPath} with [Image 1]`)
  expect(promptText).toContain(`"${wavPath}"`)
  expect(sentBlocks.some((block) => block.type === 'image')).toBe(true)

  // Chat history persists turn.files cleanly on disk.
  const turns = await waitFor(() => {
    const loaded = savedHistory(userData)
    return loaded?.[0]?.status === 'done' ? loaded : null
  }, 'saved history')
  expect(turns[0]?.files?.map((file) => file.name)).toEqual(['spec.pdf', 'my voice note.wav'])
})

test('wordless send with image + file + audio sends all attachments and shows them above the bubble', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  const { prompts } = await useStandIn(session)
  const { chat, fixture } = session

  const box = chat
    .getByRole('textbox', { name: /^Message / })
    .or(chat.getByRole('combobox', { name: /^Message / }))

  const imgPath = join(fixture.base, 'shot.png')
  const pdfPath = join(fixture.base, 'brief.pdf')
  const wavPath = join(fixture.base, 'clip.wav')
  writeFileSync(imgPath, TINY_PNG)
  writeFileSync(pdfPath, '%PDF-1.4\n%brief\n')
  writeFileSync(wavPath, silentWav())

  // Attach all three and send without typing a single word.
  await chat.locator('input[type="file"]').setInputFiles([imgPath, pdfPath, wavPath])
  await expect(box.locator('[data-piece]')).toHaveCount(3)
  await box.press('Enter')

  const { turn } = await session.waitForTurn(0)
  expect(turn.status).toBe('done')

  const bubble = chat.locator(`[data-user-message="${turn.id}"]`)
  await expect(bubble).toHaveText('Use the attached image and files as a reference.')

  await expect(chat.getByRole('img', { name: 'shot.png' })).toBeVisible()
  await expect(
    chat.getByRole('list', { name: 'Attached files and folders' }).getByText('brief.pdf'),
  ).toBeVisible()
  await expect(chat.getByRole('button', { name: 'Play clip.wav' })).toBeVisible()

  // Agent received the image AND both local file paths.
  const sentBlocks = prompts()[0] ?? []
  const text = sentBlocks
    .filter((block) => block.type === 'text')
    .map((block) => block.text ?? '')
    .join('\n')
  expect(text).toContain(pdfPath)
  expect(text).toContain(wavPath)
  expect(sentBlocks.some((block) => block.type === 'image')).toBe(true)
})

test('drag overlay highlights composer while dimming transcript, remove clears inline chip, and only one audio plays at once', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  const { chat, fixture } = session

  const box = chat
    .getByRole('textbox', { name: /^Message / })
    .or(chat.getByRole('combobox', { name: /^Message / }))

  // Dragging over the chat panel dims the transcript and shows Drop files to attach inside the composer.
  const transfer = await chat.evaluateHandle(() => {
    const dt = new DataTransfer()
    dt.items.add(new File(['hello'], 'doc.txt', { type: 'text/plain' }))
    return dt
  })
  const header = chat.locator('[data-chat-panel] header').first()
  await header.dispatchEvent('dragover', { dataTransfer: transfer })
  await expect(
    chat.locator('[data-popover-anchor]').getByText('Drop files to attach'),
  ).toBeVisible()
  await expect(chat.locator('[data-chat-panel] .opacity-45')).toHaveCount(1)
  await header.dispatchEvent('dragleave', { dataTransfer: transfer })
  await expect(chat.locator('[data-popover-anchor]').getByText('Drop files to attach')).toHaveCount(
    0,
  )

  // Removing an attached file removes its inline piece while preserving surrounding typed text.
  const wav1 = join(fixture.base, 'first.wav')
  const wav2 = join(fixture.base, 'second.wav')
  const pdf = join(fixture.base, 'notes.pdf')
  writeFileSync(wav1, silentWav())
  writeFileSync(wav2, silentWav())
  writeFileSync(pdf, '%PDF-1.4\n')

  await box.fill('Check')
  await chat.locator('input[type="file"]').setInputFiles([pdf, wav1, wav2])
  await expect(box.locator('[data-piece="path"]')).toHaveCount(3)

  // Typing immediately after attaching while focused lands AFTER the pieces, never before/inside them.
  await box.pressSequentially('now')
  await expect(box).toHaveText(/^Check\s+notes\.pdf\s+first\.wav\s+second\.wav\s+now$/)

  await chat.getByRole('button', { name: 'Remove notes.pdf' }).click()
  await expect(box.locator('[data-piece="path"]')).toHaveCount(2)
  await expect(chat.getByText('notes.pdf')).toHaveCount(0)
  await expect(box).toContainText('Check')
  await expect(box).toContainText('now')

  // Playing the second audio pauses the first audio automatically.
  await chat.getByRole('button', { name: 'Play first.wav' }).click()
  await expect(chat.getByRole('button', { name: 'Pause first.wav' })).toBeVisible()
  await chat.getByRole('button', { name: 'Play second.wav' }).click()
  await expect(chat.getByRole('button', { name: 'Pause second.wav' })).toBeVisible()
  await expect(chat.getByRole('button', { name: 'Play first.wav' })).toBeVisible()
})
