import { waitFor } from './helpers/env'
import { expect, test } from './helpers/test'

type Main = typeof import('electron/main')

/** Runs in main: the process Chromium plays sound in, once it has started. */
function soundProcess({ app }: Main) {
  return app.getAppMetrics().find((each) => each.serviceName === 'audio.mojom.AudioService')?.pid
}

/**
 * Runs in main: sends the page at `url` a chime, then asks it over and over for 3 seconds
 * whether it answers, as Gui does (src/main/frozen-page.ts). The longest it took, in ms.
 * Straight to the page, as a test copy only records the chimes it would play
 * (src/main/waiting-notice.ts).
 */
async function chime({ webContents }: Main, url: string) {
  const page = webContents.getAllWebContents().find((each) => each.getURL() === url)
  if (!page) throw new Error('The window’s page is missing')
  page.once('media-started-playing', () => {
    Object.assign(globalThis, { guiE2eChimed: true })
  })
  const wait = (ms: number) => new Promise((done) => setTimeout(done, ms))
  const end = Date.now() + 3000
  let longest = 0
  page.send('sound:play', 'done')
  while (Date.now() < end) {
    const asked = Date.now()
    // Not forever, so the test always gets to let the sound go on.
    await Promise.race([page.mainFrame.executeJavaScript('0'), wait(30_000)])
    longest = Math.max(longest, Date.now() - asked)
    await wait(50)
  }
  return longest
}

test('a chime never holds the window while the system’s sound doesn’t answer', async ({
  launch,
}) => {
  test.skip(process.platform === 'win32', 'Windows has no signal that stops a process')
  const { app, chat, chrome } = await launch({
    fixture: 'vite',
    open: 'recent',
    // Nothing is ever heard.
    args: ['--mute-audio', '--disable-audio-output'],
  })
  // Its process starts with the first sound: the chat's here, so the window's is yet to come.
  await chat.evaluate(() => new AudioContext().close())
  const sound = await waitFor(() => app.evaluate(soundProcess), 'the sound process')

  // As when the sound driver is stuck.
  process.kill(sound, 'SIGSTOP')
  try {
    expect(await app.evaluate(chime, chrome.url())).toBeLessThan(2000)
  } finally {
    process.kill(sound, 'SIGCONT')
  }
  // It was played for real: it starts as soon as sound answers.
  await waitFor(() => app.evaluate(() => 'guiE2eChimed' in globalThis), 'the chime to start')
})
