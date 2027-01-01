import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Locator, Page } from '@playwright/test'
import { PINCH_DELTA_MAX, ZOOM_MAX, ZOOM_MIN, ZOOM_STEP } from '../src/shared/camera'
import {
  acceleratorKeys,
  allShortcuts,
  ariaShortcut,
  placeKeys,
  SHORTCUT_GROUPS,
  type ShortcutId,
  shortcut,
  shortcutText,
} from '../src/shared/shortcuts'
import {
  type AgentId,
  CUSTOM_AGENT_PREFIX,
  type ElementContext,
  isRegion,
  type TurnItem,
  viewportSpec,
} from '../src/shared/types'
import { electronExecutable, sleep, TAKES_FOCUS, takesFocus, waitFor } from './helpers/env'
import type { GuiSession } from './helpers/session'
import { terminalFocused } from './helpers/terminal'
import { expect, test } from './helpers/test'

// Keyboard shortcuts come from one registry (src/shared/shortcuts.ts): the app menu, the
// Keyboard Shortcuts sheet (⌘/) and the controls' tooltips all read it. Menu items are
// chosen from the main process, as other specs do: no test can press keys in the menu bar.
// Keys the chat panel handles itself (⌘↩, ⌘⌫) are pressed in its page. A stand-in ACP agent
// offers models, asks for permissions and takes screenshots, so no agent login is needed.

/** What Playwright passes to `app.evaluate` callbacks. */
type ElectronModule = typeof import('electron/main')

interface Size {
  width: number
  height: number
}

interface Point {
  x: number
  y: number
}

/** The preview's document requests, and the Cache-Control each was sent with, by id. */
interface CacheStore {
  guiDocuments?: string[]
  guiSent?: Record<string, string>
}

/**
 * The terminal's shell: zsh, which every Mac has, from an empty config folder, so the
 * developer's own ~/.zshrc doesn't run (as in terminal.spec.ts).
 */
const ZDOTDIR = mkdtempSync(join(tmpdir(), 'gui-e2e-zsh-'))
const SHELL = { SHELL: '/bin/zsh', ZDOTDIR }
test.afterAll(() => rmSync(ZDOTDIR, { recursive: true, force: true }))

/** Set explicitly: CI's screen is short, and expectations follow the canvas Gui gets. */
const WINDOW = { width: 1280, height: 820 }
/** Focus mode's title bar (FOCUS_BAR_HEIGHT) and its traffic lights (FOCUS_TRAFFIC_LIGHTS). */
const FOCUS_BAR = 28
const FOCUS_LIGHTS = { x: 16, y: 7 }

function setContentSize({ BrowserWindow }: ElectronModule, size: Size) {
  BrowserWindow.getAllWindows()[0]?.setContentSize(size.width, size.height)
}

/** Clicks a visible item of the app menu by label, as the user would in the menu bar. */
function clickMenu(session: GuiSession, label: string) {
  return session.app.evaluate(({ Menu }, name) => {
    const find = (items: Electron.MenuItem[]): Electron.MenuItem | undefined => {
      for (const item of items) {
        if (item.label === name && item.visible) return item
        const inner = item.submenu && find(item.submenu.items)
        if (inner) return inner
      }
      return undefined
    }
    const item = find(Menu.getApplicationMenu()?.items ?? [])
    if (!item) throw new Error(`No menu item "${name}"`)
    item.click()
  }, label)
}

interface HalfwayStore {
  guiHalfway?: boolean
  guiHalfwayTimer?: NodeJS.Timeout
}

interface MenuEntry {
  id: string
  label: string
  accelerator: string | null
  visible: boolean
  enabled: boolean
  checked: boolean
  worksHidden: boolean
  role: string | null
  menu: string
}

/** Runs in main: every item of the app menu, with the top-level menu it's in. */
function menuEntries({ Menu }: ElectronModule): MenuEntry[] {
  const out: MenuEntry[] = []
  const walk = (items: Electron.MenuItem[], menu: string) => {
    for (const item of items) {
      out.push({
        id: item.id,
        label: item.label,
        accelerator: item.accelerator ?? null,
        visible: item.visible,
        enabled: item.enabled,
        checked: item.checked,
        worksHidden:
          (item as { acceleratorWorksWhenHidden?: boolean }).acceleratorWorksWhenHidden ?? false,
        role: item.role ?? null,
        menu,
      })
      if (item.submenu) walk(item.submenu.items, menu || item.label)
    }
  }
  walk(Menu.getApplicationMenu()?.items ?? [], '')
  return out
}

/** Runs in main: an app menu item by id, as it is now. */
function menuItem({ Menu }: ElectronModule, id: string) {
  const item = Menu.getApplicationMenu()?.getMenuItemById(id)
  return item ? { enabled: item.enabled, checked: item.checked } : null
}

interface Views {
  preview: Electron.Rectangle & { visible: boolean }
  chat: (Electron.Rectangle & { visible: boolean }) | null
  content: Size
  lights: Point | null
}

/** Runs in main, in a task of its own: the first window's preview and chat views. */
async function views({ BrowserWindow, WebContentsView }: ElectronModule): Promise<Views | null> {
  await new Promise<void>((resolve) => setImmediate(() => resolve()))
  const win = BrowserWindow.getAllWindows()[0]
  if (!win) return null
  type View = (typeof win.contentView.children)[number]
  const isPreview = (view: View) =>
    view instanceof WebContentsView && /^https?:\/\//.test(view.webContents.getURL())
  // Zoomed in, the preview sits in its clipping View: its window bounds add the clip's.
  const clip = win.contentView.children.find(
    (child) => !(child instanceof WebContentsView) && child.children.some(isPreview),
  )
  const host = clip ?? win.contentView
  const preview = host.children.find(isPreview)
  if (!(preview instanceof WebContentsView)) return null
  const local = preview.getBounds()
  const outer = clip?.getBounds() ?? { x: 0, y: 0 }
  const shown = clip ? clip.getVisible() && preview.getVisible() : preview.getVisible()
  const chat = win.contentView.children.find(
    (view): view is InstanceType<typeof WebContentsView> =>
      view instanceof WebContentsView && view.webContents.getURL().endsWith('/chat.html'),
  )
  const [width = 0, height = 0] = win.getContentSize()
  return {
    preview: { ...local, x: local.x + outer.x, y: local.y + outer.y, visible: shown },
    chat: chat ? { ...chat.getBounds(), visible: chat.getVisible() } : null,
    content: { width, height },
    lights: win.getWindowButtonPosition(),
  }
}

/** Runs in main: the size the preview's page lays itself out at. */
async function pageSize({ webContents }: ElectronModule): Promise<Size | null> {
  const preview = webContents.getAllWebContents().find((wc) => /^https?:\/\//.test(wc.getURL()))
  if (!preview || preview.isCrashed()) return null
  return preview.executeJavaScript('({ width: innerWidth, height: innerHeight })')
}

/** Picks what's at `point` (view coordinates) with real input, as the user's click would. */
async function pickAt(session: GuiSession, point: Point): Promise<ElementContext> {
  const picked = await session.pickAt(point)
  if (isRegion(picked)) throw new Error('The click picked an area')
  return picked
}

/** The counter button's box in page coordinates (CSS pixels). */
async function counterBox(session: GuiSession) {
  const box = await (await session.previewPage()).locator('button.counter').boundingBox()
  if (!box) throw new Error('The counter has no layout box')
  return box
}

/** Waits for the device frame's scale (or Desktop's page zoom) to be `scale`. */
function zoomIs(session: GuiSession, scale: number, label: string) {
  return waitFor(async () => {
    const { preview } = await session.state()
    const now = preview.frame ? preview.frame.scale : preview.zoom
    return Math.abs(now - scale) < 0.0011 ? preview : null
  }, label)
}

/** The preview's view once it's as wide as its zoom says: it follows a moment after the state. */
function zoomedViews(session: GuiSession) {
  return waitFor(async () => {
    const layout = await session.app.evaluate(views)
    const { frame, zoom } = (await session.state()).preview
    const width = frame ? frame.rect.width : (layout?.content.width ?? 0) * zoom
    return layout && Math.abs(layout.preview.width - width) <= 1 ? layout : null
  }, 'the view as wide as its zoom')
}

const frameLabel = (session: GuiSession) => session.chrome.locator('main p').first()

/** The canvas's height as the chrome lays it out: where the preview goes. */
const canvasHeight = (session: GuiSession) =>
  session.chrome.evaluate(() => Math.round(document.querySelector('main')?.clientHeight ?? 0))

/**
 * The window's views once the preview fills the canvas, as it does when its morph has landed:
 * mid-morph, the springs round to a pixel either way.
 */
async function settledViews(session: GuiSession) {
  const layout = await session.app.evaluate(views)
  return layout && layout.preview.height === (await canvasHeight(session)) ? layout : null
}

// A stand-in ACP agent: it offers a model setting (a list long enough to search), asks
// "ASK n" permission questions one after the other, each offering Always allow, Allow and
// Don’t allow, and calls Gui's preview_screenshot tool for "SHOT {...}". Every answer goes
// into a log, the moment it arrives.

const AGENT: AgentId = `${CUSTOM_AGENT_PREFIX}Shortcuts`

const AGENT_SCRIPT = String.raw`
const { appendFileSync } = require('node:fs')
const [log] = process.argv.slice(2)
const MODELS = ['Swift', 'Sage', 'Atlas', 'Nova', 'Orbit', 'Pulse', 'Quill', 'Ridge', 'Spark', 'Tide']
const state = { llm: 'swift' }
const configOptions = () => [
  { id: 'llm', name: 'Model', category: 'model', type: 'select', currentValue: state.llm,
    options: MODELS.map((name) => ({ value: name.toLowerCase(), name })) },
]
const OPTIONS = [
  { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
  { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
  { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
]
const write = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
const say = (sessionId, text) =>
  write({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } })
const pending = new Map()
let lastId = 1000
let mcp = null
const ask = (method, params) =>
  new Promise((resolve, reject) => {
    const id = ++lastId
    pending.set(id, { resolve, reject })
    write({ id, method, params })
  })

const callTool = async (name, args) => {
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
  for (const header of mcp.headers) headers[header.name] = header.value
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
  const response = await fetch(mcp.url, { method: 'POST', headers, body })
  const reply = await response.json()
  if (reply.error) throw new Error(reply.error.message)
  return reply.result
}

const prompt = async ({ sessionId, prompt }) => {
  const text = prompt.filter((block) => block.type === 'text').map((block) => block.text).join('\n')
  const asks = /ASK (\d+)/.exec(text)
  const shot = /SHOT (\{[^\n]*\})/.exec(text)
  if (asks) {
    for (let i = 1; i <= Number(asks[1]); i++) {
      const toolCall = { toolCallId: 'run-' + i, title: 'npm run step-' + i, kind: 'execute', status: 'pending' }
      write({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call', ...toolCall } } })
      const { outcome } = await ask('session/request_permission', { sessionId, toolCall, options: OPTIONS })
      appendFileSync(log, JSON.stringify({ toolCallId: toolCall.toolCallId, outcome }) + '\n')
    }
  } else if (shot) {
    const result = await callTool('preview_screenshot', JSON.parse(shot[1]))
    const image = result.content.find((item) => item.type === 'image')
    const png = Buffer.from(image ? image.data : '', 'base64')
    const size = png.length > 24 ? { width: png.readUInt32BE(16), height: png.readUInt32BE(20) } : null
    say(sessionId, JSON.stringify(size))
  } else {
    say(sessionId, 'OK')
  }
  return { stopReason: 'end_turn' }
}

const handle = (message) => {
  const { id, method, params } = message
  if (method === undefined) {
    const request = pending.get(id)
    if (!request) return
    pending.delete(id)
    if (message.error) request.reject(new Error(message.error.message))
    else request.resolve(message.result)
    return
  }
  if (id === undefined) return
  if (method === 'initialize') {
    const agentCapabilities = { mcpCapabilities: { http: true } }
    return write({ id, result: { protocolVersion: 1, agentCapabilities, authMethods: [] } })
  }
  if (method === 'session/new') {
    mcp = (params.mcpServers || []).find((server) => server.url) || null
    return write({ id, result: { sessionId: 'session-' + process.pid, configOptions: configOptions() } })
  }
  if (method === 'session/set_config_option') {
    state[params.configId] = params.value
    return write({ id, result: { configOptions: configOptions() } })
  }
  if (method === 'session/prompt') {
    prompt(params).then(
      (result) => write({ id, result }),
      (error) => write({ id, error: { code: -32603, message: error.message } }),
    )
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

interface Outcome {
  toolCallId: string
  outcome: { outcome: string; optionId?: string }
}

/**
 * Adds the stand-in to agents.json, waits for Gui to list it, selects it once the project is
 * open, and waits for its models. Returns how it was answered so far.
 */
async function useStandIn(session: GuiSession) {
  const { base, userData } = session.fixture
  const log = join(base, 'shortcut-answers.ndjson')
  const script = join(base, 'shortcuts-agent.cjs')
  writeFileSync(script, AGENT_SCRIPT)
  const agents = {
    Shortcuts: {
      command: electronExecutable(),
      args: [script, log],
      env: { ELECTRON_RUN_AS_NODE: '1' },
    },
  }
  writeFileSync(join(userData, 'agents.json'), JSON.stringify(agents))
  await session.chrome.evaluate(() => window.gui.checkAgents())
  const listed = async () => (await session.state()).agents.some((agent) => agent.id === AGENT)
  await waitFor(listed, 'the stand-in agent to be listed')
  await waitFor(async () => (await session.state()).project !== null, 'the project to open')
  await session.chrome.evaluate((id) => window.gui.setAgent(id), AGENT)
  await waitFor(
    async () => (await session.chatSnapshot()).meta.models?.model.id === 'llm',
    "the stand-in's models",
  )
  return (): Outcome[] => {
    if (!existsSync(log)) return []
    return readFileSync(log, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Outcome)
  }
}

/** Sends `text` and returns what the stand-in answered once its turn ended. */
async function ask(session: GuiSession, text: string) {
  const index = (await session.chatSnapshot()).turns.length
  expect(await session.chat.evaluate((message) => window.gui.send(message), text)).toBe(true)
  const { turn } = await session.waitForTurn(index)
  expect(turn.status, turn.error ?? '').toBe('done')
  return turn.items.flatMap((item) => (item.kind === 'text' ? [item.text] : [])).join('')
}

type PermissionCard = Extract<TurnItem, { kind: 'permission' }>

/**
 * Waits for the unanswered card asking about `toolCallId`'s step, in the last turn, and for
 * the chat panel to show it: its keys answer only a card the panel has.
 */
async function waitingCard(session: GuiSession, title: string) {
  const waiting = await waitFor(async () => {
    const turn = (await session.chatSnapshot()).turns.at(-1)
    const card = turn?.items.find(
      (item): item is PermissionCard =>
        item.kind === 'permission' && item.title === title && item.resolved === null,
    )
    return turn && card ? { turnId: turn.id, card } : null
  }, `a card for "${title}"`)
  await expect(session.chat.getByRole('region', { name: 'Run a command?' })).toContainText(title)
  return waiting
}

/** Waits for the stand-in to have been answered `count` times, and returns the answers. */
function answered(outcomes: () => Outcome[], count: number) {
  return waitFor(() => {
    const all = outcomes()
    return all.length >= count ? all : null
  }, `${count} answers`)
}

test('every shortcut in the registry is in the app menu, and ⌘/ lists them all', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  await session.app.evaluate(setContentSize, WINDOW)
  const entries = await session.app.evaluate(menuEntries)

  // Each shortcut's item, with its keys; its other keys on hidden items that still work. (A
  // page's own key, like the terminal's ⌘K, has none.) A show-or-hide key's item says which it
  // will do: one of its two labels shows.
  for (const shortcut of allShortcuts()) {
    if (shortcut.menu === null) {
      expect(entries.filter((entry) => entry.label === shortcut.label)).toEqual([])
      continue
    }
    // A key per place (⌘1 to ⌘9): an item each, all hidden, all working.
    if (shortcut.places) {
      for (const { accelerator } of placeKeys(shortcut.id)) {
        expect(
          entries.find((entry) => entry.accelerator === accelerator),
          `${shortcut.id} on ${accelerator}`,
        ).toMatchObject({ visible: false, worksHidden: true, menu: 'Window' })
      }
      continue
    }
    const labels = shortcut.menuLabels
      ? [shortcut.menuLabels.show, shortcut.menuLabels.hide]
      : [shortcut.label]
    const shown = entries.filter(
      (entry) => labels.includes(entry.label) && entry.visible && entry.accelerator !== null,
    )
    expect(
      shown.map((entry) => entry.accelerator),
      shortcut.id,
    ).toEqual([shortcut.accelerator])
    for (const keys of shortcut.alternates ?? []) {
      const hidden = entries.find(
        (entry) => entry.label === shortcut.label && entry.accelerator === keys,
      )
      expect(hidden, `${shortcut.id} on ${keys}`).toMatchObject({
        visible: false,
        worksHidden: true,
      })
    }
  }
  // No two items share keys that work. (Show Chat and Hide Chat share ⌘B, but only the one
  // showing answers it.)
  const keys = entries.flatMap((entry) =>
    entry.accelerator && (entry.visible || entry.worksHidden) ? entry.accelerator : [],
  )
  expect(keys.filter((key, i) => keys.indexOf(key) !== i)).toEqual([])
  // The Help menu is macOS's (with its search field), and has the sheet.
  expect(entries.find((entry) => entry.label === 'Help' && entry.menu === '')?.role).toBe('help')
  expect(entries.find((entry) => entry.label === 'Keyboard Shortcuts')?.menu).toBe('Help')

  // What a test does in main waits until Gui's own code is done (helpers/in-turn.ts). Asked in the
  // middle of some, as Playwright does by itself, it would answer true.
  await session.app.evaluate(() => {
    const store = globalThis as HalfwayStore
    store.guiHalfway = false
    store.guiHalfwayTimer = setInterval(() => {
      store.guiHalfway = true
      const until = performance.now() + 20
      while (performance.now() < until);
      store.guiHalfway = false
    }, 25)
  })
  for (let i = 0; i < 20; i++) {
    await sleep(10)
    expect(await session.app.evaluate(() => (globalThis as HalfwayStore).guiHalfway)).toBe(false)
  }
  await session.app.evaluate(() => clearInterval((globalThis as HalfwayStore).guiHalfwayTimer))

  // Help → Keyboard Shortcuts: a modal sheet over the window, with every shortcut by group.
  await clickMenu(session, 'Keyboard Shortcuts')
  const sheet = session.chrome.getByRole('dialog', { name: 'Keyboard shortcuts' })
  await expect(sheet).toBeVisible()
  // The preview and chat are views over the chrome: they step aside while it's open.
  await waitFor(async () => {
    const layout = await session.app.evaluate(views)
    return layout && !layout.preview.visible && !layout.chat?.visible
  }, 'the preview and chat hidden under the sheet')
  const headings = sheet.getByRole('heading', { level: 3 })
  await expect(headings).toHaveText(SHORTCUT_GROUPS.map((group) => group.name))
  const rows = sheet.getByRole('listitem')
  await expect(rows).toHaveCount(allShortcuts().length)
  for (const shortcut of allShortcuts()) {
    const description = session.chrome.getByText(shortcut.description, { exact: true })
    const row = rows.filter({ has: description })
    await expect(row, shortcut.id).toHaveCount(1)
    await expect(row.locator('kbd kbd').first()).toHaveText(
      acceleratorKeys(shortcut.accelerator)[0] ?? '',
    )
    await expect(row).toContainText(acceleratorKeys(shortcut.accelerator).join(''))
    for (const keys of shortcut.alternates ?? []) {
      await expect(row).toContainText(`or${acceleratorKeys(keys).join('')}`)
    }
    // One row for a key per place: ⌘1 – ⌘8 or ⌘9.
    if (shortcut.places) {
      const { through, last } = shortcut.places
      await expect(row).toContainText(
        `–${acceleratorKeys(through).join('')}or${acceleratorKeys(last).join('')}`,
      )
    }
  }
  await session.shot('shortcuts-light')
  // Its body scrolls, under its header, when the window's too short for it.
  const overflow = await sheet.evaluate((dialog) => ({
    fits: dialog.getBoundingClientRect().bottom <= window.innerHeight,
    scrolls: [...dialog.children].some((child) => child.scrollHeight > child.clientHeight),
    // Its scrolling body has the keyboard, so the arrow keys scroll it.
    focused: [...dialog.children].some(
      (child) => child === document.activeElement && child.scrollHeight > child.clientHeight,
    ),
  }))
  expect(overflow).toEqual({ fits: true, scrolls: true, focused: true })
  // The arrow keys scroll it, under its title.
  await session.chrome.keyboard.press('End')
  await waitFor(
    () => sheet.evaluate((dialog) => [...dialog.children].some((child) => child.scrollTop > 0)),
    'the sheet to scroll',
  )
  await expect(sheet.getByRole('heading', { name: 'Keyboard shortcuts' })).toBeInViewport()
  await expect(sheet.getByText(shortcut('nextTab').description, { exact: true })).toBeInViewport()
  await session.shot('shortcuts-light-scrolled')
  await session.chrome.keyboard.press('Home')

  // Dark: the tokens switch with the appearance.
  await session.chrome.emulateMedia({ colorScheme: 'dark' })
  const background = await sheet.evaluate((dialog) => getComputedStyle(dialog).backgroundColor)
  expect(background).toBe('rgb(47, 47, 52)')
  await session.shot('shortcuts-dark')
  await session.chrome.emulateMedia({ colorScheme: 'light' })

  // Esc closes it, and the preview and chat come back.
  await session.chrome.keyboard.press('Escape')
  await expect(sheet).toHaveCount(0)
  expect((await session.state()).shortcutsOpen).toBe(false)
  await waitFor(async () => {
    const layout = await session.app.evaluate(views)
    return layout?.preview.visible && layout.chat?.visible
  }, 'the preview and chat back')
  // ⌘/ again closes it too.
  await clickMenu(session, 'Keyboard Shortcuts')
  await expect(sheet).toBeVisible()
  await clickMenu(session, 'Keyboard Shortcuts')
  await expect(sheet).toHaveCount(0)

  // Controls name their shortcut, from the same registry.
  const toolbar = session.chrome.getByRole('banner')
  const controls: [string, ShortcutId][] = [
    ['Reload preview', 'reload'],
    ['Screenshot', 'screenshot'],
    // The chat shows, so its button offers to hide it.
    ['Hide chat', 'toggleChat'],
  ]
  for (const [name, id] of controls) {
    const control = toolbar.getByRole('button', { name, exact: true })
    await expect(control).toHaveAttribute('title', `${name} (${shortcutText(id)})`)
    await expect(control).toHaveAttribute('aria-keyshortcuts', ariaShortcut(id))
  }
  await expect(toolbar.getByLabel('App address')).toHaveAttribute(
    'aria-keyshortcuts',
    'Shift+Meta+L',
  )
  const newChat = session.chat.getByRole('button', { name: 'New chat', exact: true })
  await expect(newChat).toHaveAttribute('aria-keyshortcuts', 'Shift+Meta+K')
  // Send is the message box's own ↩ (a page key, so no menu item), named on its button once
  // there's something to send; until then its tooltip says why it's off.
  const send = session.chat.getByRole('button', { name: 'Send', exact: true })
  await expect(send).toHaveAttribute('title', 'Write a message first')
  await expect(send).toHaveAttribute('aria-keyshortcuts', 'Enter')
  const message = session.chat.getByRole('textbox', { name: /^Message / })
  await message.fill('A draft')
  await expect(send).toHaveAttribute('title', `Send (${shortcutText('send')})`)
  await expect(send).toHaveAttribute('aria-keyshortcuts', 'Enter')
  await message.fill('')

  // Design Mode is ⌘D, shown in the menu and tooltips; ⇧⌘C still works, as a hidden item.
  const select = entries.filter((entry) => entry.label === 'Design Mode')
  expect(select.map(({ accelerator, visible }) => ({ accelerator, visible }))).toEqual([
    { accelerator: 'CmdOrCtrl+D', visible: true },
    { accelerator: 'Shift+CmdOrCtrl+C', visible: false },
  ])
  const selectToggle = toolbar.getByRole('button', { name: 'Design mode', exact: true })
  await expect(selectToggle).toHaveAttribute('title', 'Design mode (⌘D)')
  await expect(selectToggle).toHaveAttribute('aria-keyshortcuts', 'Meta+D Shift+Meta+C')
  // ⌘D is the app's even in a text field: nothing there uses it, so it goes on to the menu
  // (and ⇧⌘D, Dock Chat, is another key; the menu check above found no key used twice).
  const passesThrough = async (field: Locator, page: Page) => {
    await field.fill('keep this')
    await page.evaluate(() => {
      const record = (event: KeyboardEvent) => {
        Object.assign(window, { guiPrevented: event.defaultPrevented })
      }
      window.addEventListener('keydown', record, { once: true })
    })
    await field.press('ControlOrMeta+d')
    await expect
      .poll(() =>
        field.evaluate((el) => (el instanceof HTMLInputElement ? el.value : el.textContent)),
      )
      .toBe('keep this')
    expect(
      await page.evaluate(() => (window as unknown as { guiPrevented?: boolean }).guiPrevented),
    ).toBe(false)
    await field.fill('')
  }
  await passesThrough(toolbar.getByLabel('App address'), session.chrome)
  await session.chrome.keyboard.press('Escape')
  await passesThrough(session.chat.getByRole('textbox', { name: /^Message / }), session.chat)
})

test('with a sheet open, ⌘D, ⌘\\, ⇧⌘M and F6 leave it the keyboard, so Esc closes it', async ({
  launch,
}) => {
  test.skip(takesFocus, TAKES_FOCUS)
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  await session.bringToFront()
  const sheets = [
    ['Keyboard shortcuts', () => clickMenu(session, 'Keyboard Shortcuts')],
    ['Custom size', () => session.chrome.evaluate(() => window.gui.setViewportSheetOpen(true))],
  ] as const
  const focused = () =>
    session.app.evaluate(({ webContents }) => {
      const wc = webContents.getAllWebContents().find((each) => each.isFocused())
      return wc?.getURL().split('/').pop() ?? null
    })
  for (const [name, open] of sheets) {
    const sheet = session.chrome.getByRole('dialog', { name })
    for (const item of ['Design Mode', 'Focus Mode', 'Choose Model…', 'Focus Next Pane']) {
      await open()
      await expect(sheet).toBeVisible()
      await waitFor(async () => (await focused()) === 'index.html', 'the sheet to be focused')
      await clickMenu(session, item)
      await sleep(300)
      expect(await focused(), `${item} under ${name}`).toBe('index.html')
      expect((await session.state()).preview.selecting).toBe(false)
      await session.app.evaluate(({ webContents }) => {
        const wc = webContents.getAllWebContents().find((each) => each.isFocused())
        for (const type of ['keyDown', 'keyUp'] as const)
          wc?.sendInputEvent({ type, keyCode: 'Escape' })
      })
      await expect(sheet).toHaveCount(0)
      await session.chrome.evaluate(() => window.gui.setFocusMode(false))
    }
  }
})

// On a Mac the new tab's chat took the keyboard as it loaded, out of sight.
test('after New Tab, Tab reaches the start screen, and the chat of the project opened next is typed in', async ({
  launch,
}) => {
  test.skip(takesFocus, TAKES_FOCUS)
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  await session.bringToFront()
  const focused = () =>
    session.app.evaluate(({ webContents }) => {
      const wc = webContents.getAllWebContents().find((each) => each.isFocused())
      return wc?.getURL().split('/').pop() ?? null
    })
  await clickMenu(session, 'New Tab')
  // Its chat's page has loaded, and had the keyboard, by then.
  await sleep(2000)
  expect(await focused()).toBe('index.html')
  await session.app.evaluate(({ webContents }) => {
    const wc = webContents.getAllWebContents().find((each) => each.isFocused())
    for (const type of ['keyDown', 'keyUp'] as const) wc?.sendInputEvent({ type, keyCode: 'Tab' })
  })
  await expect
    .poll(() => session.chrome.evaluate(() => document.activeElement?.tagName))
    .toBe('BUTTON')

  const folder = mkdtempSync(join(tmpdir(), 'gui-e2e-next-'))
  try {
    await session.app.evaluate(({ app }, folder) => {
      app.emit('open-file', { preventDefault: () => undefined }, folder)
    }, folder)
    await waitFor(async () => (await focused()) === 'chat.html', 'the chat to be focused')
    await waitFor(
      () =>
        session.app.evaluate(({ webContents }) =>
          webContents
            .getAllWebContents()
            .find((each) => each.isFocused())
            ?.executeJavaScript(`!!document.activeElement?.closest('[data-composer]')`),
        ),
      'its message box to be focused',
    )
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
})

test('⇧⌘L focuses the address, ⇧⌘R reloads around the cache, ⇧⌘S opens the screenshot menu', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  const { preview } = await session.waitForPreview()
  await session.app.evaluate(setContentSize, WINDOW)

  // View → Focus Address Bar: the field, its address selected, ready to type over.
  await session.chat.getByRole('textbox').focus()
  await clickMenu(session, 'Focus Address Bar')
  const address = session.chrome.getByLabel('App address')
  await expect(address).toBeFocused()
  const selection = await address.evaluate((field: HTMLInputElement) => ({
    start: field.selectionStart,
    end: field.selectionEnd,
    length: field.value.length,
  }))
  expect(selection).toEqual({ start: 0, end: preview.url?.length ?? 0, length: selection.end })
  await session.chrome.keyboard.press('Escape')

  // View → Hard Reload Preview: the page comes back without the cache; Reload revalidates.
  // The headers Chromium sends, read over the preview's DevTools session (the cache adds
  // them after anything Electron's webRequest sees).
  await session.app.evaluate(async ({ webContents }) => {
    const wc = webContents.getAllWebContents().find((w) => /^https?:\/\//.test(w.getURL()))
    if (!wc) throw new Error('No preview')
    const store = globalThis as unknown as CacheStore
    store.guiDocuments = []
    store.guiSent = {}
    wc.debugger.on('message', (_event, method, params) => {
      if (method === 'Network.requestWillBeSent' && params.type === 'Document') {
        store.guiDocuments?.push(params.requestId)
      } else if (method === 'Network.requestWillBeSentExtraInfo') {
        const headers = params.headers as Record<string, string>
        const name = Object.keys(headers).find((key) => key.toLowerCase() === 'cache-control')
        if (store.guiSent) store.guiSent[params.requestId] = name ? (headers[name] ?? '') : ''
      }
    })
    if (!wc.debugger.isAttached()) wc.debugger.attach('1.3')
    await wc.debugger.sendCommand('Network.enable')
  })
  const page = await session.previewPage()
  const reloaded = async (label: string) => {
    await page.evaluate(() => Object.assign(window, { guiMarker: true }))
    await clickMenu(session, label)
    await waitFor(
      () => page.evaluate(() => !('guiMarker' in window)).catch(() => false),
      `${label} to reload the page`,
    )
  }
  await reloaded('Hard Reload Preview')
  await reloaded('Reload Preview')
  const cacheControl = await session.app.evaluate(() => {
    const { guiDocuments = [], guiSent = {} } = globalThis as unknown as CacheStore
    return guiDocuments.map((id) => guiSent[id] ?? null)
  })
  expect(cacheControl).toEqual(['no-cache', 'max-age=0'])

  // View → Screenshot…: the toolbar's menu, under its button (answered here: no test can
  // click a native menu). Choosing Copy shows the button's check.
  await session.app.evaluate(({ Menu, clipboard }) => {
    const store = globalThis as unknown as { guiPopups?: { x?: number; y?: number }[] }
    store.guiPopups = []
    clipboard.write = async () => undefined
    const build = Menu.buildFromTemplate.bind(Menu)
    Menu.buildFromTemplate = (template) => {
      const menu = build(template)
      if (!menu.items.some((item) => item.label === 'Copy Screenshot')) return menu
      menu.popup = (options) => {
        store.guiPopups?.push({ x: options?.x, y: options?.y })
        menu.items.find((item) => item.label === 'Copy Screenshot')?.click()
        options?.callback?.()
      }
      return menu
    }
  })
  await clickMenu(session, 'Screenshot…')
  const button = session.chrome.getByRole('banner').getByRole('button', { name: 'Screenshot' })
  await expect(button).toHaveAttribute('title', 'Copied')
  const box = await button.boundingBox()
  if (!box) throw new Error('The screenshot button has no box')
  const popups = await session.app.evaluate(
    () => (globalThis as unknown as { guiPopups?: { x?: number; y?: number }[] }).guiPopups,
  )
  expect(popups).toEqual([{ x: Math.round(box.x), y: Math.round(box.y + box.height + 4) }])
})

test('⌘B hides the chat from the message box, once however long it is held', async ({ launch }) => {
  const session = await launch({ fixture: 'vite', prefs: { chatSidebar: true } })
  await session.waitForPreview()
  const { chat } = session
  const box = chat.getByRole('textbox', { name: /^Message / })
  const shown = async () => (await session.state()).chatVisible
  // Left alone, the page on Windows and Linux makes the text bold.
  await box.evaluate(() => {
    const store = window as unknown as { missed: number }
    store.missed = 0
    window.addEventListener('keydown', (event) => {
      if ((event.metaKey || event.ctrlKey) && event.key === 'b' && !event.defaultPrevented)
        store.missed++
    })
  })
  await box.pressSequentially('Make it blue')
  await chat.keyboard.down('ControlOrMeta')
  for (let i = 0; i < 4; i++) await chat.keyboard.down('b')
  await chat.keyboard.up('b')
  await chat.keyboard.up('ControlOrMeta')
  await expect.poll(shown).toBe(false)
  await session.chrome.evaluate(() => window.gui.toggleChat())
  await expect.poll(shown).toBe(true)
  await expect(box).toHaveText('Make it blue')
  await expect(box.locator('b, strong')).toHaveCount(0)
  expect(await box.evaluate(() => (window as unknown as { missed: number }).missed)).toBe(0)
})

test('⇧⌘M shows the chat and opens the model picker, searching', async ({ launch }) => {
  const session = await launch({ fixture: 'vite' })
  await useStandIn(session)
  await session.app.evaluate(setContentSize, WINDOW)
  const { chat } = session
  const picker = chat.getByRole('dialog', { name: 'Choose a model' })
  const search = picker.getByRole('combobox', { name: 'Search all models' })

  // From a hidden chat: it shows, the picker opens, and typing searches.
  await session.chrome.evaluate(() => window.gui.toggleChat())
  await waitFor(async () => !(await session.state()).chatVisible, 'the chat to hide')
  await clickMenu(session, 'Choose Model…')
  await waitFor(async () => (await session.state()).chatVisible, 'the chat to show')
  await expect(picker).toBeVisible()
  await expect(search).toBeFocused()
  await chat.keyboard.type('orb')
  await expect(picker.getByRole('option')).toHaveText(['Orbit'])
  await chat.keyboard.press('Escape')
  await expect(picker).toHaveCount(0)

  // From the message being written, it goes back there.
  await chat.keyboard.type('Make it')
  await clickMenu(session, 'Choose Model…')
  await expect(search).toBeFocused()
  await chat.keyboard.type('orb')
  await chat.keyboard.press('Enter')
  await expect(picker).toHaveCount(0)
  await chat.keyboard.type(' blue')
  await expect(chat.locator('[data-composer]')).toHaveText('Make it blue')

  const button = chat.getByRole('button', { name: /^Model: / })
  await expect(button).toHaveAttribute('aria-keyshortcuts', 'Shift+Meta+M')
})

test('⌘↩ and ⌘⌫ answer the waiting card once, never with Always, and not under the PR sheet', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.declineConsentDialogs()
  const outcomes = await useStandIn(session)
  await session.app.evaluate(setContentSize, WINDOW)
  const { chat } = session
  // Ask: every request waits for the user.
  await chat.evaluate(() => window.gui.setAutoApprove(false))
  await waitFor(async () => !(await session.chatSnapshot()).meta.autoApprove, 'Ask mode')
  const composer = chat.getByRole('textbox', { name: /^Message / })
  const keys = async () => ({
    allow: (await session.app.evaluate(menuItem, 'allow'))?.enabled,
    dontAllow: (await session.app.evaluate(menuItem, 'dont-allow'))?.enabled,
  })

  // No card: Agent → Allow and Don't Allow are off, and their keys do nothing.
  expect(await keys()).toEqual({ allow: false, dontAllow: false })
  await clickMenu(session, 'Allow')
  await composer.focus()
  await chat.keyboard.press('ControlOrMeta+Backspace')
  expect((await session.chatSnapshot()).turns).toHaveLength(0)

  expect(await chat.evaluate(() => window.gui.send('ASK 4'))).toBe(true)
  const first = await waitingCard(session, 'npm run step-1')
  await waitFor(async () => (await keys()).allow && (await keys()).dontAllow, 'Allow on')
  // The card shows its keys; the agent's Always allow isn't on it.
  const card = chat.getByRole('region', { name: 'Run a command?' })
  const allow = card.getByRole('button', { name: /^Allow/ })
  await expect(allow).toHaveAttribute('aria-keyshortcuts', 'Meta+Enter')
  await expect(allow).toContainText('⌘↩')
  await expect(card.getByRole('button', { name: /^Don’t allow/ })).toContainText('⌘⌫')
  await expect(card.getByRole('button', { name: /^Always allow/ })).toHaveCount(0)
  await session.shot('permission-keys')

  // Agent → Allow: its Allow, not Always allow.
  await clickMenu(session, 'Allow')
  expect((await answered(outcomes, 1))[0]).toEqual({
    toolCallId: 'run-1',
    outcome: { outcome: 'selected', optionId: 'allow' },
  })
  const answeredFirst = (await session.chatSnapshot()).turns[0]?.items.find(
    (item) => item.id === first.card.id,
  )
  expect(answeredFirst).toMatchObject({ resolved: 'allow' })

  // ⌘⌫ in the composer with text deletes it; empty, it answers Don’t allow.
  await waitingCard(session, 'npm run step-2')
  await composer.fill('scratch that')
  await composer.press('ControlOrMeta+Backspace')
  await expect(composer).toHaveText('')
  await sleep(300)
  expect(outcomes()).toHaveLength(1)
  await composer.press('ControlOrMeta+Backspace')
  expect((await answered(outcomes, 2))[1]?.outcome).toEqual({
    outcome: 'selected',
    optionId: 'reject',
  })

  // ⌘↩ with a draft answers Allow, and the draft stays unsent.
  await waitingCard(session, 'npm run step-3')
  await composer.fill('next, the header')
  await composer.press('ControlOrMeta+Enter')
  expect((await answered(outcomes, 3))[2]?.outcome.optionId).toBe('allow')
  await expect(composer).toHaveText('next, the header')
  expect((await session.chatSnapshot()).meta.queue).toEqual([])

  // Agent → Don't Allow, from the menu (or the key outside the chat).
  await waitingCard(session, 'npm run step-4')
  await clickMenu(session, 'Don’t Allow')
  expect((await answered(outcomes, 4))[3]?.outcome.optionId).toBe('reject')
  await session.waitForTurn(0)
  await waitFor(async () => !(await keys()).allow, 'Allow off again')
  expect(outcomes()).toHaveLength(4)
})

// Held, a key comes again and again: Playwright marks each `down` after the first as a repeat.
test('a held key answers nothing by itself, nor does emptying the message box with ⌘ down', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.declineConsentDialogs()
  const outcomes = await useStandIn(session)
  await session.app.evaluate(setContentSize, WINDOW)
  const { chat } = session
  await chat.evaluate(() => window.gui.setAutoApprove(false))
  await waitFor(async () => !(await session.chatSnapshot()).meta.autoApprove, 'Ask mode')
  const composer = chat.getByRole('textbox', { name: /^Message / })
  const hold = async (key: string, times: number) => {
    for (let n = 0; n < times; n++) {
      await chat.keyboard.down(key)
      await sleep(40)
    }
    await chat.keyboard.up(key)
  }
  expect(await chat.evaluate(() => window.gui.send('ASK 3'))).toBe(true)
  await waitingCard(session, 'npm run step-1')

  // Held until the box is empty, and on.
  await composer.click()
  await chat.keyboard.type('then fix the header')
  await chat.keyboard.down('ControlOrMeta')
  await hold('Backspace', 12)
  await expect(composer).toHaveText('')
  // Pressed once too often, ⌘ still down.
  await chat.keyboard.press('Backspace')
  await sleep(300)
  await chat.keyboard.up('ControlOrMeta')
  expect(outcomes()).toEqual([])

  // Pressed anew, it answers the card, and held on, only that one.
  await chat.keyboard.down('ControlOrMeta')
  await hold('Backspace', 15)
  await waitingCard(session, 'npm run step-2')
  await hold('Enter', 15)
  await waitingCard(session, 'npm run step-3')
  await chat.keyboard.up('ControlOrMeta')
  expect(outcomes().map(({ outcome }) => outcome.optionId)).toEqual(['reject', 'allow'])

  // A draft isn't sent by the key that answered: ⌘↩, or Return on the card's own button.
  await composer.fill('next, the footer')
  await chat.getByRole('button', { name: /^Allow/ }).focus()
  await hold('Enter', 10)
  expect((await answered(outcomes, 3))[2]?.outcome.optionId).toBe('allow')
  await session.waitForTurn(0)
  await expect(composer).toHaveText('next, the footer')
  expect((await session.chatSnapshot()).turns).toHaveLength(1)
})

test('in a terminal, ⌘D and ⌘↩ go on to the app, and ⌘⌫ deletes the line, never answering', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite', env: SHELL })
  await session.declineConsentDialogs()
  const outcomes = await useStandIn(session)
  await session.app.evaluate(setContentSize, WINDOW)
  await session.chat.evaluate(() => window.gui.setAutoApprove(false))
  await waitFor(async () => !(await session.chatSnapshot()).meta.autoApprove, 'Ask mode')
  expect(await session.chat.evaluate(() => window.gui.send('ASK 1'))).toBe(true)
  await waitingCard(session, 'npm run step-1')

  // View → Show Terminal: a terminal, with the keyboard in it.
  await clickMenu(session, 'Show Terminal')
  const { drawer } = await waitFor(async () => {
    const state = await session.state()
    return state.drawer.terminals.length === 1 ? state : null
  }, 'a terminal')
  const id = drawer.terminals[0]?.id
  if (!id) throw new Error('No terminal')
  await waitFor(() => terminalFocused(session.chrome), 'the keyboard in the terminal')
  const output = () =>
    session.chrome.evaluate(async (terminal) => (await window.gui.getTerminal(terminal)).data, id)
  await session.chrome.keyboard.type(' echo ready-$((1+1))')
  await session.chrome.keyboard.press('Enter')
  await waitFor(async () => /ready-2/.test(await output()), 'the shell')

  // Which ⌘ keys the page handled: those it did never reach the app menu.
  await session.chrome.evaluate(() => {
    const keys: { key: string; handled: boolean }[] = []
    Object.assign(window, { guiKeys: keys })
    window.addEventListener('keydown', (event) => {
      if (event.metaKey && event.key !== 'Meta') {
        keys.push({ key: event.key, handled: event.defaultPrevented })
      }
    })
  })
  // A line typed, then ⌘D (Design Mode), ⌘↩ (Allow) and ⌘⌫ (here, the line).
  await session.chrome.keyboard.type(' echo stray-$((3+4))')
  await session.chrome.keyboard.press('ControlOrMeta+d')
  await session.chrome.keyboard.press('ControlOrMeta+Enter')
  await session.chrome.keyboard.press('ControlOrMeta+Backspace')
  const keys = await session.chrome.evaluate(
    () => (window as unknown as { guiKeys: { key: string; handled: boolean }[] }).guiKeys,
  )
  expect(keys).toEqual([
    { key: 'd', handled: false },
    { key: 'Enter', handled: false },
    { key: 'Backspace', handled: true },
  ])
  // ⌘↩ wasn't a Return for the shell, and ⌘⌫ deleted the line: only this runs.
  await session.chrome.keyboard.type(' echo kept-$((5+6))')
  await session.chrome.keyboard.press('Enter')
  await waitFor(async () => /kept-11/.test(await output()), 'the next command')
  expect(await output()).not.toMatch(/stray-7/)
  expect(outcomes()).toEqual([])

  // The card waits for its answer; the app's ⌘↩, Agent → Allow, gives it.
  await clickMenu(session, 'Allow')
  expect((await answered(outcomes, 1))[0]?.outcome.optionId).toBe('allow')
})

/** Runs the app menu's item on `accelerator`, shown or hidden, as pressing its keys does. */
function pressAccelerator(session: GuiSession, accelerator: string) {
  return session.app.evaluate(({ Menu }, keys) => {
    const find = (items: Electron.MenuItem[]): Electron.MenuItem | undefined => {
      for (const item of items) {
        const works =
          item.visible ||
          (item as { acceleratorWorksWhenHidden?: boolean }).acceleratorWorksWhenHidden
        if (item.accelerator === keys && works) return item
        const inner = item.submenu && find(item.submenu.items)
        if (inner) return inner
      }
      return undefined
    }
    const item = find(Menu.getApplicationMenu()?.items ?? [])
    if (!item) throw new Error(`No menu item on ${keys}`)
    item.click()
  }, accelerator)
}

/**
 * Presses each of `keys` in `page` and says which the page took: one it didn't take goes on to
 * the app menu, as Electron sends it every key a page leaves alone. Heard as it starts (a
 * terminal stops the keys it types) and read once it's done.
 */
async function keysTaken(page: Page, keys: string[]): Promise<boolean[]> {
  await page.evaluate(() => {
    const taken: boolean[] = []
    Object.assign(window, { guiTaken: taken })
    window.addEventListener(
      'keydown',
      (event) => {
        if (event.code.startsWith('Digit')) setTimeout(() => taken.push(event.defaultPrevented))
      },
      true,
    )
  })
  for (const key of keys) await page.keyboard.press(key)
  return page.evaluate(
    () =>
      new Promise<boolean[]>((done) =>
        setTimeout(() => done((window as unknown as { guiTaken: boolean[] }).guiTaken)),
      ),
  )
}

test('⌘1 to ⌘8 show a tab by its place and ⌘9 the last, from any page; ⌃1 to ⌃4 the sizes', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite', env: SHELL })
  await session.waitForPreview()
  await session.app.evaluate(setContentSize, WINDOW)
  const project = (await session.state()).activeTab
  // Two more tabs: three in all, the last one showing.
  await session.chrome.evaluate(() => window.gui.newTab())
  await session.chrome.evaluate(() => window.gui.newTab())
  const tabs = await waitFor(async () => {
    const state = await session.state()
    return state.tabs.length === 3 ? state.tabs.map((tab) => tab.id) : null
  }, 'three tabs')
  const showing = (id: string | undefined, what: string) =>
    waitFor(async () => (await session.state()).activeTab === id, what)
  await showing(tabs[2], 'the new tab')
  expect(tabs[0]).toBe(project)

  // ⌘1 the first, ⌘3 the third, ⌘9 the last.
  await pressAccelerator(session, 'CmdOrCtrl+1')
  await showing(tabs[0], '⌘1: the first tab')
  await pressAccelerator(session, 'CmdOrCtrl+3')
  await showing(tabs[2], '⌘3: the third tab')
  await pressAccelerator(session, 'CmdOrCtrl+2')
  await showing(tabs[1], '⌘2: the second tab')
  await pressAccelerator(session, 'CmdOrCtrl+9')
  await showing(tabs[2], '⌘9: the last tab')
  // A number past the last tab does nothing.
  await pressAccelerator(session, 'CmdOrCtrl+1')
  await showing(tabs[0], '⌘1 again')
  await pressAccelerator(session, 'CmdOrCtrl+5')
  await sleep(300)
  expect((await session.state()).activeTab).toBe(tabs[0])

  // ⌃1 to ⌃4 the device sizes (Alt+1 to Alt+4 off a Mac), now that ⌘1 to ⌘4 are the tabs', and
  // ⌃5 the one showing on its side.
  const mac = process.platform === 'darwin'
  const device = mac ? 'Ctrl' : 'Alt'
  for (const [key, id] of [
    ['2', 'laptop'],
    ['3', 'tablet'],
    ['4', 'mobile'],
    ['5', 'mobile-rotated'],
    ['1', 'desktop'],
  ] as const) {
    await pressAccelerator(session, `${device}+${key}`)
    await waitFor(async () => (await session.state()).preview.viewport === id, `${id} on ${key}`)
  }

  // No page keeps the keys from the menu: the message box, the preview's page, a terminal
  // (which types every other ⌃ key). ⌘1 stands for all nine: the same keys reach the menu.
  // Except that on Linux a terminal types Alt+1 to Alt+4, for readline, tmux and irssi.
  await session.waitForPreview()
  const command = mac ? 'Meta' : 'Control'
  const sizeKey = mac ? 'Control' : 'Alt'
  const pressed = [`${command}+Digit1`, ...['1', '2', '3', '4'].map((d) => `${sizeKey}+Digit${d}`)]
  const untaken = pressed.map(() => false)
  const box = session.chat.getByRole('textbox')
  await box.focus()
  expect(await keysTaken(session.chat, pressed), 'the message box').toEqual(untaken)
  await expect(box).toHaveText('')
  const preview = await session.previewPage()
  await preview.locator('body').focus()
  expect(await keysTaken(preview, pressed), "the preview's page").toEqual(untaken)
  await clickMenu(session, 'Show Terminal')
  await waitFor(() => terminalFocused(session.chrome), 'the keyboard in the terminal')
  const inTerminal = pressed.map((_key, index) => !mac && index > 0)
  expect(await keysTaken(session.chrome, pressed), 'the terminal').toEqual(inTerminal)
})

test('the preview camera zooms with the menu and quiet address-bar pill, from 5% to 200%, per viewport', async ({
  launch,
}) => {
  // These assertions compare settled geometry; animated handoffs have separate motion specs.
  const session = await launch({ fixture: 'vite', reducedMotion: 'reduce' })
  await session.waitForPreview()
  await session.app.evaluate(setContentSize, WINDOW)
  // The fit is measured against the canvas: wait for the resized one to reach main first.
  await waitFor(async () => {
    const layout = await settledViews(session)
    return layout?.content.width === WINDOW.width ? layout : null
  }, 'the preview filling the resized window')
  await clickMenu(session, 'Laptop Viewport')
  const laptop = viewportSpec('laptop').size ?? { width: 0, height: 0 }
  const fitted = await waitFor(async () => {
    const { frame } = (await session.state()).preview
    const page = await session.app.evaluate(pageSize)
    return frame && page?.width === laptop.width ? frame : null
  }, 'the laptop frame')
  const fit = fitted.scale
  expect(fit).toBeLessThan(1)
  const banner = session.chrome.getByRole('banner')
  const percent = banner.getByRole('button', { name: /^Zoom \d+%, zoom to fit$/ })
  // At fit, the toolbar stays calm: no permanent zoom buttons, and the address-bar pill is hidden.
  await expect(percent).toBeHidden()
  await expect(banner.getByRole('button', { name: 'Zoom in' })).toHaveCount(0)
  await expect(banner.getByRole('button', { name: 'Zoom out' })).toHaveCount(0)

  // Zoom Out: each step is 1/1.25, down to 5%, and no further. The page keeps its CSS size.
  await clickMenu(session, 'Zoom Out')
  const out1 = fit / ZOOM_STEP
  await zoomIs(session, out1, `the frame at ${out1}`)
  await expect(percent).toHaveText(`${Math.round(out1 * 100)}%`)
  await expect.poll(() => session.app.evaluate(pageSize)).toEqual(laptop)
  await expect(frameLabel(session)).toHaveText(`Laptop · 1440 × 900 · ${Math.floor(out1 * 100)}%`)
  const small = await zoomedViews(session)
  expect(small.preview.width).toBe(Math.round(laptop.width * out1))
  for (let i = 0; i < 20; i++) await clickMenu(session, 'Zoom Out')
  await zoomIs(session, ZOOM_MIN, 'the frame at its smallest')
  await expect.poll(() => session.app.evaluate(pageSize)).toEqual(laptop)
  await expect(frameLabel(session)).toHaveText('Laptop · 1440 × 900 · 5%')
  const smallest = await zoomedViews(session)
  expect(smallest.preview.width).toBe(Math.round(laptop.width * ZOOM_MIN))

  // Zoom In: back up through fit, and on past it to 200%: drawn larger than the canvas, the
  // page still laid out at its device size.
  const steps = Math.ceil(Math.log(ZOOM_MAX / ZOOM_MIN) / Math.log(ZOOM_STEP))
  for (let i = 0; i < steps; i++) await clickMenu(session, 'Zoom In')
  await zoomIs(session, ZOOM_MAX, 'the frame at its largest')
  await clickMenu(session, 'Zoom In')
  await sleep(200)
  await zoomIs(session, ZOOM_MAX, 'the frame still at its largest')
  await expect.poll(() => session.app.evaluate(pageSize)).toEqual(laptop)
  const large = await zoomedViews(session)
  expect(large.preview.width).toBe(Math.round(laptop.width * ZOOM_MAX))
  await expect(frameLabel(session)).toHaveText('Laptop · 1440 × 900 · 200%')
  await expect(percent).toHaveText('200%')
  await session.shot('zoomed-frame-in')

  // Actual Size is 100%, centered: the frame is drawn at its CSS size.
  await clickMenu(session, 'Actual Size')
  await zoomIs(session, 1, 'the frame at 100%')
  await expect(frameLabel(session)).toHaveText('Laptop · 1440 × 900 · 100%')
  await expect(percent).toHaveText('100%')

  // Clicking the address-bar zoom pill fits it again and hides the pill.
  await percent.click()
  await zoomIs(session, fit, 'the frame fitting after the fit pill')
  await expect(percent).toBeHidden()
  await clickMenu(session, 'Zoom Out')
  const remembered = fit / ZOOM_STEP
  await zoomIs(session, remembered, 'the laptop zoomed out')

  // Desktop: the same camera. 100% fills the canvas with the pill hidden; zooming in magnifies
  // the page at the canvas's layout width, and the address bar's pill says how much.
  await clickMenu(session, 'Desktop Viewport')
  const before = await waitFor(async () => {
    const layout = await session.app.evaluate(views)
    const page = await session.app.evaluate(pageSize)
    return layout &&
      page &&
      layout.preview.width === layout.content.width &&
      Math.abs(page.width - layout.preview.width) <= 1
      ? { layout, page }
      : null
  }, 'the desktop at 100%')
  await zoomIs(session, 1, 'the desktop at 100%')
  await expect(percent).toBeHidden()
  for (let i = 0; i < 2; i++) await clickMenu(session, 'Zoom In')
  const zoom = ZOOM_STEP * ZOOM_STEP
  await zoomIs(session, zoom, `the page at ${zoom}`)
  expect((await session.state()).preview.frame).toBeNull()
  // The page lays out at the canvas's width still (no reflow); the view is drawn larger.
  const desktop = await waitFor(async () => {
    const layout = await session.app.evaluate(views)
    const page = await session.app.evaluate(pageSize)
    if (!layout || !page) return null
    return page.width === before.page.width &&
      Math.abs(layout.preview.width - Math.round(before.page.width * zoom)) <= 1
      ? { layout, page }
      : null
  }, 'the page magnified at the canvas width')
  expect(desktop.page.height).toBe(before.page.height)
  await expect(percent).toHaveText(`${Math.round(zoom * 100)}%`)
  await expect(banner.getByRole('button', { name: 'Viewport: Desktop', exact: true })).toBeVisible()
  await session.shot('zoomed-desktop')

  // Each viewport keeps its own camera.
  await clickMenu(session, 'Laptop Viewport')
  await zoomIs(session, remembered, 'the laptop as it was')
  await clickMenu(session, 'Desktop Viewport')
  await zoomIs(session, zoom, 'the desktop as it was')

  // Clicking the address-bar pill fits Desktop back to 100% and hides it; Zoom Out steps below.
  await percent.click()
  await zoomIs(session, 1, 'the page at 100%')
  await expect(percent).toBeHidden()
  await waitFor(async () => {
    const layout = await session.app.evaluate(views)
    const page = await session.app.evaluate(pageSize)
    return (
      layout &&
      page &&
      page.width === before.page.width &&
      layout.preview.width === before.page.width
    )
  }, 'the page filling the canvas again')
  await clickMenu(session, 'Zoom Out')
  await zoomIs(session, 1 / ZOOM_STEP, 'the page at 80%')
  await expect(percent).toHaveText('80%')
})

test('at any zoom a pick finds the element, and the agent sees the page at its CSS size', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite', reducedMotion: 'reduce' })
  await useStandIn(session)
  await session.waitForPreview()
  await session.app.evaluate(setContentSize, WINDOW)
  const dpr = await (await session.previewPage()).evaluate(() => devicePixelRatio)

  // Desktop in Design mode: Ctrl+wheel over the button zooms the preview's camera around the
  // pointer (the pick overlay hands it to main), so the button stays under the pointer as it
  // grows. The page keeps its layout width (the canvas's); the view is drawn larger and panned.
  const box = await counterBox(session)
  await session.startPicking()
  const overlay = await session.pickPage()
  const at = { x: box.x + box.width / 2, y: box.y + box.height / 2 }
  await overlay.mouse.move(at.x, at.y)
  await overlay.keyboard.down('Control')
  await overlay.mouse.wheel(0, -120)
  await overlay.mouse.wheel(0, -120)
  await overlay.keyboard.up('Control')
  const zoom = Math.exp(PINCH_DELTA_MAX * 0.01) ** 2
  await zoomIs(session, zoom, `the page zoomed around the pointer to ${zoom}`)
  const page = await waitFor(async () => {
    const layout = await session.app.evaluate(views)
    const size = await session.app.evaluate(pageSize)
    return layout && size && Math.abs(layout.preview.width - Math.round(size.width * zoom)) <= 1
      ? size
      : null
  }, `the page magnified at ${zoom}`)
  // The button's point is still under the pointer in the overlay: in the preview view's own
  // coordinates that is the pointer less where the panned view's top-left sits.
  const layout = await session.app.evaluate(views)
  if (!layout) throw new Error('No preview view')
  const canvas = await session.chrome.evaluate(() => {
    const rect = document.querySelector('main')?.getBoundingClientRect()
    return { x: rect?.x ?? 0, y: rect?.y ?? 0 }
  })
  const picked = await pickAt(session, {
    x: at.x - (layout.preview.x - canvas.x),
    y: at.y - (layout.preview.y - canvas.y),
  })
  expect(picked.tag).toBe('button')
  expect(picked.text).toContain('count is')
  expect(picked.viewport).toEqual(page)
  expect(picked.rect.x).toBeCloseTo(box.x, 1)
  // Its crop is the button and its margin, drawn at the zoom.
  const crop = picked.crop
  if (!crop || !picked.screenshot) throw new Error('The pick has no crop')
  const cropWidth = await session.chrome.evaluate(async (url) => {
    const image = new Image()
    image.src = url
    await image.decode()
    return image.naturalWidth
  }, picked.screenshot)
  expect(Math.abs(cropWidth - Math.min(1200, crop.area.width * zoom * dpr))).toBeLessThanOrEqual(2)

  // The agent's screenshot is the page at its CSS size, whatever the zoom.
  const fitted = Math.min(1, 1600 / (page.width * dpr), 1960 / (page.height * dpr))
  const shot = JSON.parse(await ask(session, 'SHOT {}')) as Size
  expect(shot.width).toBe(Math.round(page.width * fitted * dpr))
  expect(shot.height).toBe(Math.round(page.height * fitted * dpr))
  await zoomIs(session, zoom, 'the zoom kept after the screenshot')

  // Middle-button drag through Design mode's pick overlay pans the zoomed preview without
  // leaving picking or injecting anything into the page's DOM.
  const beforePan = await session.app.evaluate(views)
  if (!beforePan) throw new Error('No preview view before pan')
  await session.startPicking()
  await session.app.evaluate(({ BrowserWindow, WebContentsView }) => {
    const overlay = BrowserWindow.getAllWindows()
      .flatMap((win) => win.contentView.children.flatMap((view) => [view, ...view.children]))
      .find(
        (view): view is InstanceType<typeof WebContentsView> =>
          view instanceof WebContentsView && view.webContents.getURL().endsWith('/pick.html'),
      )?.webContents
    if (!overlay) throw new Error('The pick overlay is missing')
    const marked = globalThis as { guiE2eInput?: boolean }
    marked.guiE2eInput = true
    try {
      overlay.sendInputEvent({ type: 'mouseMove', x: 200, y: 200 })
      overlay.sendInputEvent({ type: 'mouseDown', x: 200, y: 200, button: 'middle', clickCount: 1 })
      for (let i = 1; i <= 4; i++) {
        overlay.sendInputEvent({
          type: 'mouseMove',
          x: 200 + 20 * i,
          y: 200 + Math.round((50 * i) / 4),
          modifiers: ['middlebuttondown'],
        })
      }
      overlay.sendInputEvent({ type: 'mouseUp', x: 280, y: 250, button: 'middle', clickCount: 1 })
    } finally {
      marked.guiE2eInput = false
    }
  })
  const afterPan = await waitFor(
    async () => {
      const next = await session.app.evaluate(views)
      return next && Math.abs(next.preview.x - (beforePan.preview.x + 80)) <= 4 ? next : null
    },
    'middle-drag panning in Design mode',
    { timeout: 15_000 },
  )
  expect(Math.abs(afterPan.preview.y - (beforePan.preview.y + 50))).toBeLessThanOrEqual(4)
  expect((await session.state()).preview.selecting).toBe(true)
  expect(
    await (await session.previewPage()).evaluate(
      () => document.querySelectorAll('[data-gui-pan]').length,
    ),
  ).toBe(0)
  await session.chrome.evaluate(() => window.gui.stopSelecting())
  await waitFor(async () => !(await session.state()).preview.selecting, 'picking off after pan')

  // A zoomed-out device frame: the pick lands on the button where it's drawn, and Ctrl+wheel
  // anchors the zoom under the pointer even when the centered frame is inset from the canvas.
  await clickMenu(session, 'Mobile Viewport')
  await waitFor(async () => (await session.state()).preview.frame, 'the mobile frame')
  const mobileBeforeZoom = await waitFor(async () => {
    const layout = await zoomedViews(session)
    const size = await session.app.evaluate(pageSize)
    const { frame } = (await session.state()).preview
    return frame && size?.width === 390 ? { layout, frame } : null
  }, 'the fitted mobile frame')
  await session.startPicking()
  const mobileOverlay = await session.pickPage()
  const anchor = { x: 80, y: 120 }
  const anchorPageX = anchor.x / mobileBeforeZoom.frame.scale
  const anchorWindowX = mobileBeforeZoom.layout.preview.x + anchor.x
  await mobileOverlay.mouse.move(anchor.x, anchor.y)
  await mobileOverlay.keyboard.down('Control')
  await mobileOverlay.mouse.wheel(0, -120)
  await mobileOverlay.keyboard.up('Control')
  const mobileZoomed = mobileBeforeZoom.frame.scale * Math.exp(PINCH_DELTA_MAX * 0.01)
  await zoomIs(session, mobileZoomed, 'the mobile frame zoomed around pointer')
  const mobileAfterZoom = await zoomedViews(session)
  // The page pixel under `anchor` stays at the same window x (within rounding).
  expect(
    Math.abs(mobileAfterZoom.preview.x + anchorPageX * mobileZoomed - anchorWindowX),
  ).toBeLessThanOrEqual(3)
  await session.chrome.evaluate(() => window.gui.stopSelecting())
  await waitFor(async () => !(await session.state()).preview.selecting, 'picking off after zoom')

  await clickMenu(session, 'Zoom Out')
  await clickMenu(session, 'Zoom Out')
  await clickMenu(session, 'Zoom Out')
  const mobileZoomedOut = mobileZoomed / ZOOM_STEP ** 3
  await zoomIs(session, mobileZoomedOut, 'the mobile frame zoomed out')
  await zoomedViews(session)
  const { frame } = (await session.state()).preview
  if (!frame) throw new Error('No frame')
  const phone = await counterBox(session)
  const tapped = await pickAt(session, {
    x: (phone.x + phone.width / 2) * frame.scale,
    y: (phone.y + phone.height / 2) * frame.scale,
  })
  expect(tapped.tag).toBe('button')
  expect(tapped.viewport).toEqual({ width: 390, height: 844 })
  // Zoomed out, the frame may draw it coarser than that: then it's copied from the screen as
  // drawn (so the preview doesn't flash), though never under a pixel a CSS pixel.
  const mobile = JSON.parse(await ask(session, 'SHOT {}')) as Size
  const mobileFit = Math.min(1, 1600 / (390 * dpr), 1960 / (844 * dpr))
  expect(mobile.width).toBeLessThanOrEqual(Math.round(390 * mobileFit * dpr))
  expect(mobile.width).toBeGreaterThanOrEqual(Math.min(390, Math.round(390 * mobileFit * dpr)) - 2)
})

test('a page handles its own Ctrl+wheel and middle-drag first, while an ordinary page zooms and pans', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite', reducedMotion: 'reduce' })
  await session.waitForPreview()
  await session.app.evaluate(setContentSize, WINDOW)
  await waitFor(async () => {
    const layout = await settledViews(session)
    return layout?.content.width === WINDOW.width ? layout : null
  }, 'the preview filling the resized window')

  const sendPreviewWheel = (at: Point, deltaY: number) =>
    session.app.evaluate(
      ({ webContents }, input) => {
        const preview = webContents
          .getAllWebContents()
          .find((wc) => /^https?:\/\//.test(wc.getURL()))
        if (!preview) throw new Error('The preview webContents is missing')
        preview.sendInputEvent({
          type: 'mouseWheel',
          x: input.x,
          y: input.y,
          deltaY: input.deltaY,
          modifiers: ['control'],
          hasPreciseScrollingDeltas: true,
          canScroll: true,
        })
      },
      { ...at, deltaY },
    )

  const sendPreviewMiddleDrag = (from: Point, dx: number, dy: number) =>
    session.app.evaluate(
      ({ webContents }, input) => {
        const preview = webContents
          .getAllWebContents()
          .find((wc) => /^https?:\/\//.test(wc.getURL()))
        if (!preview) throw new Error('The preview webContents is missing')
        preview.sendInputEvent({
          type: 'mouseMove',
          x: input.x,
          y: input.y,
          globalX: input.x,
          globalY: input.y,
        })
        preview.sendInputEvent({
          type: 'mouseDown',
          x: input.x,
          y: input.y,
          globalX: input.x,
          globalY: input.y,
          button: 'middle',
          clickCount: 1,
        })
        for (let i = 1; i <= 4; i++) {
          const x = input.x + Math.round((input.dx * i) / 4)
          const y = input.y + Math.round((input.dy * i) / 4)
          preview.sendInputEvent({
            type: 'mouseMove',
            x,
            y,
            globalX: x,
            globalY: y,
            modifiers: ['middlebuttondown'],
          })
        }
        preview.sendInputEvent({
          type: 'mouseUp',
          x: input.x + input.dx,
          y: input.y + input.dy,
          globalX: input.x + input.dx,
          globalY: input.y + input.dy,
          button: 'middle',
          clickCount: 1,
        })
      },
      { ...from, dx, dy },
    )

  const preview = await session.previewPage()

  // 1. An ordinary page: Ctrl+wheel zooms around the pointer, middle-drag pans the zoomed view,
  // and middle-clicking a link cancels `auxclick` so it does not open a tab or navigate.
  // Chromium may drop a wheel sent to a page that hasn't painted yet: nobody can aim at it either.
  await waitFor(
    () => preview.evaluate(() => performance.getEntriesByType('paint').length > 0),
    'the page’s first paint',
  )
  await sendPreviewWheel({ x: 300, y: 260 }, 120)
  const zoomed = Math.exp(PINCH_DELTA_MAX * 0.01)
  await zoomIs(session, zoomed, 'ordinary page zoomed by Ctrl+wheel')

  const beforePan = await zoomedViews(session)
  await sendPreviewMiddleDrag({ x: 300, y: 260 }, 80, 40)
  const afterPan = await waitFor(
    async () => {
      const next = await session.app.evaluate(views)
      return next && next.preview.x > beforePan.preview.x + 20 ? next : null
    },
    'ordinary page panned by middle-drag',
    { timeout: 15_000 },
  )
  expect(afterPan.preview.y).toBeGreaterThan(beforePan.preview.y + 10)
  // The grabbing cursor overlay is removed cleanly once panning ends so clicks still reach the page.
  expect(
    await preview.evaluate(() => getComputedStyle(document.documentElement, '::after').content),
  ).toBe('none')

  const linkCheck = await preview.evaluate(() => {
    const state = { sawAux: false, preventedAfter: false }
    ;(window as unknown as { __guiLinkCheck?: typeof state }).__guiLinkCheck = state
    const link = document.createElement('a')
    link.id = 'gui-test-link'
    link.href = 'https://example.com/'
    link.textContent = 'External link'
    link.style.cssText = 'position:fixed;inset:0;z-index:9999;display:block;'
    link.addEventListener('auxclick', (event) => {
      state.sawAux = true
      setTimeout(() => {
        state.preventedAfter = event.defaultPrevented
      }, 0)
    })
    document.body.append(link)
    return location.href
  })
  await preview.click('#gui-test-link', { button: 'middle' })
  await waitFor(
    () =>
      preview.evaluate(
        () =>
          (
            window as unknown as {
              __guiLinkCheck?: { sawAux: boolean; preventedAfter: boolean }
            }
          ).__guiLinkCheck?.preventedAfter === true,
      ),
    'auxclick prevented after bubbling past the link',
    { timeout: 10_000 },
  )
  expect(await preview.evaluate(() => location.href)).toBe(linkCheck)
  await preview.evaluate(() => document.getElementById('gui-test-link')?.remove())

  // 2. An element handling Ctrl+wheel and middle-drag itself (a map, 3D canvas, etc.):
  // it keeps both gestures, and Gui's camera neither zooms nor pans.
  await preview.evaluate(() => {
    const log = {
      wheel: 0,
      down: 0,
      move: 0,
      up: 0,
      stopWheel: 0,
      dragging: false,
      stopOnly: false,
    }
    ;(window as unknown as { __guiElLog?: typeof log }).__guiElLog = log
    const el = document.createElement('div')
    el.id = 'gui-test-canvas'
    el.style.cssText = 'position:fixed;inset:0;z-index:9999;'
    el.addEventListener(
      'wheel',
      (event) => {
        if (!(event.ctrlKey || event.metaKey)) return
        if (log.stopOnly) {
          event.stopPropagation()
          log.stopWheel += 1
          return
        }
        event.preventDefault()
        log.wheel += 1
      },
      { passive: false },
    )
    el.addEventListener('mousedown', (event) => {
      if (event.button !== 1) return
      event.preventDefault()
      log.dragging = true
      log.down += 1
    })
    const onMove = () => {
      if (log.dragging) log.move += 1
    }
    const onUp = (event: MouseEvent) => {
      if (!log.dragging || event.button !== 1) return
      log.dragging = false
      log.up += 1
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    ;(window as unknown as { __guiElCleanup?: () => void }).__guiElCleanup = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      el.remove()
    }
    document.body.append(el)
  })

  const beforeEl = {
    zoom: (await session.state()).preview.zoom,
    views: await session.app.evaluate(views),
  }
  await sendPreviewWheel({ x: 300, y: 260 }, 120)
  await waitFor(
    () =>
      preview.evaluate(
        () => (window as unknown as { __guiElLog?: { wheel: number } }).__guiElLog?.wheel === 1,
      ),
    'element received Ctrl+wheel',
  )
  await sendPreviewMiddleDrag({ x: 300, y: 260 }, -60, -30)
  await waitFor(
    () =>
      preview.evaluate(
        () => (window as unknown as { __guiElLog?: { up: number } }).__guiElLog?.up === 1,
      ),
    'element received middle-drag through mouseup',
  )
  // Also check an element that only calls stopPropagation() on Ctrl+wheel.
  await preview.evaluate(() => {
    const log = (window as unknown as { __guiElLog?: { stopOnly: boolean } }).__guiElLog
    if (log) log.stopOnly = true
  })
  await sendPreviewWheel({ x: 300, y: 260 }, 120)
  await waitFor(
    () =>
      preview.evaluate(
        () =>
          (window as unknown as { __guiElLog?: { stopWheel: number } }).__guiElLog?.stopWheel === 1,
      ),
    'element received stopPropagation Ctrl+wheel',
  )
  await sleep(200)
  const elLog = await preview.evaluate(
    () =>
      (
        window as unknown as {
          __guiElLog?: { wheel: number; down: number; move: number; up: number; stopWheel: number }
        }
      ).__guiElLog,
  )
  expect(elLog).toMatchObject({ wheel: 1, down: 1, up: 1, stopWheel: 1 })
  expect(elLog?.move ?? 0).toBeGreaterThan(0)
  expect((await session.state()).preview.zoom).toBeCloseTo(beforeEl.zoom, 4)
  expect((await session.app.evaluate(views))?.preview).toEqual(beforeEl.views?.preview)
  await preview.evaluate(() =>
    (window as unknown as { __guiElCleanup?: () => void }).__guiElCleanup?.(),
  )

  // 3. A page listening on `window` in the bubble phase (registered after Gui's preload):
  // the page's `window` listeners still run first and keep both gestures.
  await preview.evaluate(() => {
    const log = { wheel: 0, down: 0, move: 0, up: 0, dragging: false }
    ;(window as unknown as { __guiWinLog?: typeof log }).__guiWinLog = log
    const onWheel = (event: WheelEvent) => {
      if (!(event.ctrlKey || event.metaKey)) return
      event.preventDefault()
      log.wheel += 1
    }
    const onDown = (event: MouseEvent) => {
      if (event.button !== 1) return
      event.preventDefault()
      log.dragging = true
      log.down += 1
    }
    const onMove = () => {
      if (log.dragging) log.move += 1
    }
    const onUp = (event: MouseEvent) => {
      if (!log.dragging || event.button !== 1) return
      log.dragging = false
      log.up += 1
    }
    window.addEventListener('wheel', onWheel, { passive: false })
    window.addEventListener('mousedown', onDown)
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    ;(window as unknown as { __guiWinCleanup?: () => void }).__guiWinCleanup = () => {
      window.removeEventListener('wheel', onWheel)
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
  })

  const beforeWin = {
    zoom: (await session.state()).preview.zoom,
    views: await session.app.evaluate(views),
  }
  await sendPreviewWheel({ x: 300, y: 260 }, 120)
  await waitFor(
    () =>
      preview.evaluate(
        () => (window as unknown as { __guiWinLog?: { wheel: number } }).__guiWinLog?.wheel === 1,
      ),
    'window bubble listener received Ctrl+wheel',
  )
  await sendPreviewMiddleDrag({ x: 300, y: 260 }, -60, -30)
  await waitFor(
    () =>
      preview.evaluate(
        () => (window as unknown as { __guiWinLog?: { up: number } }).__guiWinLog?.up === 1,
      ),
    'window bubble listener received middle-drag through mouseup',
  )
  await sleep(200)
  const winLog = await preview.evaluate(
    () =>
      (
        window as unknown as {
          __guiWinLog?: { wheel: number; down: number; move: number; up: number }
        }
      ).__guiWinLog,
  )
  expect(winLog).toMatchObject({ wheel: 1, down: 1, up: 1 })
  expect(winLog?.move ?? 0).toBeGreaterThan(0)
  expect((await session.state()).preview.zoom).toBeCloseTo(beforeWin.zoom, 4)
  expect((await session.app.evaluate(views))?.preview).toEqual(beforeWin.views?.preview)

  // Once the page removes its window listeners, Gui's camera resumes zooming cleanly.
  await preview.evaluate(() =>
    (window as unknown as { __guiWinCleanup?: () => void }).__guiWinCleanup?.(),
  )
  await sendPreviewWheel({ x: 300, y: 260 }, 120)
  await zoomIs(
    session,
    beforeWin.zoom * Math.exp(PINCH_DELTA_MAX * 0.01),
    'ordinary page zooming again after window listeners are removed',
  )

  // 4. An element taking the middle button on `pointerdown` via `setPointerCapture` without
  // calling `preventDefault()` (e.g. three.js OrbitControls): it keeps the drag, and Gui
  // does not pan alongside it.
  await preview.evaluate(() => {
    const log = { down: 0, move: 0, up: 0, captured: false, dragging: false }
    ;(window as unknown as { __guiOrbitLog?: typeof log }).__guiOrbitLog = log
    const el = document.createElement('div')
    el.id = 'gui-test-orbit'
    el.style.cssText = 'position:fixed;inset:0;z-index:9999;'
    el.addEventListener('pointerdown', (event) => {
      if (event.button !== 1) return
      el.setPointerCapture(event.pointerId)
      log.captured = el.hasPointerCapture(event.pointerId)
      log.dragging = true
      log.down += 1
    })
    el.addEventListener('pointermove', () => {
      if (log.dragging) log.move += 1
    })
    el.addEventListener('pointerup', (event) => {
      if (!log.dragging || event.button !== 1) return
      log.dragging = false
      log.up += 1
    })
    document.body.append(el)
  })
  const beforeOrbit = await zoomedViews(session)
  await sendPreviewMiddleDrag({ x: 300, y: 260 }, -60, -30)
  await waitFor(
    () =>
      preview.evaluate(
        () => (window as unknown as { __guiOrbitLog?: { up: number } }).__guiOrbitLog?.up === 1,
      ),
    'pointer-capturing element received middle-drag through pointerup',
  )
  await sleep(200)
  const orbitLog = await preview.evaluate(
    () =>
      (
        window as unknown as {
          __guiOrbitLog?: { down: number; move: number; up: number; captured: boolean }
        }
      ).__guiOrbitLog,
  )
  expect(orbitLog).toMatchObject({ down: 1, up: 1, captured: true })
  expect(orbitLog?.move ?? 0).toBeGreaterThan(0)
  expect((await session.app.evaluate(views))?.preview).toEqual(beforeOrbit.preview)
  expect(
    await preview.evaluate(() => getComputedStyle(document.documentElement, '::after').content),
  ).toBe('none')
  await preview.evaluate(() => document.getElementById('gui-test-orbit')?.remove())
})

test('focus mode shows only the preview, and Esc or ⌘\\ brings back what was showing', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  await session.app.evaluate(setContentSize, WINDOW)
  // What should come back: the drawer open on the logs, the floating chat showing.
  await session.chrome.evaluate(() => window.gui.showLogs())
  await waitFor(async () => (await session.state()).drawer.open, 'the logs open')
  const logsTab = session.chrome.getByRole('tab', { name: 'Dev server', selected: true })
  // The chat says "Checking Claude Code…" until it knows, and is another height after.
  await waitFor(async () => {
    const { agents } = await session.state()
    const launched = agents.filter(({ id, enabled }) => enabled && /^(?:claude|codex)$/.test(id))
    return launched.every(({ status }) => status !== 'unknown' && status !== 'checking')
  }, 'the agents to be checked')
  let last = ''
  const before = await waitFor(async () => {
    const layout = await settledViews(session)
    const rests = JSON.stringify(layout) === last
    last = JSON.stringify(layout)
    return rests && layout?.chat?.visible ? layout : null
  }, 'the chat showing at rest, and the preview above the logs')
  const toolbar = session.chrome.getByRole('banner')

  // View → Focus Mode: the preview fills the window under a slim bar with the traffic lights.
  await clickMenu(session, 'Focus Mode')
  await waitFor(async () => (await session.state()).focusMode, 'focus mode')
  const focused = await waitFor(async () => {
    const layout = await settledViews(session)
    return layout?.preview.y === FOCUS_BAR && !layout.chat?.visible ? layout : null
  }, 'the preview filling the window')
  expect(focused.preview).toMatchObject({
    x: 0,
    y: FOCUS_BAR,
    width: focused.content.width,
    height: focused.content.height - FOCUS_BAR,
    visible: true,
  })
  expect(focused.lights).toEqual(FOCUS_LIGHTS)
  await expect(logsTab).toBeHidden()
  await expect(toolbar).toHaveCount(1)
  const bar = session.chrome.locator('header.drag').first()
  await expect(bar).toContainText('gui-e2e-vite')
  const exit = bar.getByRole('button', { name: /^Exit focus mode/ })
  await expect(exit).toHaveAttribute('aria-keyshortcuts', 'Meta+\\')
  expect((await session.app.evaluate(menuItem, 'focus-mode'))?.checked).toBe(true)
  await session.shot('focus-mode')

  // The screenshot menu comes up at the pointer: its button is hidden.
  await session.app.evaluate(({ Menu }) => {
    const store = globalThis as unknown as { guiPopups?: { x?: number }[] }
    store.guiPopups = []
    const build = Menu.buildFromTemplate.bind(Menu)
    Menu.buildFromTemplate = (template) => {
      const menu = build(template)
      if (!menu.items.some((item) => item.label === 'Copy Screenshot')) return menu
      menu.popup = (options) => {
        store.guiPopups?.push({ x: options?.x })
        options?.callback?.()
      }
      return menu
    }
  })
  await clickMenu(session, 'Screenshot…')
  await waitFor(
    () =>
      session.app.evaluate(
        () => (globalThis as unknown as { guiPopups?: unknown[] }).guiPopups?.length === 1,
      ),
    'the screenshot menu',
  )
  expect(
    await session.app.evaluate(
      () => (globalThis as unknown as { guiPopups?: { x?: number }[] }).guiPopups?.[0]?.x,
    ),
  ).toBeUndefined()
  expect((await session.state()).focusMode).toBe(true)

  // Esc on the page ends it; everything is back as it was. (Real input: main sees the key
  // before the page, which Playwright's protocol keys skip.)
  await session.app.evaluate(({ webContents }) => {
    const preview = webContents.getAllWebContents().find((wc) => /^https?:\/\//.test(wc.getURL()))
    preview?.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
    preview?.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' })
  })
  await waitFor(async () => !(await session.state()).focusMode, 'focus mode to end')
  const after = await waitFor(async () => {
    const layout = await settledViews(session)
    return layout?.chat?.visible && layout.preview.y === before.preview.y ? layout : null
  }, 'the chat and toolbar back')
  expect(after.preview).toEqual(before.preview)
  expect(after.chat).toEqual(before.chat)
  expect(after.lights).toEqual(before.lights)
  expect((await session.state()).drawer).toMatchObject({ open: true, tab: 'server' })
  await expect(logsTab).toBeVisible()
  await expect(toolbar.getByLabel('App address')).toBeVisible()

  // ⌘\ toggles it; Esc in the chrome ends it too.
  await clickMenu(session, 'Focus Mode')
  await waitFor(async () => (await session.state()).focusMode, 'focus mode again')
  await clickMenu(session, 'Focus Mode')
  await waitFor(async () => !(await session.state()).focusMode, 'focus mode off from the menu')
  await clickMenu(session, 'Focus Mode')
  await waitFor(async () => (await session.state()).focusMode, 'focus mode once more')
  await session.chrome.keyboard.press('Escape')
  await waitFor(async () => !(await session.state()).focusMode, 'focus mode off from Esc')

  // ⌘J needs the drawer, hidden in focus mode whether or not it's open: it ends focus mode.
  await clickMenu(session, 'Focus Mode')
  await waitFor(async () => (await session.state()).focusMode, 'focus mode before ⌘J')
  await clickMenu(session, 'Show Terminal')
  await waitFor(async () => !(await session.state()).focusMode, '⌘J to end focus mode')
  expect((await session.state()).drawer).toMatchObject({ open: true, tab: 'server' })
  await expect(logsTab).toBeVisible()

  // Picking works in focus mode; the pick brings the chat (and the rest) back to describe it.
  await clickMenu(session, 'Focus Mode')
  await waitFor(async () => (await session.state()).focusMode, 'focus mode for a pick')
  const box = await counterBox(session)
  const picked = await pickAt(session, { x: box.x + box.width / 2, y: box.y + box.height / 2 })
  expect(picked.tag).toBe('button')
  await waitFor(async () => !(await session.state()).focusMode, 'the pick to end focus mode')
  // ⇧⌘L needs the toolbar: it ends focus mode too.
  await clickMenu(session, 'Focus Mode')
  await waitFor(async () => (await session.state()).focusMode, 'focus mode before ⇧⌘L')
  await clickMenu(session, 'Focus Address Bar')
  await waitFor(async () => !(await session.state()).focusMode, '⇧⌘L to end focus mode')
  await expect(toolbar.getByLabel('App address')).toBeFocused()
})
