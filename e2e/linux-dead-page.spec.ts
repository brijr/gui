import { waitFor } from './helpers/env'
import { expect, test } from './helpers/test'

test.skip(process.platform !== 'linux', 'Only a page on Linux is there until its dump is saved')

// Asked by Chromium, a page on Linux crashes itself, and is there until the system has saved a dump
// of it: minutes, where systemd does that. Here what Chromium asks does nothing at all.
test('a chat that froze comes back with the unsent message, though it won’t end when Chromium asks', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  await session.chat.locator('[data-composer]').click()
  await session.chat.keyboard.type('make it blue')
  await waitFor(
    async () => (await session.chatSnapshot()).unsent?.draft?.includes('make it blue'),
    'the message to be kept',
  )
  // Playwright gives a page up once its process ends, so from here on Electron is asked.
  /** What the chat's message box says, or null while the page doesn't answer. */
  const message = () =>
    session.app.evaluate(({ webContents }) => {
      const chat = webContents.getAllWebContents().find((wc) => wc.getURL().endsWith('/chat.html'))
      return Promise.race([
        chat?.mainFrame
          .executeJavaScript(`document.querySelector('[data-composer]')?.textContent`)
          .catch(() => null),
        new Promise((resolve) => setTimeout(resolve, 500, null)),
      ])
    })
  await session.app.evaluate(({ webContents }) => {
    const chat = webContents.getAllWebContents().find((wc) => wc.getURL().endsWith('/chat.html'))
    if (!chat) throw new Error('No chat')
    chat.forcefullyCrashRenderer = () => undefined
    process.kill(chat.getOSProcessId(), 'SIGSTOP')
    // It's asked whether it answers once the user turns to it.
    chat.emit('focus')
  })
  expect(await message()).toBeNull()
  await waitFor(async () => (await message()) === 'make it blue', 'the chat back', {
    timeout: 30_000,
  })
})
