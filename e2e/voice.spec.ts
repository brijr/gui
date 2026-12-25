import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import { type AgentId, CUSTOM_AGENT_PREFIX, isRegion, type Picked } from '../src/shared/types'
import { electronExecutable, waitFor } from './helpers/env'
import type { GuiSession } from './helpers/session'
import { expect, test } from './helpers/test'

// Voice mode (main/voice.ts, pick/note-field.tsx): with it on, a click on the page opens the
// pick's comment field and the microphone; the words show in the field as they're heard, and a
// quiet spell sends them into the chat as said aloud. Return sends at once, a click in the
// field holds the words to fix, and Esc throws them away. Neither the microphone nor the
// speech model is touched: Chromium's fake capture plays a recorded tone where the microphone
// would be (GUI_E2E_VOICE_AUDIO), nothing plays aloud, and a stub that prints scripted words
// stands in for the transcriber (GUI_E2E_VOICE_HELPER). Both doors work only under the e2e
// tests.

const AGENT: AgentId = `${CUSTOM_AGENT_PREFIX}Voice`

/** A stand-in ACP agent that echoes the prompt's text. No login, no usage. */
const AGENT_SCRIPT = String.raw`
const write = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
const handle = ({ id, method, params }) => {
  if (method === undefined || id === undefined) return
  if (method === 'initialize')
    return write({ id, result: { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } }, authMethods: [] } })
  if (method === 'session/new') return write({ id, result: { sessionId: 'session-' + process.pid } })
  if (method === 'session/prompt') {
    const text = params.prompt.filter((block) => block.type === 'text').map((block) => block.text).join('\n')
    const content = { type: 'text', text }
    write({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content } } })
    const done = () => write({ id, result: { stopReason: 'end_turn' } })
    if (!text.includes('HOLD')) return done()
    const release = require('node:path').join(__dirname, 'release')
    const wait = setInterval(() => {
      if (!require('node:fs').existsSync(release)) return
      clearInterval(wait)
      done()
    }, 100)
    return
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

const SAID = 'Make this heading bigger and a little bolder.'

/**
 * The transcriber's stand-in. It writes the words it was told to expect beside itself, one
 * line a comment; then it's ready, and the words come as a speaker's would, then nothing more,
 * as if they'd gone quiet. Once Gui ends the audio it counts what it heard (bytes, not the
 * audio itself) beside itself, says the words again, settled, and exits 0.
 */
const STUB = `#!/bin/sh
here="$(dirname "$0")"
printf '%s\\n' "$*" >> "$here/args"
echo '{"ready":true}'
sleep 0.4
echo '{"text":"Make this","final":false}'
sleep 0.4
echo '{"text":"Make this heading bigger","final":false}'
sleep 0.4
echo '{"text":"${SAID}","final":true}'
bytes=$(wc -c | tr -d ' ')
echo "$bytes" > "$here/heard-bytes"
echo '{"text":"${SAID}","final":true}'
`

/** Three seconds of a quiet 220 Hz tone: 48 kHz mono 16-bit PCM, as Chromium's fake capture reads */
function toneWav(path: string) {
  const rate = 48_000
  const samples = rate * 3
  const out = Buffer.alloc(44 + samples * 2)
  out.write('RIFF', 0)
  out.writeUInt32LE(out.length - 8, 4)
  out.write('WAVE', 8)
  out.write('fmt ', 12)
  out.writeUInt32LE(16, 16)
  out.writeUInt16LE(1, 20)
  out.writeUInt16LE(1, 22)
  out.writeUInt32LE(rate, 24)
  out.writeUInt32LE(rate * 2, 28)
  out.writeUInt16LE(2, 32)
  out.writeUInt16LE(16, 34)
  out.write('data', 36)
  out.writeUInt32LE(samples * 2, 40)
  for (let index = 0; index < samples; index++)
    out.writeInt16LE(
      Math.round(Math.sin((2 * Math.PI * 220 * index) / rate) * 6000),
      44 + index * 2,
    )
  writeFileSync(path, out)
}

async function chooseStandIn(session: GuiSession) {
  const script = join(session.fixture.base, 'voice-agent.cjs')
  writeFileSync(script, AGENT_SCRIPT)
  const agents = {
    Voice: { command: electronExecutable(), args: [script], env: { ELECTRON_RUN_AS_NODE: '1' } },
  }
  writeFileSync(join(session.fixture.userData, 'agents.json'), JSON.stringify(agents))
  await session.chrome.evaluate(() => window.gui.checkAgents())
  const listed = async () => (await session.state()).agents.some((agent) => agent.id === AGENT)
  await waitFor(listed, 'the stand-in agent to be listed')
  await session.chrome.evaluate((id) => window.gui.setAgent(id), AGENT)
  const selected = async () => (await session.chatSnapshot()).meta.agentId === AGENT
  await waitFor(selected, 'the stand-in agent to be selected')
}

const selection = async (session: GuiSession) => (await session.chatSnapshot()).meta.selection
const turnCount = async (session: GuiSession) => (await session.chatSnapshot()).turns.length
const tagsOf = (picks: Picked[]) => picks.map((picked) => (isRegion(picked) ? 'area' : picked.tag))

type Turn = Awaited<ReturnType<GuiSession['waitForTurn']>>['turn']

/** What the stand-in answered: the prompt's text, as the agent got it. */
const echoOf = (turn: Turn) =>
  turn.items.flatMap((item) => (item.kind === 'text' ? [item.text] : [])).join('')

/** The line the agent gets right before words said aloud (prompt.ts `SPOKEN_LINE`) */
const SAID_ALOUD = /The user said this message aloud, so a word in it may be misheard\./

/** A pick's field on the page, the box its words show in, and what it says it's doing */
const fieldOf = (overlay: Page) => overlay.locator('[data-pick-note-popover]')
const inputOf = (overlay: Page) => overlay.locator('[data-pick-note-input]')
const voiceOf = (overlay: Page) => overlay.locator('[data-pick-voice]')

/** The stand-in transcriber's arguments, a line for each comment */
const argsOf = (doors: string) =>
  existsSync(join(doors, 'args'))
    ? readFileSync(join(doors, 'args'), 'utf8').trim().split('\n')
    : []

test('Voice mode: words said at the page go into the chat as said aloud; Return, a click in the field, and Esc', async ({
  launch,
}) => {
  const doors = mkdtempSync(join(tmpdir(), 'gui-voice-e2e-'))
  try {
    const stub = join(doors, 'gui-transcribe')
    writeFileSync(stub, STUB)
    chmodSync(stub, 0o755)
    const wav = join(doors, 'voice.wav')
    toneWav(wav)

    const session = await launch({
      fixture: 'vite',
      env: { GUI_E2E_VOICE_HELPER: stub, GUI_E2E_VOICE_AUDIO: wav },
    })
    await chooseStandIn(session)
    await session.waitForPreview()
    // A sign-in form, whose typed words and password must never reach the transcriber.
    const preview = await session.previewPage()
    await preview.evaluate(() => {
      const form = document.createElement('form')
      form.id = 'sign-in'
      form.style.padding = '24px'
      form.innerHTML =
        '<p>Sign in</p><label>Password <input type="password" value="hunter2"></label>' +
        '<textarea>Draft words</textarea><p hidden>Hidden words</p>'
      document.querySelector('main')?.append(form)
      const line = document.createElement('p')
      line.id = 'line'
      line.textContent = 'One more line'
      document.querySelector('main')?.append(line)
    })

    // The button beside Design mode turns Voice mode on, and Design mode with it.
    const button = session.chrome.getByRole('button', { name: 'Voice mode' })
    await expect(button).not.toHaveAttribute('aria-disabled', 'true')
    await button.click()
    await waitFor(async () => {
      const { preview } = await session.state()
      return preview.voice && preview.selecting
    }, 'Voice mode, and Design mode with it')
    await expect(button).toHaveAttribute('aria-pressed', 'true')
    const overlay = await session.pickPage()
    await overlay.getByRole('application', { name: 'Design mode' }).waitFor()

    // A click on the heading picks it, opens its field and the microphone: the words show in
    // the field as they're heard, beside the listening mark. The transcriber was told to expect
    // the heading's words.
    let index = await turnCount(session)
    const heading = await session.viewBox('h1')
    await session.overlayGesture({
      x: heading.x + heading.width / 2,
      y: heading.y + heading.height / 2,
    })
    await expect(fieldOf(overlay)).toHaveAttribute('data-pick-note-mode', 'comment')
    await expect(voiceOf(overlay)).toHaveAttribute('data-pick-voice', 'listening')
    await expect(inputOf(overlay)).toHaveValue(/Make this heading bigger/)
    await expect(inputOf(overlay)).toHaveAttribute('readonly', '')
    await expect(inputOf(overlay)).toBeFocused()
    await session.shot('voice-listening')
    expect(argsOf(doors)[0]).toContain('--listen --hint Gui Vite fixture')

    // Quiet for 2 s closes the microphone; the field says the words are going, and 1.5 s later
    // they go into the chat with the heading, the agent told they were said aloud.
    await expect(voiceOf(overlay)).toHaveAttribute('data-pick-voice', 'sending')
    let { turn, meta } = await session.waitForTurn(index, 30_000)
    expect(turn.status, turn.error ?? '').toBe('done')
    expect(turn.prompt).toBe(`[Selection 1] ${SAID}`)
    expect(tagsOf(turn.context)).toEqual(['h1'])
    expect(echoOf(turn)).toMatch(SAID_ALOUD)
    expect(meta.selection).toEqual([])
    await expect(fieldOf(overlay)).toHaveCount(0)
    const spoken = turn.id

    // The tone reached the transcriber, and the microphone closed with the comment.
    const heard = join(doors, 'heard-bytes')
    await waitFor(() => existsSync(heard), 'the stand-in transcriber to finish')
    expect(Number(readFileSync(heard, 'utf8').trim())).toBeGreaterThan(16_000)

    // On the form, the transcriber expects the words a person sees there, never a field's.
    // A click in the field holds the words heard so far: the microphone stops, and they're
    // the field's to fix. Return sends them, still as said aloud.
    index = await turnCount(session)
    const form = await session.viewBox('#sign-in')
    await session.overlayGesture({ x: form.x + 8, y: form.y + 8 })
    await expect(inputOf(overlay)).toHaveValue(/Make this/)
    const formArgs = argsOf(doors)[1] ?? ''
    expect(formArgs).toContain('--hint Sign in')
    expect(formArgs).toContain('--hint Password')
    expect(formArgs).not.toContain('hunter2')
    expect(formArgs).not.toContain('Draft words')
    expect(formArgs).not.toContain('Hidden words')
    await inputOf(overlay).click()
    await expect(voiceOf(overlay)).toHaveCount(0)
    await expect(inputOf(overlay)).not.toHaveAttribute('readonly', '')
    const held = await inputOf(overlay).inputValue()
    await inputOf(overlay).press('End')
    await inputOf(overlay).pressSequentially(' please')
    await inputOf(overlay).press('Enter')
    ;({ turn, meta } = await session.waitForTurn(index, 30_000))
    expect(turn.prompt).toBe(`[Selection 1] ${held} please`)
    expect(tagsOf(turn.context)).toEqual(['form'])
    expect(echoOf(turn)).toMatch(SAID_ALOUD)

    // Esc throws the words away and closes the field; the pick stays, and nothing goes.
    index = await turnCount(session)
    const line = await session.viewBox('#line')
    await session.overlayGesture({ x: line.x + 4, y: line.y + line.height / 2 })
    await expect(inputOf(overlay)).toHaveValue(/Make this/)
    await inputOf(overlay).press('Escape')
    await expect(fieldOf(overlay)).toHaveCount(0)
    expect(tagsOf(await selection(session))).toEqual(['p'])
    expect(await turnCount(session)).toBe(index)
    expect((await session.state()).preview.voice).toBe(true)

    // Esc again, with nothing being said, ends Voice mode, and Design mode with it.
    await overlay.keyboard.press('Escape')
    await waitFor(async () => {
      const { preview } = await session.state()
      return !preview.voice && !preview.selecting
    }, 'Voice mode to end')
    await expect(button).toHaveAttribute('aria-pressed', 'false')

    // In the chat, the comment said at the heading reads as a message with its pick.
    await session.chat.evaluate(() => window.gui.expandChat())
    const said = session.chat.locator(`[data-user-message="${spoken}"]`)
    await expect(said.locator('[data-pick-ref]')).toHaveText(['1Heading'])
    await said.scrollIntoViewIfNeeded()
    await session.shot('voice-in-chat')
  } finally {
    rmSync(doors, { recursive: true, force: true })
  }
})

test('Voice mode: typing directly while listening stops the mic to fix heard words without clicking first', async ({
  launch,
}) => {
  const doors = mkdtempSync(join(tmpdir(), 'gui-voice-fix-e2e-'))
  try {
    const stub = join(doors, 'gui-transcribe')
    writeFileSync(stub, STUB)
    chmodSync(stub, 0o755)
    const wav = join(doors, 'voice.wav')
    toneWav(wav)

    const session = await launch({
      fixture: 'vite',
      env: { GUI_E2E_VOICE_HELPER: stub, GUI_E2E_VOICE_AUDIO: wav },
    })
    await chooseStandIn(session)
    await session.waitForPreview()

    await session.chrome.getByRole('button', { name: 'Voice mode' }).click()
    await waitFor(async () => (await session.state()).preview.voice, 'Voice mode on')
    const overlay = await session.pickPage()

    const index = await turnCount(session)
    const buttonBox = await session.viewBox('button.counter')
    await session.overlayGesture({
      x: buttonBox.x + buttonBox.width / 2,
      y: buttonBox.y + buttonBox.height / 2,
    })
    await expect(inputOf(overlay)).toHaveValue(/Make this/)
    await expect(voiceOf(overlay)).toHaveAttribute('data-pick-voice', 'listening')
    const beforeFix = await inputOf(overlay).inputValue()
    await inputOf(overlay).press('Backspace')
    await expect(voiceOf(overlay)).toHaveCount(0)
    await expect(inputOf(overlay)).not.toHaveAttribute('readonly', '')
    await inputOf(overlay).pressSequentially('! now')
    const fixed = await inputOf(overlay).inputValue()
    expect(fixed).toBe(`${beforeFix.slice(0, -1)}! now`)
    await inputOf(overlay).press('Enter')
    const { turn } = await session.waitForTurn(index, 30_000)
    expect(turn.prompt).toBe(`[Selection 1] ${fixed}`)
    expect(tagsOf(turn.context)).toEqual(['button'])
    expect(echoOf(turn)).toMatch(SAID_ALOUD)
  } finally {
    rmSync(doors, { recursive: true, force: true })
  }
})

/** Quiet transcriber stub: signals ready and waits on stdin, never emitting words. */
const QUIET_STUB = `#!/bin/sh
echo '{"ready":true}'
cat >/dev/null
`

test('Voice mode: typing from scratch stops the mic and sends (or queues) without touching the chat draft', async ({
  launch,
}) => {
  const doors = mkdtempSync(join(tmpdir(), 'gui-voice-type-e2e-'))
  try {
    const stub = join(doors, 'gui-transcribe')
    writeFileSync(stub, QUIET_STUB)
    chmodSync(stub, 0o755)
    const wav = join(doors, 'voice.wav')
    toneWav(wav)

    const session = await launch({
      fixture: 'vite',
      env: { GUI_E2E_VOICE_HELPER: stub, GUI_E2E_VOICE_AUDIO: wav },
    })
    await chooseStandIn(session)
    await session.waitForPreview()

    await session.chat.locator('[data-composer]').fill('Later: the footer')
    const button = session.chrome.getByRole('button', { name: 'Voice mode' })
    await button.click()
    await waitFor(async () => (await session.state()).preview.voice, 'Voice mode on')
    const overlay = await session.pickPage()

    // Click button and immediately type while nothing has been heard: mic stops, words send as
    // typed (not marked said aloud), and HOLD keeps the turn running so the next comment queues.
    const counter = await session.viewBox('button.counter')
    await session.overlayGesture({
      x: counter.x + counter.width / 2,
      y: counter.y + counter.height / 2,
    })
    await expect(voiceOf(overlay)).toHaveAttribute('data-pick-voice', 'listening')
    const heldIndex = await turnCount(session)
    await inputOf(overlay).pressSequentially('HOLD this one')
    await expect(voiceOf(overlay)).toHaveCount(0)
    await expect(inputOf(overlay)).toHaveValue('HOLD this one')
    await inputOf(overlay).press('Enter')
    await waitFor(
      async () => (await session.chatSnapshot()).turns[heldIndex]?.status === 'running',
      'held turn running',
    )

    // While the agent works, typing in Voice mode queues the next comment with its pick.
    const heading = await session.viewBox('h1')
    await session.overlayGesture({
      x: heading.x + heading.width / 2,
      y: heading.y + heading.height / 2,
    })
    await expect(voiceOf(overlay)).toHaveAttribute('data-pick-voice', 'listening')
    await inputOf(overlay).pressSequentially('and this one')
    await inputOf(overlay).press('Enter')
    await waitFor(
      async () => (await session.chatSnapshot()).meta.queue.length === 1,
      'Voice mode comment queued',
    )
    const [queued] = (await session.chatSnapshot()).meta.queue
    expect(queued?.prompt).toBe('[Selection 1] and this one')
    expect(tagsOf(queued?.context ?? [])).toEqual(['h1'])

    writeFileSync(join(session.fixture.base, 'release'), 'go')
    const first = await session.waitForTurn(heldIndex, 30_000)
    expect(echoOf(first.turn)).not.toMatch(SAID_ALOUD)
    const second = await session.waitForTurn(heldIndex + 1, 30_000)
    expect(second.turn.prompt).toBe('[Selection 1] and this one')
    expect(echoOf(second.turn)).not.toMatch(SAID_ALOUD)

    // Existing chat draft survived untouched.
    await session.chrome.evaluate(() => window.gui.stopSelecting())
    await waitFor(async () => !(await session.state()).preview.selecting, 'Design mode off')
    const draft = await session.chat
      .locator('[data-composer]')
      .evaluate((box) => (box.textContent ?? '').replace(/\s+/g, ' ').trim())
    expect(draft).toBe('Later: the footer')
  } finally {
    rmSync(doors, { recursive: true, force: true })
  }
})
