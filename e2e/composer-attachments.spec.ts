import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { electronExecutable, sleep, waitFor } from './helpers/env'
import { type GuiSession, standInsFile } from './helpers/session'
import { expect, test } from './helpers/test'

// Any file or folder goes along with a message as a tag in its text: a link to its path, which
// the agent reads. A small ACP agent stands in for a real one and logs what it was sent.

/** Answers every prompt with a word and a change to follow up on, except one with HOLD in it, which waits for Stop. */
const AGENT_SCRIPT = String.raw`
const { appendFileSync } = require('node:fs')
const [log] = process.argv.slice(2)
const write = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
let held = null
let cwd = ''
const handle = ({ id, method, params }) => {
  if (method === 'session/cancel' && held !== null) {
    write({ id: held, result: { stopReason: 'cancelled' } })
    held = null
    return
  }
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
    cwd = params.cwd
    return write({ id, result: { sessionId: 'session-1' } })
  }
  if (method === 'session/prompt') {
    appendFileSync(log, JSON.stringify(params.prompt) + '\n')
    if (JSON.stringify(params.prompt).includes('HOLD')) {
      held = id
      return
    }
    appendFileSync(cwd + '/read.md', 'Read\n')
    const update = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Read them.' } }
    write({ method: 'session/update', params: { sessionId: params.sessionId, update } })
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

type Block = { type: string; text?: string }

/** Selects the stand-in agent, and returns the prompts it has received. */
async function useStandIn(session: GuiSession) {
  const { base } = session.fixture
  const log = join(base, 'prompts.ndjson')
  const script = join(base, 'attachments-agent.cjs')
  writeFileSync(script, AGENT_SCRIPT)
  const pi = {
    command: electronExecutable(),
    args: [script, log],
    env: { ELECTRON_RUN_AS_NODE: '1' },
  }
  writeFileSync(standInsFile(session.fixture), JSON.stringify({ pi }))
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
  const prompts = (): Block[][] =>
    existsSync(log)
      ? readFileSync(log, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : []
  return (index: number) => {
    const blocks = prompts()[index] ?? []
    return {
      text: blocks.flatMap((block) => block.text ?? []).join('\n'),
      images: blocks.filter((block) => block.type === 'image').length,
    }
  }
}

/** A 1x1 red PNG. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
  'base64',
)

const fileLink = (name: string, path: string) => `[@${name}](<${path}>)`

test('any file is a tag in the message, and its path reaches the agent', async ({ launch }) => {
  const session = await launch({ fixture: 'vite' })
  const prompt = await useStandIn(session)
  const { chat, fixture } = session
  const at = (name: string, content: string | Buffer) => {
    const path = join(fixture.base, name)
    writeFileSync(path, content)
    return path
  }
  const image = at('ref.png', PNG)
  const pdf = at('brand guidelines.pdf', '%PDF-1.4\n')
  const sound = at('voice note.wav', 'RIFF')
  const photo = at('photo.heic', 'not one Gui can read')

  const field = chat.getByRole('textbox', { name: /^Message / })
  const files = field.locator('[data-piece="file"]')
  const picker = chat.locator('input[type="file"]')
  await field.fill('Compare')
  await picker.setInputFiles([pdf, sound, image])
  await expect(files).toHaveText(['brand guidelines.pdf', 'voice note.wav'])
  await expect(files.first()).toHaveAttribute('title', pdf)
  // Only the image is above the text as well.
  const images = chat.getByRole('list', { name: 'Attached images' })
  await expect(images.getByRole('listitem')).toHaveCount(1)
  await expect(images.getByRole('img', { name: 'ref.png' })).toBeVisible()
  await expect(field.locator('[data-piece="image"]')).toHaveCount(1)

  // One it can't read goes in as a file; one that's there already stays the once.
  await picker.setInputFiles([photo, pdf])
  await expect(files).toHaveText(['brand guidelines.pdf', 'voice note.wav', 'photo.heic'])
  await expect(images.getByRole('listitem')).toHaveCount(1)

  // Its own step to undo.
  await sleep(700)
  await field.press('Backspace')
  await field.press('Backspace')
  await expect(files).toHaveText(['brand guidelines.pdf', 'voice note.wav'])
  await field.press('ControlOrMeta+z')
  await expect(files).toHaveText(['brand guidelines.pdf', 'voice note.wav', 'photo.heic'])

  // Cut and pasted, they move. Not through the system's clipboard, which is the user's.
  await field.press('ControlOrMeta+a')
  await field.evaluate((el) => {
    const clipboardData = new DataTransfer()
    const event = { clipboardData, bubbles: true, cancelable: true }
    el.dispatchEvent(new ClipboardEvent('cut', event))
    if (el.querySelector('[data-piece]')) throw new Error('Nothing was cut')
    el.dispatchEvent(new ClipboardEvent('paste', event))
  })
  await expect(files).toHaveText(['brand guidelines.pdf', 'voice note.wav', 'photo.heic'])

  await field.press('Enter')
  const { turn } = await session.waitForTurn(0)
  expect(turn.status).toBe('done')
  await expect(field).toHaveText('')
  const links = [
    fileLink('brand guidelines.pdf', pdf),
    fileLink('voice note.wav', sound),
    '[Image 1]',
    fileLink('photo.heic', photo),
  ].join(' ')
  expect(prompt(0).text).toContain(`Compare ${links}`)
  expect(prompt(0).images).toBe(1)
  const sent = chat.locator(`[data-user-message="${turn.id}"]`)
  await expect(sent).toHaveText('Compare brand guidelines.pdf voice note.wav ref.png photo.heic')
  await expect(sent.locator('[data-file-ref]').first()).toHaveAttribute('title', pdf)

  // Following up on it names the files to the user, and tells the agent where they are.
  await sent.hover()
  await chat.getByRole('button', { name: /^Follow up/ }).click()
  const about = 'Compare brand guidelines.pdf voice note.wav [Image 1] photo.heic'
  await expect(chat.getByTitle(about)).toHaveText(`Following up on ${about}`)
  // A message can be just a file.
  await picker.setInputFiles(sound)
  await field.press('Enter')
  const { turn: next } = await session.waitForTurn(1)
  expect(next.prompt).toBe(fileLink('voice note.wav', sound))
  expect(prompt(1).text).toContain(`> Compare ${links}`)
  await expect(chat.getByTitle(about)).toHaveText(`Following up on “${about}”`)
})

test('files and folders drop anywhere on the chat, up to ten, and wait in the queue', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await useStandIn(session)
  const { chat, fixture } = session
  const folder = join(fixture.base, 'brand [2026]')
  mkdirSync(folder)
  const notes = Array.from({ length: 10 }, (_, i) => join(fixture.base, `note ${i}.txt`))
  for (const path of notes) writeFileSync(path, 'x')

  await session.expandChat()
  const field = chat.getByRole('textbox', { name: /^Message / })
  const files = field.locator('[data-piece="file"]')
  const overlay = chat.getByText('Drop files to attach')
  const header = await chat.locator('[data-chat-panel] header').first().boundingBox()
  if (!header) throw new Error('No header to drop on')
  const cdp = await chat.context().newCDPSession(chat)
  const drag = (type: 'dragEnter' | 'dragOver' | 'drop', paths: string[], text?: string) =>
    cdp.send('Input.dispatchDragEvent', {
      type,
      x: header.x + header.width / 2,
      y: header.y + header.height / 2,
      data: {
        items: text ? [{ mimeType: 'text/plain', data: text }] : [],
        files: paths,
        dragOperationsMask: 1,
      },
    })
  // Words dragged over it aren't files.
  await drag('dragEnter', [], 'words')
  await drag('drop', [], 'words')
  await expect(overlay).toHaveCount(0)
  await expect(field).toHaveText('')
  // Let go as they come over it, with no move after: the Mac and Linux don't ask again.
  await drag('dragEnter', [folder, notes[0]])
  await expect(overlay).toBeVisible()
  await drag('drop', [folder, notes[0]])
  await expect(overlay).toHaveCount(0)
  await expect(files).toHaveText(['brand [2026]', 'note 0.txt'])
  await expect(files.first()).toHaveAttribute('title', `${folder}/`)

  await chat.locator('input[type="file"]').setInputFiles(notes)
  await expect(files).toHaveCount(10)
  await expect(chat.getByText('Up to 10 files or folders per message.')).toBeVisible()

  // While the agent works, a message with a file waits, and can be edited without losing it.
  await field.fill('HOLD')
  await field.press('Enter')
  await expect(chat.getByRole('button', { name: 'Stop' })).toBeVisible()
  await chat.locator('input[type="file"]').setInputFiles(notes[1])
  await field.press('Enter')
  const waiting = chat.locator('[data-queue-item]')
  await expect(waiting.getByTitle('note 1.txt', { exact: true })).toHaveText('note 1.txt')
  await waiting.hover()
  await waiting.getByRole('button', { name: 'Edit queued message: note 1.txt' }).click()
  await expect(waiting.getByRole('textbox')).toHaveValue('[@note 1.txt]')
  await waiting.getByRole('textbox').fill('Read [@note 1.txt]')
  await waiting.getByRole('button', { name: 'Save' }).click()
  await expect
    .poll(async () => (await session.chatSnapshot()).meta.queue.map((item) => item.prompt))
    .toEqual([`Read ${fileLink('note 1.txt', notes[1])}`])
})
