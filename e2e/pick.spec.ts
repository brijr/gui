import { copyFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type AgentId, CUSTOM_AGENT_PREFIX, isRegion, type Picked } from '../src/shared/types'
import { electronExecutable, sleep, waitFor } from './helpers/env'
import type { GuiSession } from './helpers/session'
import { expect, test } from './helpers/test'

// Picking happens in Gui's overlay over the preview (main/picker.ts): a click picks an element,
// a drag an area, each after what's picked, and picking goes on; the wheel scrolls the page
// underneath. Each pick is a numbered marker in the message box (store.ts `syncPicks`).

const AGENT: AgentId = `${CUSTOM_AGENT_PREFIX}Picks`

/**
 * A stand-in ACP agent that echoes the prompt's text and counts its images. No login, no usage.
 * A prompt with HOLD runs until `release(session)`.
 */
const AGENT_SCRIPT = String.raw`
const write = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
const handle = ({ id, method, params }) => {
  if (method === undefined || id === undefined) return
  if (method === 'initialize') {
    const agentCapabilities = { promptCapabilities: { image: true } }
    return write({ id, result: { protocolVersion: 1, agentCapabilities, authMethods: [] } })
  }
  if (method === 'session/new') return write({ id, result: { sessionId: 'session-' + process.pid } })
  if (method === 'session/prompt') {
    const text = params.prompt.filter((block) => block.type === 'text').map((block) => block.text).join('\n')
    const images = params.prompt.filter((block) => block.type === 'image').length
    const content = { type: 'text', text: 'IMAGES ' + images + '\n' + text }
    write({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content } } })
    const done = () => write({ id, result: { stopReason: 'end_turn' } })
    if (!text.includes('HOLD')) return done()
    // A held turn goes on until the test writes the release file beside this script.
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

async function useStandIn(session: GuiSession) {
  const script = join(session.fixture.base, 'picks-agent.cjs')
  writeFileSync(script, AGENT_SCRIPT)
  const agents = {
    Picks: { command: electronExecutable(), args: [script], env: { ELECTRON_RUN_AS_NODE: '1' } },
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
const selecting = async (session: GuiSession) => (await session.state()).preview.selecting

const centerOf = (box: { x: number; y: number; width: number; height: number }) => ({
  x: box.x + box.width / 2,
  y: box.y + box.height / 2,
})

/** The message box's markers, in the order the text has them. */
const markers = (session: GuiSession) => session.chat.locator('[data-composer] [data-piece="pick"]')

/** What the message box reads, each marker as its number and name. */
const written = (session: GuiSession) =>
  session.chat
    .locator('[data-composer]')
    .evaluate((box) => (box.textContent ?? '').replace(/\s+/g, ' ').trim())

/** The webContents with the keyboard, by what it shows: chat, pick, preview, or null. */
const keyboardAt = (session: GuiSession) =>
  session.app.evaluate(({ webContents }) => {
    const url = webContents.getFocusedWebContents()?.getURL() ?? null
    if (!url) return null
    if (url.endsWith('/chat.html')) return 'chat'
    if (url.endsWith('/pick.html')) return 'pick'
    return /^https?:/.test(url) ? 'preview' : url
  })

/**
 * Types `text` as keys to whatever has the keyboard, as the user's typing would go. A hidden
 * window never has the system's keyboard (nothing is focused then): the keys go to the chat
 * page, whose message box must have the page's focus.
 */
async function typeToFocused(session: GuiSession, text: string) {
  const sent = await session.app.evaluate(({ webContents }, keys) => {
    const focused = webContents.getFocusedWebContents()
    if (!focused) return false
    for (const key of keys) focused.sendInputEvent({ type: 'char', keyCode: key })
    return true
  }, text)
  if (!sent) await session.chat.keyboard.type(text)
}

/** The keyboard went to the chat: the system's, when the window has it, and the page's. */
async function keyboardInChat(session: GuiSession) {
  await expect(session.chat.locator('[data-composer]')).toBeFocused()
  const at = await keyboardAt(session)
  if (at !== null) expect(at).toBe('chat')
}

/**
 * Puts the message box's caret right after its `index`th marker, or selects that marker
 * ('over'), as a pointer would; then waits for the editor to read it.
 */
const selectAround = (session: GuiSession, index: number, how: 'after' | 'over') =>
  session.chat.locator('[data-composer]').evaluate(
    async (box, { index, how }) => {
      const marker = box.querySelectorAll('[data-piece="pick"]')[index]
      const paragraph = marker?.parentNode
      if (!marker || !paragraph) throw new Error('No such marker')
      const at = [...paragraph.childNodes].indexOf(marker as ChildNode)
      ;(box as HTMLElement).focus()
      const selection = getSelection()
      selection?.setBaseAndExtent(paragraph, how === 'over' ? at : at + 1, paragraph, at + 1)
      await new Promise((settled) => requestAnimationFrame(() => setTimeout(settled, 50)))
    },
    { index, how },
  )

/**
 * A paste of `text` in the message box, through the event a real one fires (a hidden window's
 * page can't read the system clipboard).
 */
const paste = (session: GuiSession, text: string) =>
  session.chat.locator('[data-composer]').evaluate(async (box, text) => {
    // The editor reads the caret the keys moved first.
    await new Promise((settled) => requestAnimationFrame(() => setTimeout(settled, 50)))
    const data = new DataTransfer()
    data.setData('text/plain', text)
    box.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
    )
  }, text)

test('each click picks and picking goes on; a picked element clicked again drops out', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  const overlay = await session.pickPage()

  // Click after click: each joins the selection, numbered in the overlay, still picking.
  // A card's stretched link covers it with a ::before: what's picked is still the element.
  await (await session.previewPage()).addStyleTag({
    content: "h1 { position: relative } h1::before { content: ''; position: absolute; inset: 0 }",
  })
  const heading = await session.pickElement('h1')
  expect(heading.tag).toBe('h1')
  expect(await selecting(session)).toBe(true)
  await expect(overlay.locator('[data-pick-badge]')).toHaveText(['1'])
  const button = await session.pickElement('button.counter')
  expect(button.tag).toBe('button')
  expect(await selecting(session)).toBe(true)
  expect((await selection(session)).map((picked) => picked.id)).toEqual([heading.id, button.id])
  await expect(overlay.locator('[data-outline="picked"]')).toHaveCount(2)
  await expect(overlay.locator('[data-outline="picked"]').nth(1)).toHaveText('2')
  await expect(markers(session)).toHaveText(['1Heading', '2Button'])
  await session.shot('picked-two')

  // A click on a picked element takes it back out, and its marker with it; the button is 1.
  await session.overlayGesture(centerOf(await session.viewBox('h1')))
  await waitFor(async () => (await selection(session)).length === 1, 'the heading taken out')
  expect((await selection(session))[0]?.id).toBe(button.id)
  await expect(overlay.locator('[data-outline="picked"]')).toHaveCount(1)
  await expect(markers(session)).toHaveText(['1Button'])
  await expect(overlay.locator('[data-pick-badge]')).toHaveText(['1'])

  // The rows that listed picks above the message box are gone: the markers stand for them.
  await expect(session.chat.getByRole('list', { name: 'Selected' })).toHaveCount(0)

  // Esc over the page ends picking and keeps what's picked, marker and all.
  await overlay.keyboard.press('Escape')
  await waitFor(async () => !(await selecting(session)), 'picking to end')
  expect((await selection(session)).map((picked) => picked.id)).toEqual([button.id])
  await expect(markers(session)).toHaveCount(1)

  // Esc in the message box then clears the picks, and their markers with them.
  await session.chat.locator('[data-composer]').focus()
  await session.chat.keyboard.press('Escape')
  await waitFor(async () => (await selection(session)).length === 0, 'an empty selection')
  await expect(markers(session)).toHaveCount(0)
})

test('picks are markers in the message box: typing goes there, and the agent gets them in order', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await useStandIn(session)
  await session.waitForPreview()
  const overlay = await session.pickPage()
  const shots = process.env.GUI_E2E_PICK_SHOTS

  // Picking with nothing picked, the floating chat is its bubble. A click picks the heading;
  // the keyboard goes to the message box, the caret after its marker, and picking goes on.
  // Typed keys go to whatever has the keyboard, as a hand's do.
  await session.startPicking()
  await expect(session.chat.getByRole('button', { name: 'Show chat' })).toBeVisible()
  await session.overlayGesture(centerOf(await session.viewBox('h1')))
  await expect(markers(session)).toHaveText(['1Heading'])
  await keyboardInChat(session)
  await typeToFocused(session, 'make this shorter ')
  expect(await written(session)).toBe('1Heading make this shorter')
  expect(await selecting(session)).toBe(true)

  // A second click, on the button, soon after: a pick too, not a double-click.
  await session.overlayGesture(centerOf(await session.viewBox('button.counter')))
  await expect(markers(session)).toHaveText(['1Heading', '2Button'])
  await keyboardInChat(session)
  await typeToFocused(session, 'make it blue')
  expect(await written(session)).toBe('1Heading make this shorter 2Button make it blue')
  await expect(overlay.locator('[data-pick-badge]')).toHaveText(['1', '2'])
  if (shots) {
    await session.chat.locator('form').screenshot({ path: join(shots, 'message-box.png') })
    await session.shot('page-badges', true)
    copyFileSync(test.info().outputPath('page-badges.png'), join(shots, 'page-badges.png'))
  }

  // Pointing at a marker shows its element in the page, as its row did.
  await markers(session).first().hover()
  await expect(markers(session).first()).toHaveAttribute('title', /^h1/)

  // Enter sends: the message with each marker as its label, the picks under the same labels,
  // in the same order.
  const index = (await session.chatSnapshot()).turns.length
  await session.chat.locator('[data-composer]').press('Enter')
  const { turn, meta } = await session.waitForTurn(index)
  expect(turn.status, turn.error ?? '').toBe('done')
  expect(turn.prompt).toBe('[Selection 1] make this shorter [Selection 2] make it blue')
  expect(turn.context.map((picked) => (isRegion(picked) ? 'area' : picked.tag))).toEqual([
    'h1',
    'button',
  ])
  const answer = turn.items.flatMap((item) => (item.kind === 'text' ? [item.text] : [])).join('')
  const message = answer.indexOf('[Selection 1] make this shorter [Selection 2] make it blue')
  const header = answer.indexOf(
    'The user selected 2 things in the preview. The message calls them [Selection 1] to [Selection 2], in this order:',
  )
  const first = answer.search(
    /<selected_element_[0-9a-f]+>\n\[Selection 1\]\nPage: [^\n]*\nElement: <h1>/,
  )
  const second = answer.search(
    /<selected_element_[0-9a-f]+>\n\[Selection 2\]\nPage: [^\n]*\nElement: <button>/,
  )
  expect(message).toBeGreaterThan(-1)
  expect(header).toBeGreaterThan(message)
  expect(first).toBeGreaterThan(header)
  expect(second).toBeGreaterThan(first)
  expect(meta.selection).toEqual([])

  // Picking goes on, so the floating chat is its button again, and has the keyboard. What's typed
  // there is the next message: the chat opens for it, with every letter. A shortcut is none, and
  // picking still goes on: sent, the page is clear again.
  const { chat } = session
  await expect(chat.getByRole('button', { name: 'Show chat' })).toBeFocused()
  await chat.keyboard.press('Control+k')
  await expect(chat.getByRole('button', { name: 'Show chat' })).toBeFocused()
  await chat.keyboard.type('and a bit larger')
  await expect(chat.locator('[data-composer]')).toHaveText('and a bit larger')
  await keyboardInChat(session)
  await chat.keyboard.type(', too')
  await expect(chat.locator('[data-composer]')).toHaveText('and a bit larger, too')
  expect(await selecting(session)).toBe(true)
  await chat.keyboard.press('Enter')
  await session.waitForTurn(index + 1)
  await expect(chat.getByRole('button', { name: 'Show chat' })).toBeFocused()

  // On a slow computer the button still has the keyboard for the words after that. A space there is
  // one more letter: it doesn't press the button, which would end picking.
  await session.app.evaluate(({ ipcMain }) => {
    const [open] = ipcMain.listeners('chat:expand')
    ipcMain.removeAllListeners('chat:expand')
    const asked: unknown[][] = []
    ipcMain.on('chat:expand', (...args) => asked.push(args))
    ipcMain.once('test:open-chat', () => {
      ipcMain.removeAllListeners('chat:expand')
      ipcMain.on('chat:expand', open as () => void)
      for (const args of asked) open?.(...args)
    })
  })

  // An accent's own key first (´, then e), as Linux sends them: only the character has it.
  const keys = await chat.context().newCDPSession(chat)
  await keys.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Dead', code: 'Quote' })
  await keys.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'e', code: 'KeyE' })
  await keys.send('Input.dispatchKeyEvent', { type: 'char', key: 'é', text: 'é' })
  await chat.keyboard.type(' a b')
  await expect(chat.getByRole('button', { name: 'Show chat' })).toBeFocused()
  await session.app.evaluate(({ ipcMain }) => ipcMain.emit('test:open-chat'))
  await expect(chat.locator('[data-composer]')).toHaveText('é a b')
  expect(await selecting(session)).toBe(true)

  // The markers went with the message, which shows each as a chip.
  await expect(markers(session)).toHaveCount(0)
  // Floating, the panel may be its message box alone: the conversation shows when it grows.
  await session.chat.evaluate(() => window.gui.expandChat())
  const sent = session.chat.locator(`[data-user-message="${turn.id}"]`)
  await expect(sent.locator('[data-pick-ref]')).toHaveText(['1Heading', '2Button'])
  if (shots) {
    await session.shot('sent-message', true)
    copyFileSync(test.info().outputPath('sent-message.png'), join(shots, 'sent-message.png'))
  }
})

test('deleting a marker drops its pick and the rest renumber, on the page too', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  const overlay = await session.pickPage()
  const heading = await session.pickElement('h1')
  const button = await session.pickElement('button.counter')
  await expect(markers(session)).toHaveText(['1Heading', '2Button'])

  // Backspace after the first marker deletes it as one piece: the heading's pick and badge go,
  // and the button is 1, in the message box and on the page.
  const box = session.chat.locator('[data-composer]')
  await box.focus()
  await selectAround(session, 0, 'after')
  await box.press('Backspace')
  await waitFor(async () => (await selection(session)).length === 1, 'the heading dropped')
  expect((await selection(session))[0]?.id).toBe(button.id)
  await expect(markers(session)).toHaveText(['1Button'])
  await expect(overlay.locator('[data-pick-badge]')).toHaveText(['1'])

  // ⌘Z brings the marker back, and its pick and badge with it, in its place: 1 again.
  await box.press('ControlOrMeta+z')
  await expect(markers(session)).toHaveText(['1Heading', '2Button'])
  await waitFor(
    async () =>
      (await selection(session)).map((picked) => picked.id).join() === `${heading.id},${button.id}`,
    'the heading back',
  )
  await expect(overlay.locator('[data-pick-badge]')).toHaveText(['1', '2'])

  // Cut and pasted after the button, the heading's marker moves, and the numbers follow it.
  await selectAround(session, 0, 'over')
  await box.press('ControlOrMeta+x')
  await waitFor(async () => (await selection(session)).length === 1, 'the cut marker’s pick out')
  await selectAround(session, 0, 'after')
  // What the cut put on the clipboard: the marker as its name.
  await paste(session, 'Heading')
  await expect(markers(session)).toHaveText(['1Button', '2Heading'])
  await waitFor(
    async () =>
      (await selection(session)).map((picked) => picked.id).join() === `${button.id},${heading.id}`,
    'the picks in the markers’ order',
  )
  await expect(overlay.locator('[data-pick-badge]')).toHaveCount(2)

  // A program that corrects writing copies all of the message and pastes it back, corrected:
  // the markers go on where their names stand. Pasted back as it was, too.
  const copyAll = () =>
    box.evaluate(async (el) => {
      getSelection()?.selectAllChildren(el)
      await new Promise((settled) => requestAnimationFrame(() => setTimeout(settled, 50)))
      const clipboardData = new DataTransfer()
      el.dispatchEvent(
        new ClipboardEvent('copy', { clipboardData, bubbles: true, cancelable: true }),
      )
      return clipboardData.getData('text/plain')
    })
  const both = `${button.id},${heading.id}`
  const picked = async () => (await selection(session)).map((pick) => pick.id).join()
  await paste(session, await copyAll())
  await expect(markers(session)).toHaveText(['1Button', '2Heading'])
  await copyAll()
  await paste(session, 'Make the Button like the Heading')
  await expect.poll(() => written(session)).toBe('Make the 1Button like the 2Heading')
  await sleep(300)
  expect(await picked()).toBe(both)
  // What's typed next goes after the last one.
  await box.pressSequentially(', please')
  await expect.poll(() => written(session)).toBe('Make the 1Button like the 2Heading, please')

  // Pasted over a message nobody copied, a name is only a word.
  await box.press('ControlOrMeta+a')
  await paste(session, 'Button and Heading')
  await expect.poll(() => written(session)).toBe('Button and Heading')
  await waitFor(async () => (await selection(session)).length === 0, 'the picks dropped')
})

test('dragging picks an area as a screenshot, and the agent gets every pick', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await useStandIn(session)
  await session.waitForPreview()

  // From just inside the heading's corner to just inside the button's: an area within <main>.
  const heading = await session.viewBox('h1')
  const button = await session.viewBox('button.counter')
  const from = { x: heading.x + 2, y: heading.y + 2 }
  const to = { x: button.x + button.width - 2, y: button.y + button.height - 2 }
  const area = await session.pickArea(from, to)
  expect(await selecting(session)).toBe(true)
  expect(area.screenshot).toMatch(/^data:image\/png;base64,/)
  // The gesture lands on whole pixels, so the area is within a pixel of the drag.
  expect(Math.abs(area.rect.width - (to.x - from.x))).toBeLessThanOrEqual(1)
  expect(Math.abs(area.rect.height - (to.y - from.y))).toBeLessThanOrEqual(1)
  expect(area.container?.tag).toBe('main')
  expect(area.container?.componentStack).toEqual(['App'])
  expect(area.container?.source?.file).toBe('src/App.tsx')
  await expect(session.chat.getByText('Area', { exact: true })).toBeVisible()
  await session.shot('picked-area')

  // A drag too small for an area is a click: it picks the element.
  const inButton = { x: button.x + button.width / 2, y: button.y + button.height / 2 }
  const clicked = await session.pickAt(inButton, { to: { x: inButton.x + 3, y: inButton.y + 2 } })
  expect(isRegion(clicked)).toBe(false)
  expect(await selection(session)).toHaveLength(2)
  await (await session.pickPage()).keyboard.press('Escape')
  await waitFor(async () => !(await selecting(session)), 'picking to end')

  // Both go to the agent, in order, each with its image; the turn keeps both.
  const index = (await session.chatSnapshot()).turns.length
  expect(await session.chat.evaluate(() => window.gui.send('Make these match'))).toBe(true)
  const { turn, meta } = await session.waitForTurn(index)
  expect(turn.status, turn.error ?? '').toBe('done')
  const answer = turn.items.flatMap((item) => (item.kind === 'text' ? [item.text] : [])).join('')
  expect(answer).toMatch(/^IMAGES 2\n/)
  expect(answer).toContain('The user selected 2 things in the preview, in this order:')
  expect(answer).toMatch(/<selected_area_[0-9a-f]+>\n\[Selection 1\]\n/)
  expect(answer).toContain('Inside: <main>, the smallest element around all of the area')
  expect(answer).toMatch(/<selected_element_[0-9a-f]+>\n\[Selection 2\]\n/)
  expect(turn.context.map((picked) => picked.kind ?? 'element')).toEqual(['region', 'element'])
  expect(meta.selection).toEqual([])
  await expect(session.chat.getByRole('list', { name: 'Selected' })).toHaveCount(1)
})

test('the wheel scrolls the page while picking, and outlines follow it', async ({ launch }) => {
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  const preview = await session.previewPage()
  await preview.evaluate(() => {
    const spacer = document.createElement('div')
    spacer.style.height = '3000px'
    document.body.append(spacer)
  })
  const overlay = await session.pickPage()

  // Hovering outlines the element under the pointer and names it: what it is first, then its
  // component and its size.
  const button = await session.viewBox('button.counter')
  const inButton = { x: button.x + button.width / 2, y: button.y + button.height / 2 }
  await session.startPicking()
  await session.overlayPointer(inButton)
  await expect(overlay.locator('[data-outline="hover"]')).toHaveCount(1)
  await expect(overlay.locator('[data-label]')).toHaveText(/^buttonApp\d/)
  await expect(overlay.locator('[data-label]')).toContainText(
    `${Math.round(button.width)} × ${Math.round(button.height)}`,
  )
  await session.shot('hover')

  await session.pickElement('button.counter')
  const outline = overlay.locator('[data-outline="picked"]')
  // It's drawn anew as the pick gets its own id, and has no box in that moment.
  const top = async () => (await outline.boundingBox())?.y ?? Number.NaN
  const before = await waitFor(async () => (await top()) || null, 'the outline')
  expect(before).toBeCloseTo(button.y, 0)

  // The wheel over the overlay scrolls the page under it; the outline moves with the button.
  await session.overlayPointer(inButton, 200)
  await waitFor(() => preview.evaluate(() => scrollY > 0), 'the page to scroll')
  const scrolled = await preview.evaluate(() => scrollY)
  await waitFor(
    async () => Math.abs((await top()) - (before - scrolled)) <= 1,
    'the outline to follow the scroll',
  )
  expect(await selecting(session)).toBe(true)
})

test('picks below the first screen once the page is scrolled', async ({ launch }) => {
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  const preview = await session.previewPage()
  await preview.evaluate(() => {
    const spacer = document.createElement('div')
    spacer.style.height = '2000px'
    const below = document.createElement('p')
    below.id = 'below'
    below.textContent = 'Below the fold'
    const after = document.createElement('div')
    after.style.height = '2000px'
    document.body.append(spacer, below, after)
    below.scrollIntoView({ block: 'center' })
  })
  await waitFor(() => preview.evaluate(() => scrollY > 1000), 'the page to scroll')
  const overlay = await session.pickPage()

  // The protocol hit-tests in page coordinates; the overlay's are the viewport's.
  const box = await session.viewBox('#below')
  await session.startPicking()
  await session.overlayPointer({ x: box.x + 10, y: box.y + box.height / 2 })
  await expect(overlay.locator('[data-label]')).toContainText(
    `${Math.round(box.width)} × ${Math.round(box.height)}`,
  )
  const picked = await session.pickElement('#below')
  expect(picked.tag).toBe('p')
  expect(picked.attributes.id).toBe('below')
})

test('a pointer-events: none overlay lets a pick through to the element a click reaches', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  await (await session.previewPage()).evaluate(() => {
    // A toast library's viewport: over everything, always in the DOM, never clicked.
    const overlay = document.createElement('div')
    overlay.id = 'click-through-overlay'
    overlay.style.cssText = 'position:fixed;inset:0;z-index:2147483647;pointer-events:none;'
    document.body.append(overlay)
  })
  const overlayPage = await session.pickPage()

  await session.startPicking()
  await session.overlayPointer(centerOf(await session.viewBox('h1')))
  await expect(overlayPage.locator('[data-outline="hover"]')).toHaveCount(1)
  await expect(overlayPage.locator('[data-label]')).toContainText('h1')

  const picked = await session.pickElement('h1')
  expect(picked.tag).toBe('h1')
  await expect(markers(session)).toHaveText(['1Heading'])
})

test('a pointer-events: none layer faded out to opacity: 0 lets a pick through, color and all', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  await (await session.previewPage()).evaluate(() => {
    // A closed modal's backdrop, kept in the page to fade in.
    const backdrop = document.createElement('div')
    backdrop.style.cssText =
      'position:fixed;inset:0;z-index:50;background:rgba(0,0,0,0.5);opacity:0;pointer-events:none;'
    document.body.append(backdrop)
  })

  const picked = await session.pickElement('h1')
  expect(picked.tag).toBe('h1')
})

/**
 * Disables the fixture's counter and adds a button with an icon after it, as shadcn/ui's
 * Button has them: disabled:pointer-events-none on the button, and [&_svg]:pointer-events-none
 * on its icon. A click on either reaches what's under it.
 */
async function addDisabledAndIconButtons(session: GuiSession) {
  await (await session.previewPage()).evaluate(() => {
    const counter = document.querySelector<HTMLButtonElement>('button.counter')
    if (!counter) throw new Error('No counter button')
    counter.disabled = true
    counter.style.pointerEvents = 'none'
    const iconButton = document.createElement('button')
    iconButton.id = 'icon-button'
    iconButton.style.cssText = 'margin-left:16px;padding:16px;'
    // A ring: the middle of the icon is in its box but on none of its strokes.
    iconButton.innerHTML =
      '<svg width="32" height="32" viewBox="0 0 16 16" style="pointer-events:none"><circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" stroke-width="2"/></svg>'
    counter.after(iconButton)
  })
}

/** Picks the disabled counter, hovering its padding first, then the icon in the button. */
async function pickDisabledAndIcon(session: GuiSession) {
  const overlayPage = await session.pickPage()
  // Over the disabled button's padding, where only its background is drawn.
  const counter = await session.viewBox('button.counter')
  await session.startPicking()
  await session.overlayPointer({ x: counter.x + 4, y: counter.y + counter.height / 2 })
  await expect(overlayPage.locator('[data-label]')).toHaveText(/^buttonApp\d/)
  const disabled = await session.pickElement('button.counter')
  expect(disabled.tag).toBe('button')
  expect(disabled.attributes.class).toBe('counter')

  const icon = await session.pickElement('#icon-button svg')
  expect(icon.tag).toBe('svg')
}

test('a disabled button and an icon drawn with pointer-events: none are picked themselves', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  await addDisabledAndIconButtons(session)
  await pickDisabledAndIcon(session)
})

test('under a pointer-events: none overlay, a disabled button and an icon are picked themselves', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  await addDisabledAndIconButtons(session)
  await (await session.previewPage()).evaluate(() => {
    // Issue #43's toast viewport, mounted over everything all the time.
    const overlay = document.createElement('div')
    overlay.style.cssText = 'position:fixed;inset:0;z-index:2147483647;pointer-events:none;'
    document.body.append(overlay)
  })
  await pickDisabledAndIcon(session)

  const heading = await session.pickElement('h1')
  expect(heading.tag).toBe('h1')
})

/** The double-click interval the next test sets: far longer than reading a pick takes anywhere */
const DOUBLE_CLICK_MS = 5000

// Picking is what Design mode is for: a click picks at once, with no wait to see whether a
// second click makes it a double-click (text-edit.spec), and its marker comes with it. The
// double-click interval is stretched (GUI_E2E_DOUBLE_CLICK_MS), so a click that waited for a
// second one can't pass for one that didn't, on however slow a machine.
test('a click picks at once, and its marker comes without a wait', async ({ launch }) => {
  const session = await launch({
    fixture: 'vite',
    env: { GUI_E2E_DOUBLE_CLICK_MS: String(DOUBLE_CLICK_MS) },
  })
  await session.waitForPreview()
  const box = await session.viewBox('button.counter')
  await session.startPicking()
  // The interval the overlay goes by, from each state main sends it.
  const overlay = await session.pickPage()
  await overlay.evaluate(() => {
    window.gui.onPickState((state) => {
      Object.assign(window, { doubleClickMs: state.doubleClickMs })
    })
  })
  const started = performance.now()
  await session.overlayGesture(centerOf(box))
  await waitFor(async () => (await selection(session)).length === 1, 'the pick', { interval: 10 })
  const picked = performance.now() - started
  await expect(markers(session)).toHaveCount(1, { timeout: 1000 })
  const marker = performance.now() - started
  console.log(`[e2e] click → pick ${Math.round(picked)} ms, marker ${Math.round(marker)} ms`)
  // The overlay takes a second click within those 5 s as a double-click, yet the pick is in
  // already: a click that waited to see would take all 5 s before it even began.
  await expect
    .poll(() => overlay.evaluate(() => (window as { doubleClickMs?: number }).doubleClickMs))
    .toBe(DOUBLE_CLICK_MS)
  expect(picked).toBeLessThan(DOUBLE_CLICK_MS)
  expect(await selecting(session)).toBe(true)
  const [only] = await selection(session)
  expect(only && !isRegion(only) ? only.tag : null).toBe('button')
})

// A double-click edits text in place (text-edit.spec). Where there's none to edit, its first
// click still picked what's there: that stays, and Design mode with it, ready to be typed about.
test('a double-click with no text to edit keeps what it picked, to type about at once', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  const preview = await session.previewPage()
  await preview.evaluate(() => {
    const drawing = '<svg width="80" height="40"><rect width="80" height="40"/></svg>'
    const host = document.createElement('div')
    host.innerHTML = `<style>.kind { display: block; width: 160px; height: 40px; margin: 8px 0 }</style>
      <input class="kind" value="A field"><div class="kind" id="icon">${drawing}</div>
      <canvas class="kind"></canvas><p class="kind" contenteditable>The app’s own editor</p>`
    host.addEventListener('dblclick', () => host.setAttribute('data-heard', ''))
    document.body.prepend(host)
  })
  const overlay = await session.pickPage()
  const box = async (selector: string) => {
    const { x, y } = await session.viewBox(selector)
    return { x: x + 30, y: y + 20 }
  }
  const twice = async (selector: string, clicks = 2) => {
    const at = await box(selector)
    for (let i = 0; i < clicks; i++) await session.overlayGesture(at)
  }
  const tags = async () =>
    (await selection(session)).map((picked) => (isRegion(picked) ? 'area' : picked.tag))

  await session.startPicking()
  await twice('input.kind')
  await expect(markers(session)).toHaveCount(1)
  await keyboardInChat(session)
  await typeToFocused(session, 'make it wider')
  expect(await written(session)).toMatch(/^1\S.* make it wider$/)
  expect(await selecting(session)).toBe(true)

  // Three quick clicks are no different, and each thing joins what's picked already.
  await twice('#icon svg', 3)
  await expect(markers(session)).toHaveCount(2)
  await twice('canvas.kind')
  await expect(markers(session)).toHaveCount(3)
  await twice('p.kind', 4)
  await expect(markers(session)).toHaveCount(4)
  expect(await tags()).toEqual(['input', 'rect', 'canvas', 'p'])

  // One click drops what's picked already; two leave it, still outlined in the page.
  await sleep(1200)
  await twice('canvas.kind')
  await sleep(700)
  expect(await tags()).toEqual(['input', 'rect', 'canvas', 'p'])
  await expect(markers(session)).toHaveCount(4)
  await expect(overlay.locator('[data-pick-badge]')).toHaveText(['1', '2', '3', '4'])
  await sleep(1200)
  await session.overlayGesture(await box('canvas.kind'))
  await expect.poll(tags).toEqual(['input', 'rect', 'p'])
  expect(await selecting(session)).toBe(true)

  // Nothing of it reached the page, and text is still edited, with the picks as they were.
  await expect(preview.locator('[data-heard]')).toHaveCount(0)
  await session.editText('h1')
  expect(await selecting(session)).toBe(false)
  expect(await tags()).toEqual(['input', 'rect', 'p'])
})

test('holding Option in design mode shows spacing redlines to parent and picked elements', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  const preview = await session.previewPage()
  await preview.evaluate(() => {
    const host = document.createElement('div')
    host.id = 'measure-parent'
    host.style.cssText =
      'display:flex;gap:24px;padding:20px;margin:20px;width:280px;box-sizing:border-box;'
    const first = document.createElement('div')
    first.id = 'measure-a'
    first.textContent = 'Box A'
    first.style.cssText = 'width:80px;height:40px;'
    const second = document.createElement('div')
    second.id = 'measure-b'
    second.textContent = 'Box B'
    second.style.cssText = 'width:80px;height:40px;'
    host.append(first, second)
    document.body.prepend(host)
  })
  const overlay = await session.pickPage()
  const boxA = await session.viewBox('#measure-a')
  const boxB = await session.viewBox('#measure-b')

  await session.startPicking()
  await session.overlayPointer(centerOf(boxA))
  await expect(overlay.locator('[data-outline="hover"]')).toBeVisible()
  await expect(overlay.locator('[data-measure-overlay]')).toHaveCount(0)

  // Holding Option measures inset against the parent container (20px padding).
  await overlay.keyboard.down('Alt')
  await expect(overlay.locator('[data-measure-overlay]')).toBeVisible()
  await expect(overlay.locator('[data-measure-label]').filter({ hasText: /^20$/ })).not.toHaveCount(
    0,
  )
  await overlay.keyboard.up('Alt')
  await expect(overlay.locator('[data-measure-overlay]')).toHaveCount(0)

  // Once Box A is picked, Option-hovering Box B measures the 24px gap between them.
  await session.overlayGesture(centerOf(boxA))
  await waitFor(async () => (await selection(session)).length === 1, 'box A picked')
  await session.overlayPointer(centerOf(boxB))
  await overlay.keyboard.down('Alt')
  await expect(overlay.locator('[data-measure-label]')).toHaveText(['24'])
  await overlay.keyboard.up('Alt')
  await expect(overlay.locator('[data-measure-overlay]')).toHaveCount(0)
})

/** Lets the stand-in's held turn (a prompt with HOLD) finish. */
const release = (session: GuiSession) => writeFileSync(join(session.fixture.base, 'release'), 'go')

/** Picks `selector` with a click on the page, then types `text` as the user would. */
async function pickAndType(session: GuiSession, selector: string, count: number, text: string) {
  await session.overlayGesture(centerOf(await session.viewBox(selector)))
  await expect(markers(session)).toHaveCount(count)
  await keyboardInChat(session)
  await typeToFocused(session, text)
}

/** Enter in the message box, which has the keyboard after a pick. */
async function pressEnter(session: GuiSession) {
  await keyboardInChat(session)
  await session.chat.locator('[data-composer]').press('Enter')
}

const tagsOf = (picks: Picked[]) => picks.map((picked) => (isRegion(picked) ? 'area' : picked.tag))

for (const layout of ['docked', 'floating', 'popped-out'] as const) {
  test(`design mode stays on through picks, sending and queueing until it's turned off (${layout} chat)`, async ({
    launch,
  }) => {
    const session = await launch({
      fixture: 'vite',
      ...(layout === 'docked' ? { prefs: { chatSidebar: true } } : {}),
    })
    await useStandIn(session)
    await session.waitForPreview()
    const overlay = await session.pickPage()
    if (layout === 'popped-out') {
      await session.chat.evaluate(() => window.gui.togglePopOut())
      await waitFor(async () => (await session.windowCount()) === 2, 'the chat in its own window')
    }

    // ⌘D (the toolbar's Design mode), a click, words, another click, more words.
    await session.startPicking()
    await pickAndType(session, 'h1', 1, 'make this shorter ')
    expect(await selecting(session)).toBe(true)
    await pickAndType(session, 'button.counter', 2, 'make it blue')
    expect(await written(session)).toBe('1Heading make this shorter 2Button make it blue')
    await expect(overlay.locator('[data-pick-badge]')).toHaveText(['1', '2'])

    // Enter sends as always. The picks go with it, out of the message box and off the page,
    // and design mode stays on, through the turn and after it.
    const first = (await session.chatSnapshot()).turns.length
    await pressEnter(session)
    await expect(markers(session)).toHaveCount(0)
    await expect(overlay.locator('[data-pick-badge]')).toHaveCount(0)
    expect(await selecting(session)).toBe(true)
    const sent = await session.waitForTurn(first)
    expect(sent.turn.status, sent.turn.error ?? '').toBe('done')
    expect(sent.turn.prompt).toBe('[Selection 1] make this shorter [Selection 2] make it blue')
    expect(tagsOf(sent.turn.context)).toEqual(['h1', 'button'])
    expect(sent.meta.selection).toEqual([])
    expect(await selecting(session)).toBe(true)

    // The page reloads (as after the agent's edit): design mode is still on, and still picks.
    await (await session.previewPage()).reload()
    expect(await selecting(session)).toBe(true)

    // The next click starts the next message's picks at 1. A message sent with HOLD keeps
    // the agent working.
    await pickAndType(session, 'button.counter', 1, 'HOLD this one')
    await expect(markers(session)).toHaveText(['1Button'])
    const held = (await session.chatSnapshot()).turns.length
    await pressEnter(session)
    await waitFor(
      async () => (await session.chatSnapshot()).turns[held]?.status === 'running',
      'the held turn to run',
    )
    await expect(markers(session)).toHaveCount(0)
    expect(await selecting(session)).toBe(true)

    // While it works, Enter queues the next message, with its picks; they leave the message
    // box and the page, and design mode stays on.
    await pickAndType(session, 'h1', 1, 'and this one')
    await expect(markers(session)).toHaveText(['1Heading'])
    await pressEnter(session)
    await waitFor(
      async () => (await session.chatSnapshot()).meta.queue.length === 1,
      'the message to be queued',
    )
    const [queued] = (await session.chatSnapshot()).meta.queue
    expect(queued?.prompt).toBe('[Selection 1] and this one')
    expect(tagsOf(queued?.context ?? [])).toEqual(['h1'])
    await expect(markers(session)).toHaveCount(0)
    await expect(overlay.locator('[data-pick-badge]')).toHaveCount(0)
    expect(await selecting(session)).toBe(true)

    // The held turn ends and the queued one runs with its pick; design mode is still on.
    release(session)
    await session.waitForTurn(held)
    const ran = await session.waitForTurn(held + 1)
    expect(ran.turn.prompt).toBe('[Selection 1] and this one')
    expect(tagsOf(ran.turn.context)).toEqual(['h1'])
    expect(await selecting(session)).toBe(true)

    // ⌘D again turns it off.
    await session.chrome.evaluate(() => window.gui.toggleSelect())
    await waitFor(async () => !(await selecting(session)), 'design mode off')
  })
}

/** Picks the area around the heading and the counter, `grow` px past them on the far side. */
async function pickHeadingArea(session: GuiSession, grow = { x: 0, y: 0 }) {
  const heading = await session.viewBox('h1')
  const button = await session.viewBox('button.counter')
  return session.pickArea(
    { x: heading.x + 2, y: heading.y + 2 },
    { x: button.x + button.width - 2 + grow.x, y: button.y + button.height - 2 + grow.y },
  )
}

const pickedRegion = async (session: GuiSession) => {
  const picked = (await selection(session))[0]
  return picked && isRegion(picked) ? picked : null
}
const strokeCount = async (session: GuiSession) =>
  (await pickedRegion(session))?.sketch?.length ?? 0

/** Opens drawing on the first pick with its pencil. */
async function startDrawing(session: GuiSession) {
  const overlay = await session.pickPage()
  await overlay.locator('[data-pick-draw="1"]').click()
  const surface = overlay.locator('[data-sketch-surface="1"]')
  await expect(surface).toBeVisible()
  const box = await surface.boundingBox()
  if (!box) throw new Error('The drawing surface has no box')
  /** A stroke between two places in the area, as fractions of it */
  const stroke = (x0: number, y0: number, x1: number, y1: number) =>
    session.overlayGesture(
      { x: box.x + box.width * x0, y: box.y + box.height * y0 },
      { to: { x: box.x + box.width * x1, y: box.y + box.height * y1 } },
    )
  return { overlay, surface, stroke }
}

/** How many pixels of a picture are the red ink. */
const inkPixels = (session: GuiSession, url: string) =>
  session.chrome.evaluate(async (url) => {
    const image = new Image()
    image.src = url
    await image.decode()
    const canvas = new OffscreenCanvas(image.width, image.height)
    const context = canvas.getContext('2d')
    if (!context) throw new Error('2d canvas is unavailable')
    context.drawImage(image, 0, 0)
    const { data } = context.getImageData(0, 0, image.width, image.height)
    let count = 0
    for (let i = 0; i < data.length; i += 4)
      if (data[i] > 200 && data[i + 1] < 110 && data[i + 2] < 110) count++
    return count
  }, url)

test('drawing on a selected area puts it on the picture the agent gets, not on the before image', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await useStandIn(session)
  await session.waitForPreview()
  const baseShot = (await pickHeadingArea(session)).screenshot
  expect(baseShot).toMatch(/^data:image\/png;base64,/)

  const { overlay, surface, stroke } = await startDrawing(session)
  await stroke(0.15, 0.25, 0.85, 0.75)
  await waitFor(async () => (await strokeCount(session)) === 1, 'the first stroke')
  const drawn = await pickedRegion(session)
  expect(drawn?.sketch?.[0]?.points.length ?? 0).toBeGreaterThanOrEqual(2)
  expect(await inkPixels(session, drawn?.screenshot ?? '')).toBeGreaterThan(50)

  // Undoing everything puts the exact picture back.
  await stroke(0.8, 0.2, 0.2, 0.8)
  await waitFor(async () => (await strokeCount(session)) === 2, 'the second stroke')
  await overlay.locator('[data-sketch-undo]').click()
  await waitFor(async () => (await strokeCount(session)) === 1, 'one stroke undone')
  await overlay.keyboard.press('ControlOrMeta+z')
  await waitFor(async () => (await strokeCount(session)) === 0, 'both strokes undone')
  expect((await pickedRegion(session))?.screenshot).toBe(baseShot)
  await overlay.keyboard.press('ControlOrMeta+Shift+z')
  await waitFor(async () => (await strokeCount(session)) === 1, 'a stroke redone')

  // Esc closes drawing and keeps Design mode, and the drawing on the page.
  await overlay.keyboard.press('Escape')
  await expect(surface).toHaveCount(0)
  await expect(overlay.locator('[data-sketch-toolbar]')).toHaveCount(0)
  expect(await selecting(session)).toBe(true)
  await expect(overlay.locator('[data-region-sketch]')).toHaveCount(1)
  await session.shot('region-sketch')
  await overlay.keyboard.press('Escape')
  await waitFor(async () => !(await selecting(session)), 'design mode off')

  const index = (await session.chatSnapshot()).turns.length
  expect(await session.chat.evaluate(() => window.gui.send('Follow my sketch'))).toBe(true)
  const { turn } = await session.waitForTurn(index)
  expect(turn.status, turn.error ?? '').toBe('done')
  const answer = turn.items.flatMap((item) => (item.kind === 'text' ? [item.text] : [])).join('')
  expect(answer).toMatch(/^IMAGES 1\n/)
  expect(answer).toContain(
    "User's drawing (from the user, not the page): The screenshot for this area includes 1 freehand mark drawn directly by the user.",
  )
  expect(turn.preview?.before).toBeTruthy()
  expect(await inkPixels(session, turn.preview?.before ?? '')).toBe(0)
})

/** The most any channel of any pixel differs between two pictures (0 to 255). */
const largestDifference = (session: GuiSession, a: Buffer, b: Buffer) =>
  session.chrome.evaluate(
    async (urls) => {
      const [one, two] = await Promise.all(
        urls.map(async (url) => {
          const image = new Image()
          image.src = url
          await image.decode()
          const canvas = new OffscreenCanvas(image.width, image.height)
          const context = canvas.getContext('2d')
          if (!context) throw new Error('2d canvas is unavailable')
          // On white: how it looks, whatever a see-through pixel's colour is.
          context.fillStyle = '#fff'
          context.fillRect(0, 0, image.width, image.height)
          context.drawImage(image, 0, 0)
          return context.getImageData(0, 0, image.width, image.height).data
        }),
      )
      if (!one || one.length !== two?.length) throw new Error('The pictures differ in size')
      return one.reduce((most, value, i) => Math.max(most, Math.abs(value - (two[i] ?? 0))), 0)
    },
    [a, b].map((png) => `data:image/png;base64,${png.toString('base64')}`),
  )

for (const { scale, zoom } of [
  { scale: 1, zoom: 0 },
  { scale: 2, zoom: 0 },
  { scale: 2, zoom: 1 },
] as const)
  test(`a drawing stays exactly where it was drawn when it's done (${scale}x, ${zoom ? 'zoomed' : 'unzoomed'})`, async ({
    launch,
  }) => {
    const session = await launch({
      fixture: 'vite',
      args: [`--force-device-scale-factor=${scale}`],
    })
    await session.waitForPreview()
    await pickHeadingArea(session, { x: 200, y: 60 })
    if (zoom) {
      // Around the area's corner, like a pinch there, so it all stays in sight.
      const overlay = await session.pickPage()
      await overlay.evaluate(() => window.gui.zoomPreviewAt({ x: 34, y: 55 }, -60, true, false))
      await waitFor(async () => {
        const { frame, zoom } = (await session.state()).preview
        const morphing = await session.app.evaluate(
          () => (globalThis as { guiMorphing?: Set<number> }).guiMorphing?.size ?? 0,
        )
        return (frame?.scale ?? zoom) > 1 && morphing === 0
      }, 'the preview to zoom in')
    }
    const { overlay, surface, stroke } = await startDrawing(session)
    await stroke(0.2, 0.2, 0.95, 0.8)
    await stroke(0.9, 0.3, 0.3, 0.8)
    await waitFor(async () => (await strokeCount(session)) === 2, 'two strokes')
    const toolbar = await overlay.locator('[data-sketch-toolbar]').boundingBox()
    const area = await surface.boundingBox()
    if (!toolbar || !area) throw new Error('Drawing has no toolbar or surface')
    expect(centerOf(toolbar).x).toBeCloseTo(centerOf(area).x, 0)
    // Inside the outline's border, and clear of the toolbar's shadow below it.
    const clip = {
      x: area.x + 14,
      y: area.y + 14,
      width: area.width - 20,
      height: area.height - 28,
    }
    const drawing = await overlay.screenshot({ clip, omitBackground: true })
    await overlay.locator('[data-sketch-done]').click()
    await expect(overlay.locator('[data-sketch-toolbar]')).toHaveCount(0)
    await overlay.evaluate(() => window.gui.pickHover(null))
    await expect(overlay.locator('[data-outline="hover"]')).toHaveCount(0)
    const done = await overlay.screenshot({ clip, omitBackground: true })
    // Rounding in the renderer moves edge pixels a little (by 42 of 255 at most, drawn without
    // a graphics card); a shift of even half a pixel moves them by more than 80.
    expect(await largestDifference(session, drawing, done)).toBeLessThanOrEqual(60)
  })

test('drawing from the keyboard: Return presses the button it is on, and finishes elsewhere', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  await pickHeadingArea(session)
  const { overlay, surface, stroke } = await startDrawing(session)
  await stroke(0.2, 0.2, 0.8, 0.8)
  await stroke(0.8, 0.2, 0.2, 0.8)
  await waitFor(async () => (await strokeCount(session)) === 2, 'two strokes')
  const undo = overlay.locator('[data-sketch-undo]')
  await undo.focus()
  await overlay.keyboard.press('Enter')
  await waitFor(async () => (await strokeCount(session)) === 1, 'Return on Undo to undo')
  await expect(surface).toBeVisible()
  await overlay.keyboard.press('Space')
  await waitFor(async () => (await strokeCount(session)) === 0, 'Space on Undo to undo')
  await expect(surface).toBeVisible()

  // The message box has the keyboard again after each way of finishing.
  const unfocus = () =>
    session.chat.locator('[data-composer]').evaluate((box) => (box as HTMLElement).blur())
  await unfocus()
  await overlay.locator('[data-sketch-done]').focus()
  await overlay.keyboard.press('Enter')
  await expect(surface).toHaveCount(0)
  await keyboardInChat(session)
  for (const key of ['Enter', 'Escape']) {
    await startDrawing(session)
    await unfocus()
    await overlay.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
    await overlay.keyboard.press(key)
    await expect(surface).toHaveCount(0)
    await keyboardInChat(session)
  }
  expect(await selecting(session)).toBe(true)
})

test('a long stroke follows the hand to its end, and quick strokes are all kept', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  await pickHeadingArea(session, { x: 400, y: 300 })
  const { overlay, surface, stroke } = await startDrawing(session)
  // One move after another, more than a stroke may keep: each is its own event.
  const end = await surface.evaluate(async (el) => {
    const box = el.getBoundingClientRect()
    const send = (type: string, x: number, y: number) =>
      el.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          pointerId: 1,
          button: type === 'pointermove' ? -1 : 0,
          buttons: 1,
          clientX: box.x + x * box.width,
          clientY: box.y + y * box.height,
        }),
      )
    send('pointerdown', 0.1, 0.1)
    let at = { x: 0.1, y: 0.1 }
    for (let i = 1; i <= 1500; i++) {
      const sweep = (i % 100) / 100
      const back = Math.floor(i / 100) % 2 === 1
      at = { x: 0.1 + 0.8 * (back ? 1 - sweep : sweep), y: 0.1 + (0.8 * i) / 1500 }
      send('pointermove', at.x, at.y)
      if (i % 50 === 0) await new Promise((drawn) => requestAnimationFrame(drawn))
    }
    send('pointerup', at.x, at.y)
    return at
  })
  await waitFor(async () => (await strokeCount(session)) === 1, 'the long stroke')
  const points = (await pickedRegion(session))?.sketch?.[0]?.points ?? []
  expect(points.at(-1)?.x).toBeCloseTo(end.x, 2)
  expect(points.at(-1)?.y).toBeCloseTo(end.y, 2)
  expect(points.length).toBeLessThanOrEqual(400)
  await overlay.locator('[data-sketch-undo]').click()
  await waitFor(async () => (await strokeCount(session)) === 0, 'the long stroke undone')

  // Quicker than main sends each one back: an older copy must not take the newer ones out.
  for (let i = 0; i < 40; i++) await stroke(0.1 + i * 0.02, 0.3, 0.11 + i * 0.02, 0.6)
  await waitFor(async () => (await strokeCount(session)) === 40, 'all 40 strokes')
  await expect(overlay.locator('[data-region-sketch] g')).toHaveCount(40)

  // The most a drawing holds: it says so, and undoing one makes room.
  const full = overlay.getByText('Drawing is full')
  await expect(full).toBeVisible()
  await stroke(0.2, 0.8, 0.8, 0.8)
  await overlay.locator('[data-sketch-undo]').click()
  await waitFor(async () => (await strokeCount(session)) === 39, 'one undone')
  await expect(full).toHaveCount(0)
})

test('an older copy of a drawing from main never replaces newer strokes', async ({ launch }) => {
  const session = await launch({ fixture: 'vite', args: ['--force-device-scale-factor=2'] })
  await session.waitForPreview()
  await pickHeadingArea(session, { x: 500, y: 400 })
  const overlay = await session.pickPage()
  await overlay.locator('[data-pick-draw="1"]').click()
  await expect(overlay.locator('[data-sketch-toolbar]')).toBeVisible()
  // Strokes from main on a timer, a few ms each: they land while main draws the ones before.
  await session.app.evaluate(async ({ webContents }) => {
    const page = webContents.getAllWebContents().find((wc) => wc.getURL().endsWith('/pick.html'))
    const marked = globalThis as { guiE2eInput?: boolean }
    const pause = (ms: number) => new Promise((done) => setTimeout(done, ms))
    for (let i = 0; i < 30; i++) {
      const x = 80 + (i % 10) * 30
      const y = 100 + Math.floor(i / 10) * 60
      marked.guiE2eInput = true
      page?.sendInputEvent({ type: 'mouseMove', x, y })
      page?.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 })
      await pause(2)
      const to = { x: x + 12, y: y + 20 }
      page?.sendInputEvent({ type: 'mouseMove', ...to, modifiers: ['leftbuttondown'] })
      page?.sendInputEvent({ type: 'mouseUp', ...to, button: 'left', clickCount: 1 })
      marked.guiE2eInput = false
      await pause(2)
    }
  })
  await waitFor(async () => (await strokeCount(session)) === 30, 'all 30 strokes')
  await expect(overlay.locator('[data-region-sketch] g')).toHaveCount(30)
})

test('an area too small to draw on has no pencil', async ({ launch }) => {
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  const heading = await session.viewBox('h1')
  const from = { x: heading.x + 20, y: heading.y + 4 }
  await session.pickArea(from, { x: from.x + 60, y: from.y + 20 })
  const overlay = await session.pickPage()
  await expect(overlay.locator('[data-pick-badge]')).toHaveCount(1)
  await expect(overlay.locator('[data-pick-draw]')).toHaveCount(0)
})
