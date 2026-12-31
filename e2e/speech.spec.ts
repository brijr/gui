import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RecordingAttachment } from '../src/shared/types'
import { waitFor } from './helpers/env'
import { chooseFromButtonMenu, chooseFromGuideMenu } from './helpers/menus'
import type { GuiSession, LaunchOptions } from './helpers/session'
import { expect, test } from './helpers/test'

// Record with Voice where the system can't write down what's said (Windows): Gui offers to
// download a speech model first (main/speech-model.ts), then runs it in a process of its own
// (main/speech.ts). Here a server of the test's own hands out a small stand-in for the model,
// and a script that always hears the same words stands in for its native code
// (GUI_E2E_SPEECH_MODEL); the microphone is Chromium's fake one, which beeps, unheard.

const TOKENS = Buffer.from('the pieces of words')
const ENCODER = Buffer.alloc(3_000_000, 'a stand-in for the model. ')

/** sherpa-onnx's native code, hearing the same words in anything */
const ENGINE = `module.exports = {
  createOfflineRecognizer: () => ({}),
  createOfflineStream: () => ({}),
  acceptWaveformOffline: () => {},
  decodeOfflineStream: () => {},
  getOfflineStreamResultAsJson: () => JSON.stringify({
    tokens: [' Make', ' this', ' bigger', '.'],
    timestamps: [0.1, 0.5, 0.8, 1.2],
    durations: [0.3, 0.2, 0.4, 0.1],
  }),
}`

/** Hands out the stand-in model: half of it, until `rest` is asked for. */
async function modelServer() {
  const held: ServerResponse[] = []
  const asked: string[] = []
  let hold = true
  const server = createServer((request, response) => {
    const name = request.url?.slice(1) ?? ''
    const { range } = request.headers
    asked.push(range ? `${name} ${range}` : name)
    const from = Number(range?.match(/^bytes=(\d+)-$/)?.[1] ?? 0)
    const all = name === 'tokens.txt' ? TOKENS : ENCODER
    response.writeHead(from ? 206 : 200, {
      'content-length': all.length - from,
      ...(from && { 'content-range': `bytes ${from}-${all.length - 1}/${all.length}` }),
    })
    if (hold && all === ENCODER) {
      response.write(all.subarray(from, 1_500_000))
      held.push(response)
    } else response.end(all.subarray(from))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    asked,
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    /** The connection is gone, as when the Wi-Fi is. */
    lose: () => {
      for (const response of held.splice(0)) response.destroy()
    },
    whole: () => {
      hold = false
    },
    close: () => {
      server.closeAllConnections()
      server.close()
    },
  }
}

const speechProcesses = (session: GuiSession) =>
  session.app.evaluate(
    ({ app }) => app.getAppMetrics().filter(({ name }) => name === 'Gui Speech').length,
  )

test('Record with Voice offers the speech model it needs, then writes down what’s said', async ({
  launch,
}) => {
  const doors = mkdtempSync(join(tmpdir(), 'gui-speech-e2e-'))
  const server = await modelServer()
  try {
    writeFileSync(join(doors, 'engine.cjs'), ENGINE)
    const file = (name: string, bytes: Buffer) => ({
      name,
      bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    })
    const session = await launch({
      fixture: 'vite',
      args: ['--use-fake-device-for-media-stream'],
      env: {
        GUI_E2E_SPEECH_MODEL: JSON.stringify({
          source: server.origin,
          files: [file('tokens.txt', TOKENS), file('encoder.int8.onnx', ENCODER)],
          engine: join(doors, 'engine.cjs'),
          locale: 'ja-JP',
        }),
      },
    })
    const { app, chrome } = session
    // macOS would ask the person at the computer about the microphone, which isn't used.
    const status = await app.evaluate(({ systemPreferences, dialog }) => {
      systemPreferences.getMediaAccessStatus = () => 'granted'
      systemPreferences.askForMediaAccess = async () => false
      dialog.showMessageBox = (async () => ({
        response: 0,
        checkboxChecked: false,
      })) as typeof dialog.showMessageBox
      return systemPreferences.getMediaAccessStatus('microphone')
    })
    expect(status).toBe('granted')
    await session.waitForPreview()
    // Something moves: a clip's video needs a frame to start with.
    const preview = await session.previewPage()
    await preview.evaluate(() => {
      const box = document.createElement('div')
      box.style.cssText = 'width:80px;height:80px;background:red'
      document.body.append(box)
      box.animate([{ opacity: 1 }, { opacity: 0.2 }], { duration: 1000, iterations: Infinity })
    })

    const record = chrome.getByRole('button', { name: 'Record preview', exact: true })
    const stop = chrome.getByRole('button', { name: 'Stop preview recording', exact: true })
    const sheet = chrome.getByRole('dialog', { name: 'Record with Voice' })
    const remembered = () =>
      chrome.evaluate(() => localStorage.getItem('gui:narrate-recordings') === 'true')
    const withVoice = () => chooseFromButtonMenu(app, record, 'Record with Voice')

    // Nothing records, and nothing is downloaded, before they say so.
    await withVoice()
    await expect(sheet).toBeVisible()
    await expect(sheet).toHaveCSS('opacity', '1')
    await expect(sheet).toContainText('3 MB download, once')
    await expect(sheet).toContainText('Your voice stays on this computer.')
    await expect(sheet).toContainText('24 other European languages, but not Japanese')
    await session.shot('offer')
    await sheet.getByRole('button', { name: 'Not now' }).click()
    await expect(sheet).toHaveCount(0)
    await expect(record).toBeEnabled()
    expect(server.asked).toEqual([])
    // Turned down, the shortcut records without a voice: it doesn't ask each time.
    expect(await remembered()).toBe(false)

    // It downloads while they do something else, and picking it again shows how far it is.
    await withVoice()
    await sheet.getByRole('button', { name: 'Download 3 MB' }).click()
    await expect(sheet).toContainText('2 of 3 MB')
    await session.shot('downloading')
    await sheet.getByRole('button', { name: 'Close' }).click()
    await expect(sheet).toHaveCount(0)
    await withVoice()
    await expect(sheet.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '50')

    // The connection goes: it says so, and goes on from there.
    server.lose()
    await expect(sheet.getByRole('alert')).toContainText('Check your internet connection')
    await session.shot('failed')
    server.whole()
    await sheet.getByRole('button', { name: 'Try again' }).click()
    await expect(sheet).toContainText('The speech model is ready.')
    expect(server.asked).toEqual([
      'tokens.txt',
      'encoder.int8.onnx',
      'encoder.int8.onnx bytes=1500000-',
    ])
    await session.shot('ready')

    // Now it records, once the preview is back.
    const attached = session.chat.evaluate(
      () =>
        new Promise<RecordingAttachment>((resolve) => {
          const off = window.gui.onRecordingUpdate((clip) => {
            if (clip.narration?.status === 'transcribing') return
            off()
            resolve(clip)
          })
        }),
    )
    await sheet.getByRole('button', { name: 'Start recording' }).click()
    await expect(sheet).toHaveCount(0)
    await expect(stop).toBeVisible()
    await expect(chrome.getByRole('img', { name: 'Microphone on' })).toBeVisible()
    expect(await remembered()).toBe(true)
    await expect(stop).toHaveText(/0:0[2-9]/)
    await stop.click()
    // What went wrong is said beside the button.
    await expect(session.chat.getByLabel('Attached recordings')).toBeVisible()
    await expect(chrome.getByRole('alert')).toHaveCount(0)
    expect((await attached).narration).toMatchObject({ status: 'done', text: 'Make this bigger.' })
    await waitFor(async () => (await speechProcesses(session)) === 0, 'the speech process to end')

    // Settings → Storage lists it, and clears it; then Gui would offer it again.
    await chrome.evaluate(() => window.gui.openSettings('storage'))
    const settings = await waitFor(
      () => app.windows().find((page) => page.url().includes('settings.html')),
      'Settings',
    )
    const row = settings.getByRole('listitem').filter({ hasText: 'Speech model' })
    await expect(row).toContainText('3.0 MB')
    await row.getByRole('button', { name: 'Clear… Speech model' }).click()
    await expect(row).toHaveCount(0)
    await withVoice()
    await expect(sheet.getByRole('button', { name: 'Download 3 MB' })).toBeVisible()
  } finally {
    server.close()
    rmSync(doors, { recursive: true, force: true })
  }
})

/** Gui with the stand-in model in `doors` downloaded before, and Chromium's fake microphone */
async function launchHearing(
  launch: (options: LaunchOptions) => Promise<GuiSession>,
  doors: string,
) {
  writeFileSync(join(doors, 'engine.cjs'), ENGINE)
  const sha256 = createHash('sha256').update(TOKENS).digest('hex')
  const model = {
    source: 'http://127.0.0.1:9',
    files: [{ name: 'tokens.txt', bytes: TOKENS.length, sha256 }],
    engine: join(doors, 'engine.cjs'),
    locale: 'en-US',
  }
  const session = await launch({
    fixture: 'vite',
    args: ['--use-fake-device-for-media-stream'],
    env: { GUI_E2E_SPEECH_MODEL: JSON.stringify(model) },
  })
  const folder = join(session.fixture.userData, 'speech', 'parakeet-tdt-0.6b-v3')
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, 'tokens.txt'), TOKENS)
  await session.app.evaluate(({ systemPreferences }) => {
    systemPreferences.getMediaAccessStatus = () => 'granted'
    // As on a computer with memory to spare, whatever this one has
    process.getBuiltinModule('os').freemem = () => 8 * 1024 ** 3
    process.getBuiltinModule('module').syncBuiltinESMExports()
  })
  await session.waitForPreview()
  return session
}

test('Stop ends what the microphone hears at once, also as the recording begins', async ({
  launch,
}) => {
  const doors = mkdtempSync(join(tmpdir(), 'gui-speech-e2e-'))
  try {
    const { app, chat, chrome } = await launchHearing(launch, doors)
    await chrome.evaluate(() => {
      const devices = navigator.mediaDevices
      const open = devices.getUserMedia.bind(devices)
      devices.getUserMedia = async (options) => {
        const stream = await open(options)
        Object.assign(window, { mic: stream.getAudioTracks()[0] })
        return stream
      }
    })
    for (const after of [0, 1500]) {
      const attached = chat.evaluate(
        () =>
          new Promise<RecordingAttachment>((resolve) => {
            const off = window.gui.onRecordingAttach((clip) => {
              off()
              resolve(clip)
            })
          }),
      )
      // Clicked in the page itself, and looked at before anything else can run there.
      await chrome.evaluate((after) => {
        const watch = new MutationObserver(() => {
          const stop = document.querySelector<HTMLElement>('[aria-label="Stop preview recording"]')
          if (!stop) return
          watch.disconnect()
          const click = () => {
            const { mic } = window as unknown as { mic: MediaStreamTrack }
            const hears = () => mic.readyState === 'live' && mic.enabled
            const before = hears()
            const at = performance.now()
            stop.click()
            Object.assign(window, { heard: { before, after: hears() }, open: null })
            const look = setInterval(() => {
              if (mic.readyState === 'live') return
              clearInterval(look)
              Object.assign(window, { open: performance.now() - at })
            }, 10)
          }
          if (after) setTimeout(click, after)
          else click()
        })
        watch.observe(document.body, { subtree: true, childList: true, attributes: true })
      }, after)
      const record = chrome.getByRole('button', { name: 'Record preview', exact: true })
      await chooseFromGuideMenu(app, 'Record with Voice', () => record.click())
      // The clip isn't lost for it, and the microphone is let go of.
      const lost = chrome.getByText(/^Couldn’t record/)
      const clip = await Promise.race([attached, lost.waitFor().then(() => lost.innerText())])
      expect(clip).toMatchObject({ name: 'Narrated recording' })
      expect(await chrome.evaluate(() => (window as unknown as { heard: object }).heard)).toEqual({
        before: true,
        after: false,
      })
      // Muted, it's open until the clip has some video, and not for as long as that may take (3 s):
      // nothing moves on this page, where a clip with sound gets no picture by itself.
      expect(
        await chrome.evaluate(() => (window as unknown as { open: number }).open),
      ).toBeLessThan(1400)
      await expect(record).not.toHaveAttribute('aria-disabled')
    }
  } finally {
    rmSync(doors, { recursive: true, force: true })
  }
})

// The model loads while they talk (main/speech.ts `prepareSpeech`). Its process has to end with
// the recording, however that ends: it holds 0.8 GB.
test('the speech process that waits for a recording ends with its window, and with Gui', async ({
  launch,
}) => {
  const doors = mkdtempSync(join(tmpdir(), 'gui-speech-e2e-'))
  try {
    const recording = async () => {
      const session = await launchHearing(launch, doors)
      const record = session.chrome.getByRole('button', { name: 'Record preview', exact: true })
      await chooseFromButtonMenu(session.app, record, 'Record with Voice')
      const stop = session.chrome.getByRole('button', {
        name: 'Stop preview recording',
        exact: true,
      })
      await expect(stop).toHaveText(/0:0[1-9]/)
      const pids = await session.app.evaluate(({ app }) =>
        app.getAppMetrics().flatMap(({ name, pid }) => (name === 'Gui Speech' ? [pid] : [])),
      )
      expect(pids).toHaveLength(1)
      return { session, pid: pids[0] }
    }
    const gone = (pid: number) => () => {
      try {
        process.kill(pid, 0)
        return false
      } catch {
        return true
      }
    }

    const closed = await recording()
    await closed.session.app.evaluate(({ BrowserWindow }) => {
      // Not in the middle of what Gui is doing, where the debugger may run this (pop-ups.spec.ts)
      for (const win of BrowserWindow.getAllWindows())
        setImmediate(() => !win.isDestroyed() && win.close())
    })
    await waitFor(gone(closed.pid), 'the speech process to end with the window')
    await closed.session.close()

    const quit = await recording()
    await quit.session.close()
    await waitFor(gone(quit.pid), 'the speech process to end with Gui')
  } finally {
    rmSync(doors, { recursive: true, force: true })
  }
})
