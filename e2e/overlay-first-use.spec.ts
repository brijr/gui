import { sleep, TAKES_FOCUS, takesFocus, waitFor } from './helpers/env'
import type { GuiSession } from './helpers/session'
import { expect, test } from './helpers/test'
import { ask, installToolAgent } from './helpers/tool-agent'

// Design mode's overlay is made the first time a tab needs it (src/main/picker.ts `load`), so
// its page may load while someone types in the chat, or be on its way as Design mode comes on.

const overlayMade = (session: GuiSession) =>
  session.app.evaluate(({ webContents }) =>
    webContents.getAllWebContents().some((wc) => wc.getURL().endsWith('/pick.html')),
  )

/** Brings Gui to the front, with the cursor in the chat's message box. */
async function writeInChat(session: GuiSession) {
  await session.app.evaluate(({ app, BrowserWindow }) => {
    // The tests' Gui isn't let come to the front (src/main/window-presentation.ts).
    if (process.platform === 'darwin') app.setActivationPolicy('regular')
    app.focus({ steal: true })
    BrowserWindow.getAllWindows()[0]?.focus()
  })
  await waitFor(
    () =>
      session.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isFocused()),
    'the window to be focused',
  )
  await session.chat.getByRole('textbox').focus()
  await session.app.evaluate(({ webContents }) => {
    webContents
      .getAllWebContents()
      .find((wc) => wc.getURL().endsWith('/chat.html'))
      ?.focus()
  })
  await waitFor(async () => (await keyboard(session)) === 'chat.html', 'the chat to be focused')
}

/** The page that has the keyboard. */
const keyboard = (session: GuiSession) =>
  session.app.evaluate(({ webContents }) => {
    const focused = webContents.getAllWebContents().find((wc) => wc.isFocused())
    return focused?.getURL().split('/').pop() ?? null
  })

/** Types `text` as a person does: each key goes to the page that has the keyboard then. */
async function type(session: GuiSession, text: string) {
  for (const keyCode of text) {
    await session.app.evaluate(({ webContents }, keyCode) => {
      const focused = webContents.getAllWebContents().find((wc) => wc.isFocused())
      for (const type of ['keyDown', 'char', 'keyUp'] as const)
        focused?.sendInputEvent({ type, keyCode })
    }, keyCode)
    await sleep(40)
  }
}

const SENTENCE = 'make the counter button red and a little larger please'

test("an agent's first click in a tab leaves the keyboard in the message box", async ({
  launch,
}) => {
  test.skip(takesFocus, TAKES_FOCUS)
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  await installToolAgent(session)
  await writeInChat(session)
  expect(await overlayMade(session)).toBe(false)

  const steps = [{ wait: 500 }, { name: 'preview_click', args: { selector: '.counter' } }]
  const [clicked] = await ask(session, steps, () => type(session, SENTENCE))
  expect(clicked?.isError).not.toBe(true)
  await waitFor(() => overlayMade(session), 'the overlay')
  await type(session, ' now')
  await expect(session.chat.getByRole('textbox')).toHaveText(`${SENTENCE} now`)
  expect(await keyboard(session)).toBe('chat.html')
})

test("the pointer passing Design mode's button leaves the keyboard in the message box", async ({
  launch,
}) => {
  test.skip(takesFocus, TAKES_FOCUS)
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  await writeInChat(session)
  expect(await overlayMade(session)).toBe(false)

  const typing = type(session, SENTENCE)
  await session.chrome.getByRole('button', { name: 'Design mode', exact: true }).hover()
  await typing
  await waitFor(() => overlayMade(session), 'the overlay')
  await type(session, ' now')
  await expect(session.chat.getByRole('textbox')).toHaveText(`${SENTENCE} now`)
  expect(await keyboard(session)).toBe('chat.html')
})

test('Design mode has the keyboard once its overlay loads, until you go elsewhere', async ({
  launch,
}) => {
  test.skip(takesFocus, TAKES_FOCUS)
  const session = await launch({ fixture: 'vite', prefs: { chatSidebar: true } })
  await session.waitForPreview()
  await writeInChat(session)
  await pressInDesignMode(session, null)
  await waitFor(() => overlayMade(session), 'the overlay')
  await sleep(500)
  expect(await keyboard(session)).toBe('pick.html')
  // The page itself knows it has it, or it would hear no keys.
  const hasFocus = () => session.pickPage().then((page) => page.evaluate(() => document.hasFocus()))
  await expect.poll(hasFocus).toBe(true)

  // Design mode stays on while you write about what you picked.
  await writeInChat(session)
  await type(session, 'make it ')
  expect((await session.state()).preview.selecting).toBe(true)
  await type(session, 'red')
  await expect(session.chat.getByRole('textbox')).toHaveText('make it red')
  expect(await keyboard(session)).toBe('chat.html')
})

/**
 * Turns Design mode on from the menu and in the same moment presses Esc or clicks at `press`
 * (the preview view's coordinates) in its overlay, whose page has yet to load.
 */
function pressInDesignMode(session: GuiSession, press: 'Escape' | { x: number; y: number } | null) {
  return session.app.evaluate(({ BrowserWindow, Menu, webContents }, press) => {
    const before = new Set(webContents.getAllWebContents())
    Menu.getApplicationMenu()
      ?.items.flatMap((item) => item.submenu?.items ?? [])
      .find((item) => item.label === 'Design Mode')
      ?.click()
    const overlay = webContents
      .getAllWebContents()
      .find((wc) => !before.has(wc) || wc.getURL().endsWith('/pick.html'))
    if (!overlay) throw new Error('Design mode made no overlay')
    if (press === 'Escape') {
      overlay.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
      overlay.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' })
    } else if (press) {
      const click = { ...press, button: 'left', clickCount: 1 } as const
      overlay.sendInputEvent({ type: 'mouseDown', ...click })
      overlay.sendInputEvent({ type: 'mouseUp', ...click })
    }
    // What a real click there would reach: the topmost view shown over the page, as main laid
    // them out by now.
    const places = BrowserWindow.getAllWindows()[0]?.contentView.children ?? []
    const contentsOf = (view: Electron.View) =>
      [view, ...view.children].flatMap((each) =>
        'webContents' in each ? [(each as Electron.WebContentsView).webContents] : [],
      )
    const place = places.findIndex((view) => contentsOf(view).includes(overlay))
    const page = places.findIndex((view) =>
      contentsOf(view).some((wc) => /^https?:/.test(wc.getURL())),
    )
    const over = places[place]
    const under = places[page]
    return {
      above: place > page && over?.getVisible() === true,
      covers: JSON.stringify(over?.getBounds()) === JSON.stringify(under?.getBounds()),
    }
  }, press)
}

test('Esc the moment Design mode comes on ends it', async ({ launch }) => {
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  expect(await overlayMade(session)).toBe(false)
  await pressInDesignMode(session, 'Escape')
  await waitFor(async () => !(await session.state()).preview.selecting, 'Design mode to end', {
    timeout: 5_000,
  })
  // Its page loading after that doesn't bring it back.
  await session.pickPage()
  expect((await session.state()).preview.selecting).toBe(false)
  // Next time its page is there, and Esc is its own.
  await session.startPicking()
  await session.pickPage().then((page) => page.keyboard.press('Escape'))
  await waitFor(async () => !(await session.state()).preview.selecting, 'Design mode to end')
})

test('a click the moment Design mode comes on never reaches the app', async ({ launch }) => {
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  const box = await session.viewBox('.counter')
  const center = { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) }
  expect(await pressInDesignMode(session, center)).toEqual({ above: true, covers: true })
  await sleep(500)
  expect((await session.state()).preview.selecting).toBe(true)
  const page = await session.previewPage()
  await expect(page.locator('.counter')).toHaveText('count is 0')
  // Design mode picks as ever.
  await session.pickElement('h1')
  await expect(page.locator('.counter')).toHaveText('count is 0')
})
