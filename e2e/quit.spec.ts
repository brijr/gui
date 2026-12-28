import { expect, test } from './helpers/test'

// Closing the session is the check: it fails when Gui doesn't end by itself (closeApp).

test('Gui ends when its project window is handed the keyboard while it quits', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite', prefs: { chatSidebar: true } })
  await session.waitForPreview()
  await expect(session.chat.getByRole('textbox', { name: /^Message / })).toBeVisible()
  // As when Settings had it, or on Linux the chat's own window: its tabs are gone and it isn't
  // yet. Said here, so that it comes then on every system and with no window shown, with all
  // else a window or the system can say.
  await session.app.evaluate(({ app, BrowserWindow, nativeTheme, webContents }) => {
    const win = BrowserWindow.getAllWindows()[0]
    const chat = webContents.getAllWebContents().find((wc) => wc.getURL().endsWith('/chat.html'))
    if (!win || !chat) throw new Error('no window with a chat')
    chat.once('destroyed', () => {
      if (win.isDestroyed()) throw new Error('the window went before its chat')
      for (const event of [
        'focus',
        'blur',
        'show',
        'hide',
        'minimize',
        'restore',
        'resize',
        'maximize',
        'unmaximize',
        'enter-full-screen',
        'leave-full-screen',
      ])
        win.emit(event)
      app.emit('browser-window-blur', {}, win)
      app.emit('browser-window-focus', {}, win)
      nativeTheme.emit('updated')
    })
  })
})
