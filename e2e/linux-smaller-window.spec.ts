import type { GuiSession } from './helpers/session'
import { expect, test } from './helpers/test'

test.skip(process.platform !== 'linux', 'A Mac leaves the chat its keyboard')

/** Which of Gui's pages has the keyboard. */
const keyboard = (session: GuiSession) =>
  session.app.evaluate(
    ({ webContents }) => webContents.getFocusedWebContents()?.getURL().split('/').pop() ?? 'nobody',
  )

const resize = (session: GuiSession, width: number, height: number) =>
  session.app.evaluate(
    ({ BrowserWindow }, size) => {
      setImmediate(() => BrowserWindow.getAllWindows()[0]?.setSize(size.width, size.height))
    },
    { width, height },
  )

/** The canvas has followed the window, and the chat with it. */
const settled = (session: GuiSession, height: number) =>
  expect
    .poll(() => session.chrome.evaluate(() => window.innerHeight), { message: `${height} px tall` })
    .toBe(height)

test('typing in the chat goes on when the window gets much shorter', async ({ launch }) => {
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  await resize(session, 1440, 920)
  await settled(session, 920)
  await session.app.evaluate(({ webContents }) => {
    const chat = webContents.getAllWebContents().find((wc) => wc.getURL().endsWith('/chat.html'))
    chat?.focus()
  })
  await expect.poll(() => keyboard(session)).toBe('chat.html')
  await resize(session, 960, 640)
  await settled(session, 640)
  await expect.poll(() => keyboard(session)).toBe('chat.html')
})
