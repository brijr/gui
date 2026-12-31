import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { NARRATED_RECORDING_FPS } from '../src/shared/bounded'
import type { RecordingAttachment } from '../src/shared/types'
import { electronExecutable, sleep, waitFor } from './helpers/env'
import { chooseFromButtonMenu } from './helpers/menus'
import { type GuiSession, launchGui } from './helpers/session'
import { expect, test } from './helpers/test'

const AGENT_SCRIPT = String.raw`
const write = (value) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n')
let mcp
const tool = async (name, args) => {
  const response = await fetch(mcp.url, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...Object.fromEntries(mcp.headers.map(h => [h.name, h.value])) }, body: JSON.stringify({jsonrpc:'2.0', id:1, method:'tools/call', params:{name,arguments:args}}) })
  const reply = await response.json()
  if (reply.error) throw new Error(reply.error.message)
  return reply.result
}
const handle = async ({id,method,params}) => {
  if (id === undefined || !method) return
  if (method === 'initialize') return write({id,result:{protocolVersion:1,agentCapabilities:{promptCapabilities:{image:process.env.RECORDING_IMAGES!=='0'},mcpCapabilities:{http:true}},authMethods:[]}})
  if (method === 'session/new') { mcp=params.mcpServers.find(s=>s.url); return write({id,result:{sessionId:'recording-test'}}) }
  if (method === 'session/prompt') {
    const text=params.prompt.filter(b=>b.type==='text').map(b=>b.text).join('\n')
    const clip=/ID ([a-f0-9-]{36})/.exec(text)?.[1]
    const timeline=await tool('recording_timeline',{recordingId:clip})
    const head=timeline.content[0].text
    const frameCount=Number(/, (\d+) frames/.exec(head)[1])
    const durationMs=Number(/, (\d+) ms,/.exec(head)[1])
    const timestamps=(/Frame timestamps \(ms\): ([\d, ]+)/.exec(head)?.[1]||'').split(', ').map(Number)
    const frame=await tool('recording_frames',{recordingId:clip,indexes:[1]})
    const range=await tool('recording_frames',{recordingId:clip,startMs:timestamps[0],endMs:timestamps[Math.min(5,frameCount-1)],fps:30})
    const outside=await tool('recording_frames',{recordingId:clip,indexes:[frameCount]})
    const oversized=await tool('recording_frames',{recordingId:clip,startMs:0,endMs:durationMs,fps:30})
    const other=await tool('recording_timeline',{recordingId:'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa'})
    const result={prompt:text,timeline:head,imageCount:params.prompt.filter(b=>b.type==='image').length,info:{frameCount,durationMs,timestamps},frame:frame.content.find(b=>b.type==='text')?.text,frameImage:frame.content.some(b=>b.type==='image'),rangeImages:range.content.filter(b=>b.type==='image').length,outside:outside.isError,oversized:oversized.isError,other:other.isError}
    write({method:'session/update',params:{sessionId:params.sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:JSON.stringify(result)}}}})
    return write({id,result:{stopReason:'end_turn'}})
  }
  write({id,error:{code:-32601,message:'unsupported'}})
}
let buffer=''
process.stdin.setEncoding('utf8')
process.stdin.on('data',chunk=>{buffer+=chunk;let end;while((end=buffer.indexOf('\n'))!==-1){const line=buffer.slice(0,end);buffer=buffer.slice(end+1);if(line)handle(JSON.parse(line)).catch(error=>write({id:JSON.parse(line).id,error:{code:-32603,message:error.message}}))}})
`

async function useAgent(session: GuiSession, { images = true } = {}) {
  const script = join(session.fixture.base, 'recording-agent.cjs')
  writeFileSync(script, AGENT_SCRIPT)
  writeFileSync(
    join(session.fixture.userData, 'agents.json'),
    JSON.stringify({
      Recording: {
        command: electronExecutable(),
        args: [script],
        env: { ELECTRON_RUN_AS_NODE: '1', RECORDING_IMAGES: images ? '1' : '0' },
      },
    }),
  )
  await session.chrome.evaluate(() => window.gui.checkAgents())
  await waitFor(
    async () => (await session.state()).agents.some((agent) => agent.id === 'custom:Recording'),
    'recording agent listed',
  )
  await session.chrome.evaluate(() => window.gui.setAgent('custom:Recording'))
  await waitFor(
    async () => (await session.chatSnapshot()).meta.agentId === 'custom:Recording',
    'recording agent selected',
  )
}

async function animate(session: GuiSession) {
  const preview = await session.previewPage()
  await preview.evaluate(() => {
    const box = document.createElement('div')
    box.style.cssText =
      'position:fixed;left:20px;top:20px;width:80px;height:80px;background:red;z-index:999'
    document.body.append(box)
    box.animate([{ transform: 'translateX(0)' }, { transform: 'translateX(400px)' }], {
      duration: 1000,
      iterations: Infinity,
      direction: 'alternate',
    })
  })
}

async function record(
  session: GuiSession,
  during?: () => Promise<unknown>,
): Promise<RecordingAttachment> {
  const attached = session.chat.evaluate(
    () =>
      new Promise<RecordingAttachment>((resolve) => {
        const off = window.gui.onRecordingAttach((clip) => {
          off()
          resolve(clip)
        })
      }),
  )
  // Record asks which kind: on its own, or with your voice.
  const offered = await chooseFromButtonMenu(
    session.app,
    session.chrome.getByRole('button', { name: 'Record preview', exact: true }),
    'Record',
  )
  expect(offered).toEqual(['Record', 'Record with Voice'])
  await expect(
    session.chrome.getByRole('button', { name: 'Stop preview recording', exact: true }),
  ).toBeVisible()
  // Without your voice there's no mic in the toolbar at all.
  await expect(session.chrome.getByRole('img', { name: 'Microphone on' })).toHaveCount(0)
  await sleep(600)
  await during?.()
  await sleep(1200)
  await session.chrome.getByRole('button', { name: 'Stop preview recording', exact: true }).click()
  await expect(
    session.chat
      .getByLabel('Attached recordings')
      .getByRole('button', { name: 'Play Preview recording' }),
  ).toBeVisible({
    timeout: 15000,
  })
  return attached
}

test('preview video plays, sends overview images, and exposes exact frames and bounded ranges', async ({
  launch,
}, testInfo) => {
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  await useAgent(session)
  await animate(session)
  // Until it has kept 21 stills, however long this computer takes to make them.
  const recorded = join(session.fixture.userData, 'recordings')
  const clip = await record(session, () =>
    waitFor(
      () =>
        readdirSync(recorded, { recursive: true }).filter((file) => String(file).endsWith('.jpg'))
          .length > 20,
      '21 stills',
      { timeout: 10_000 },
    ),
  )
  expect(clip.frameCount).toBeGreaterThan(20)
  expect(clip.durationMs).toBeGreaterThan(1000)
  expect(clip.width).toBeLessThanOrEqual(1568)
  await session.chat.getByRole('button', { name: 'Play Preview recording' }).click()
  const video = session.chat.getByLabel('Attached recordings').locator('video')
  await expect(video).toBeVisible()
  await video.evaluate((node: HTMLVideoElement) => node.play())
  await expect
    .poll(() => video.evaluate((node: HTMLVideoElement) => node.readyState))
    .toBeGreaterThanOrEqual(1)
  await expect
    .poll(() => video.evaluate((node: HTMLVideoElement) => Number.isFinite(node.duration)))
    .toBe(true)
  await expect
    .poll(() => video.evaluate((node: HTMLVideoElement) => node.currentTime))
    .toBeGreaterThan(0)
  await session.shot('preview-recording-attached')
  await session.chat.getByRole('button', { name: 'Close', exact: true }).click()
  // Back to the message, once the dialog that kept it from the keyboard has closed.
  await expect(session.chat.locator('[data-composer]')).toBeFocused()
  await session.chat.locator('[data-composer]').fill('Inspect the animation easing.')
  await session.chat.getByRole('button', { name: 'Send', exact: true }).click()
  const { turn } = await session.waitForTurn(0)
  expect(turn.status).toBe('done')
  expect(turn.recordings).toEqual([clip])
  await expect(session.chat.getByLabel('Attached recordings')).toHaveCount(0)
  const reply = turn.items.find((item) => item.kind === 'text')
  if (reply?.kind !== 'text') throw new Error('Missing agent reply')
  const result = JSON.parse(reply.text)
  expect(result.imageCount).toBe(3)
  expect(result.frameImage).toBe(true)
  expect(result.frame).toContain('Frame 1 at')
  expect(result.rangeImages).toBeGreaterThan(1)
  expect(result.outside).toBe(true)
  expect(result.oversized).toBe(true)
  expect(result.other).toBe(true)
  // recording_timeline's header gives the clip's frames and, for a short one, each timestamp.
  const timestamps: number[] = result.info.timestamps
  expect(result.info.frameCount).toBe(clip.frameCount)
  expect(timestamps).toHaveLength(clip.frameCount)
  expect(timestamps.every((at, index) => index === 0 || at > timestamps[index - 1])).toBe(true)
  const projects = readdirSync(join(session.fixture.userData, 'recordings'))
  const directory = join(session.fixture.userData, 'recordings', projects[0], clip.id)
  const manifest = JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8'))
  expect(manifest.timestamps.map(Math.round)).toEqual(timestamps)
  // Without your voice it's about motion: stills come closer together than a narrated clip's can.
  const gaps = manifest.timestamps
    .slice(1)
    .map((at: number, i: number) => at - manifest.timestamps[i])
  expect(Math.min(...gaps)).toBeLessThan(1000 / NARRATED_RECORDING_FPS - 1)
  expect(readFileSync(join(directory, 'video.webm')).subarray(0, 4).toString('hex')).toBe(
    '1a45dfa3',
  )
  expect(
    readFileSync(join(directory, '0.jpg')).equals(
      readFileSync(join(directory, `${Math.floor(clip.frameCount / 2)}.jpg`)),
    ),
  ).toBe(false)
  await session.chat.evaluate((id) => window.gui.discardRecording(id), clip.id)
  expect(readFileSync(join(directory, 'video.webm')).length).toBeGreaterThan(0)
  await session.close()
  const reopened = await launchGui(session.fixture, { fixture: 'vite' }, testInfo)
  try {
    await reopened.waitForPreview()
    await waitFor(
      async () => (await reopened.chatSnapshot()).turns.length === 1,
      'saved recording turn loaded',
    )
    expect((await reopened.chatSnapshot()).turns[0].recordings).toEqual([clip])
    const restoredVideo = reopened.chat.locator('video')
    await expect
      .poll(() => restoredVideo.evaluate((node: HTMLVideoElement) => node.readyState))
      .toBeGreaterThanOrEqual(1)
    await restoredVideo.evaluate((node: HTMLVideoElement) => {
      node.currentTime = 0.7
    })
    await expect
      .poll(() => restoredVideo.evaluate((node: HTMLVideoElement) => node.currentTime))
      .toBeGreaterThanOrEqual(0.6)
  } finally {
    await reopened.close()
  }
})

test('an agent without image support gets the timeline of what happened in the page', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  await useAgent(session, { images: false })
  await animate(session)
  const preview = await session.previewPage()
  await preview.evaluate(() => {
    const style = document.createElement('style')
    style.textContent =
      '.e2e-menu{opacity:0;transition:opacity 300ms ease-out}.e2e-menu.open{opacity:1}'
    document.head.append(style)
    const menu = document.createElement('div')
    menu.className = 'e2e-menu'
    menu.textContent = 'Menu'
    document.body.append(menu)
  })
  const clip = await record(session, () =>
    preview.evaluate(() => document.querySelector('.e2e-menu')?.classList.add('open')),
  )
  const directory = join(
    session.fixture.userData,
    'recordings',
    readdirSync(join(session.fixture.userData, 'recordings'))[0],
    clip.id,
  )
  const saved = JSON.parse(readFileSync(join(directory, 'timeline.json'), 'utf8'))
  const transition = saved.find(
    (entry: { kind: string; type?: string; name?: string }) =>
      entry.kind === 'animation' && entry.type === 'transition' && entry.name === 'opacity',
  )
  expect(transition).toMatchObject({ duration: 300, easing: 'ease-out' })
  // On the frames' clock: after the 600 ms the recording ran before the class went on.
  expect(transition.at).toBeGreaterThan(400)
  expect(transition.at).toBeLessThan(clip.durationMs)
  await session.chat.locator('[data-composer]').fill('Why is the menu fade slow?')
  await session.chat.getByRole('button', { name: 'Send', exact: true }).click()
  const { turn } = await session.waitForTurn(0)
  expect(turn.status).toBe('done')
  const reply = turn.items.find((item) => item.kind === 'text')
  if (reply?.kind !== 'text') throw new Error('Missing agent reply')
  const result = JSON.parse(reply.text)
  expect(result.imageCount).toBe(0)
  expect(result.prompt).toContain('You cannot see its frames')
  expect(result.prompt).not.toContain('The following images')
  expect(result.prompt).toContain('CSS transition opacity on div.e2e-menu')
  expect(result.prompt).toContain('script animation (WAAPI) on div')
  expect(result.timeline).toContain('300 ms ease-out')
  expect(result.timeline).toContain('class on div.e2e-menu')
  const notice = turn.items.find((item) => item.kind === 'notice')
  expect(notice).toMatchObject({ tone: 'info' })
})

test('removing an unsent recording deletes its files and does not send a turn', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  await animate(session)
  const clip = await record(session)
  await session.chat
    .getByLabel('Attached recordings')
    .getByRole('button', { name: /^Remove / })
    .click()
  await expect(session.chat.getByLabel('Attached recordings')).toHaveCount(0)
  await waitFor(
    () =>
      readdirSync(join(session.fixture.userData, 'recordings')).every(
        (key) => !readdirSync(join(session.fixture.userData, 'recordings', key)).includes(clip.id),
      ),
    'recording files removed',
  )
  expect((await session.chatSnapshot()).turns).toHaveLength(0)
})

test('⌥⌘R starts and stops a recording, as the toolbar button does', async ({ launch }) => {
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  await animate(session)
  const recordMenu = () =>
    session.app.evaluate(({ Menu }) => {
      const find = (items: Electron.MenuItem[]): Electron.MenuItem | undefined => {
        for (const item of items) {
          if (item.label === 'Record Preview') return item
          const inner = item.submenu && find(item.submenu.items)
          if (inner) return inner
        }
        return undefined
      }
      const item = find(Menu.getApplicationMenu()?.items ?? [])
      if (!item) throw new Error('No Record Preview item')
      item.click()
      return item.accelerator
    })
  // Its tooltip names its keys, as the toolbar's other tools do.
  const button = session.chrome.getByRole('button', { name: 'Record preview', exact: true })
  await expect(button).toHaveAttribute('title', 'Record preview (⌥⌘R)')
  expect(await recordMenu()).toBe('Alt+CmdOrCtrl+R')
  const stop = session.chrome.getByRole('button', { name: 'Stop preview recording', exact: true })
  await expect(stop).toBeVisible()
  await sleep(1200)
  await recordMenu()
  await expect(
    session.chat
      .getByLabel('Attached recordings')
      .getByRole('button', { name: 'Play Preview recording' }),
  ).toBeVisible({ timeout: 15000 })
})

// Chromium drops a capture's first pictures when they come too early or too close together (often
// on Linux), and where nothing moves it sends no other unless it's asked to repeat them.
test('a page where nothing moves is recorded, also when its first picture is lost', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  // Repeated no longer than that, so the agent gets no pile of the same picture.
  expect((await record(session)).frameCount).toBeLessThan(5)
  await session.chat.getByRole('button', { name: 'Remove Preview recording' }).click()
  await session.chrome.evaluate(() => {
    // A canvas's own stream would always send its first picture: this one sends none by itself.
    type Generator = MediaStreamTrack & { writable: WritableStream<VideoFrame> }
    const { MediaStreamTrackGenerator } = window as unknown as {
      MediaStreamTrackGenerator: new (options: { kind: 'video' }) => Generator
    }
    navigator.mediaDevices.getDisplayMedia = async () => {
      const canvas = new OffscreenCanvas(640, 400)
      canvas.getContext('2d')?.fillRect(0, 0, 640, 400)
      const track = new MediaStreamTrackGenerator({ kind: 'video' })
      const pictures = track.writable.getWriter()
      let repeating: ReturnType<typeof setInterval> | undefined
      const send = () =>
        void pictures.write(new VideoFrame(canvas, { timestamp: performance.now() * 1000 }))
      // As Chromium does: a rate that's left out stays what it was.
      track.applyConstraints = async (asked) => {
        const { min } = Object(asked?.frameRate) as { min?: number }
        if (min === undefined) return
        clearInterval(repeating)
        if (min) repeating = setInterval(send, 1000 / min)
      }
      return new MediaStream([track])
    }
  })
  const { frameCount } = await record(session)
  expect(frameCount).toBeGreaterThan(0)
  expect(frameCount).toBeLessThan(5)
})

// On a busy computer the first video can take seconds, and a recorder stopped before that has none.
test('a recording that ended before its first video was made waits for it', async ({ launch }) => {
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  await animate(session)
  await session.chrome.evaluate(() => {
    type Generator = MediaStreamTrack & { writable: WritableStream<VideoFrame> }
    const { MediaStreamTrackGenerator } = window as unknown as {
      MediaStreamTrackGenerator: new (options: { kind: 'video' }) => Generator
    }
    // The clip's pictures reach the recorder only once this long has passed.
    HTMLCanvasElement.prototype.captureStream = function () {
      const track = new MediaStreamTrackGenerator({ kind: 'video' })
      const pictures = track.writable.getWriter()
      const began = performance.now()
      const timer = setInterval(() => {
        if (track.readyState === 'ended') clearInterval(timer)
        else if (performance.now() > began + 4000)
          void pictures.write(new VideoFrame(this, { timestamp: performance.now() * 1000 }))
      }, 1000 / 30)
      return new MediaStream([track])
    }
  })
  expect((await record(session)).frameCount).toBeGreaterThan(0)
})

test('switching tabs stops capture and attaches the clip to its original project', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  await animate(session)
  const original = (await session.state()).activeTab
  const attached = session.chat.evaluate(
    () =>
      new Promise<RecordingAttachment>((resolve) => {
        const off = window.gui.onRecordingAttach((clip) => {
          off()
          resolve(clip)
        })
      }),
  )
  await chooseFromButtonMenu(
    session.app,
    session.chrome.getByRole('button', { name: 'Record preview', exact: true }),
    'Record',
  )
  await expect(
    session.chrome.getByRole('button', { name: 'Stop preview recording', exact: true }),
  ).toBeVisible()
  await sleep(800)
  await session.chrome.evaluate(() => window.gui.newTab())
  const clip = await attached
  expect(clip.frameCount).toBeGreaterThan(0)
  expect(clip.durationMs).toBeLessThan(10_000)
  await session.chrome.evaluate((id) => window.gui.selectTab(id), original)
  await expect(
    session.chat
      .getByLabel('Attached recordings')
      .getByRole('button', { name: 'Play Preview recording' }),
  ).toBeVisible()
  await expect(
    session.chrome.getByRole('button', { name: 'Record preview', exact: true }),
  ).toBeEnabled()
})

// Chromium captures a hidden page only once it's shown again.
test('leaving the tab while a recording is starting ends it, and the next one records', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  await animate(session)
  const original = (await session.state()).activeTab
  // The folder of the first recording takes until `made` is called.
  await session.app.evaluate(() => {
    const files = process.getBuiltinModule('node:fs/promises')
    const { mkdir } = files
    const sync = process.getBuiltinModule('node:module').syncBuiltinESMExports
    files.mkdir = (async (...args: Parameters<typeof mkdir>) => {
      if (/recordings.[a-f0-9]{32}.[a-f0-9-]{36}$/.test(String(args[0])))
        await new Promise<void>((made) => {
          Object.assign(globalThis, { made })
          files.mkdir = mkdir
          sync()
        })
      return mkdir(...args)
    }) as typeof mkdir
    sync()
  })
  await session.chrome.evaluate(() => {
    const devices = navigator.mediaDevices
    const capture = devices.getDisplayMedia.bind(devices)
    const captured: MediaStreamTrack[] = []
    let arrive = () => {}
    const back = new Promise<void>((resolve) => {
      arrive = resolve
    })
    Object.assign(window, { asked: 0 })
    devices.getDisplayMedia = async (options) => {
      ;(window as unknown as { asked: number }).asked++
      const stream = await capture(options)
      captured.push(...stream.getTracks())
      await back
      return stream
    }
    Object.assign(window, { captured, arrive })
  })
  const button = session.chrome.getByRole('button', { name: 'Record preview', exact: true })
  const clips = () => {
    const all = join(session.fixture.userData, 'recordings')
    return readdirSync(all).flatMap((project) => readdirSync(join(all, project)))
  }

  // Left before there's a capture to ask for: none is.
  await chooseFromButtonMenu(session.app, button, 'Record')
  await waitFor(() => session.app.evaluate(() => 'made' in globalThis), 'its folder to be made')
  await session.chrome.evaluate(() => window.gui.newTab())
  await expect(button).toHaveCount(0)
  await session.app.evaluate(() => (globalThis as unknown as { made: () => void }).made())
  await waitFor(() => clips().length === 0, 'its files removed')
  await session.chrome.evaluate((id) => window.gui.selectTab(id), original)
  await expect(button).toBeEnabled()
  const captured = () =>
    session.chrome.evaluate(
      () => (window as unknown as { captured: MediaStreamTrack[] }).captured.length,
    )
  expect(await session.chrome.evaluate(() => (window as unknown as { asked: number }).asked)).toBe(
    0,
  )

  // Left while its capture is on the way.
  await chooseFromButtonMenu(session.app, button, 'Record')
  await waitFor(async () => (await captured()) === 1, 'its capture')
  await session.chrome.evaluate(() => window.gui.newTab())
  await expect(button).toHaveCount(0)
  await waitFor(() => clips().length === 0, 'its files removed')
  await session.chrome.evaluate((id) => window.gui.selectTab(id), original)
  await expect(button).toBeEnabled()
  await session.chrome.evaluate(() => (window as unknown as { arrive: () => void }).arrive())
  await waitFor(
    () =>
      session.chrome.evaluate(() => {
        const { captured } = window as unknown as { captured: MediaStreamTrack[] }
        return captured.every((track) => track.readyState === 'ended')
      }),
    'its capture let go',
  )

  // Left while its first picture is on the way, which a hidden page doesn't send.
  await session.chrome.evaluate(() => {
    const { play } = HTMLVideoElement.prototype
    HTMLVideoElement.prototype.play = () => {
      HTMLVideoElement.prototype.play = play
      return new Promise(() => undefined)
    }
  })
  await chooseFromButtonMenu(session.app, button, 'Record')
  await waitFor(async () => (await captured()) === 2, 'its capture')
  await sleep(200)
  await session.chrome.evaluate(() => window.gui.newTab())
  await expect(button).toHaveCount(0)
  await waitFor(() => clips().length === 0, 'its files removed')
  await session.chrome.evaluate((id) => window.gui.selectTab(id), original)
  await expect(button).toBeEnabled()

  expect((await record(session)).frameCount).toBeGreaterThan(0)
  expect(clips()).toHaveLength(1)
})

test('a finished recording is let go at once, and ends once, however it ends', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  await animate(session)
  await session.chrome.evaluate(() => {
    const captured: MediaStreamTrack[] = []
    const devices = navigator.mediaDevices
    const capture = devices.getDisplayMedia.bind(devices)
    devices.getDisplayMedia = async (options) => {
      const stream = await capture(options)
      captured.push(...stream.getTracks())
      return stream
    }
    Object.assign(window, { captured })
  })
  await session.chat.evaluate(() => {
    const clips: string[] = []
    window.gui.onRecordingAttach((clip) => clips.push(clip.id))
    Object.assign(window, { clips })
  })
  /** Of the captures so far: how many, still running, and still holding their recording. */
  const captures = () =>
    session.chrome.evaluate(() => {
      const { captured } = window as unknown as { captured: MediaStreamTrack[] }
      return {
        made: captured.length,
        running: captured.filter((track) => track.readyState === 'live').length,
        holding: captured.filter((track) => track.onended !== null).length,
      }
    })
  const clips = () =>
    session.chat.evaluate(() => (window as unknown as { clips: string[] }).clips.length)
  const idle = session.chrome.getByRole('button', { name: 'Record preview', exact: true })
  const stop = session.chrome.getByRole('button', { name: 'Stop preview recording', exact: true })

  await chooseFromButtonMenu(session.app, idle, 'Record')
  await expect(stop).toBeVisible()
  await sleep(600)
  expect(await captures()).toEqual({ made: 1, running: 1, holding: 1 })
  await stop.click()
  await expect(idle).toBeEnabled()
  expect(await captures()).toEqual({ made: 1, running: 0, holding: 0 })
  await expect.poll(clips).toBe(1)

  // The capture ends by itself, as when what it films goes away.
  await chooseFromButtonMenu(session.app, idle, 'Record')
  await expect(stop).toBeVisible()
  await sleep(600)
  await session.chrome.evaluate(() => {
    const { captured } = window as unknown as { captured: MediaStreamTrack[] }
    captured.at(-1)?.dispatchEvent(new Event('ended'))
  })
  await expect(idle).toBeEnabled()
  expect(await captures()).toEqual({ made: 2, running: 0, holding: 0 })
  await expect.poll(clips).toBe(2)

  // One that can't start leaves no capture running.
  await session.chrome.evaluate(() => {
    MediaRecorder.isTypeSupported = () => false
  })
  await chooseFromButtonMenu(session.app, idle, 'Record')
  await expect(session.chrome.getByText('Video recording is unavailable.')).toBeVisible()
  await expect(idle).toBeEnabled()
  expect(await captures()).toEqual({ made: 3, running: 0, holding: 0 })
  expect(await clips()).toBe(2)
})
