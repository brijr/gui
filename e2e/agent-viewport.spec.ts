import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Viewport } from '../src/shared/types'
import { waitFor } from './helpers/env'
import type { GuiSession } from './helpers/session'
import { expect, test } from './helpers/test'
import { ask, installToolAgent } from './helpers/tool-agent'

// The agent's width checks (preview_screenshot's `width`) resize the preview into that viewport
// the way the user's pick would, and the user's viewport comes back once, a moment after the
// last check or when the turn ends. Tools are called through a stand-in agent (tool-agent.ts),
// so this runs without an agent login or usage.

interface Recorded {
  /** Each viewport the preview showed, in order */
  viewports: Viewport[]
  /** The device each viewport morph's frame named */
  morphs: (Viewport | null)[]
}

/** Records, from the chrome, every viewport the preview shows and every viewport morph frame. */
async function record(session: GuiSession) {
  await session.chrome.evaluate(() => {
    const seen: { viewports: string[]; morphs: (string | null)[] } = { viewports: [], morphs: [] }
    ;(window as unknown as { agentViewport: typeof seen }).agentViewport = seen
    window.gui.onState((state) => {
      if (seen.viewports.at(-1) !== state.preview.viewport)
        seen.viewports.push(state.preview.viewport)
    })
    window.gui.onMorph((event) => {
      if (event.type === 'frame' && event.kind === 'viewport') seen.morphs.push(event.viewport)
    })
  })
}

/** What `record` saw, from the first change on (a state that changed nothing else repeats it). */
async function recorded(session: GuiSession, from: Viewport): Promise<Recorded> {
  const seen = await session.chrome.evaluate(
    () => (window as unknown as { agentViewport: Recorded }).agentViewport,
  )
  const first = seen.viewports.findIndex((viewport) => viewport !== from)
  return { ...seen, viewports: first === -1 ? [] : [from, ...seen.viewports.slice(first)] }
}

const viewport = async (session: GuiSession) => (await session.state()).preview.viewport

/** What Playwright passes to `app.evaluate` callbacks. */
type ElectronModule = typeof import('electron/main')

/**
 * Runs in main: the preview as drawn on screen, sampled near its corners and middle. The page
 * under test is one colour edge to edge, so a page drawn smaller than its view shows white.
 */
async function drawnColours({ BrowserWindow, WebContentsView }: ElectronModule) {
  const win = BrowserWindow.getAllWindows()[0]
  if (!win) return null
  const view = win.contentView.children
    .flatMap((child) => (child instanceof WebContentsView ? [child] : child.children))
    .find(
      (child): child is InstanceType<typeof WebContentsView> =>
        child instanceof WebContentsView && /^https?:\/\//.test(child.webContents.getURL()),
    )
  if (!view) return null
  const image = await view.webContents.capturePage()
  const { width, height } = image.getSize()
  const bitmap = image.toBitmap()
  return [0.03, 0.5, 0.97].flatMap((fy) =>
    [0.03, 0.5, 0.97].map((fx) => {
      const i = (Math.round((height - 1) * fy) * width + Math.round((width - 1) * fx)) * 4
      // BGRA
      return `${bitmap[i + 2]},${bitmap[i + 1]},${bitmap[i]}`
    }),
  )
}

/** Runs in main: the preview reloads the moment its next page capture is under way. */
function reloadDuringNextCapture({ BrowserWindow, WebContentsView }: ElectronModule) {
  const win = BrowserWindow.getAllWindows()[0]
  const view = win?.contentView.children
    .flatMap((child) => (child instanceof WebContentsView ? [child] : child.children))
    .find(
      (child): child is InstanceType<typeof WebContentsView> =>
        child instanceof WebContentsView && /^https?:\/\//.test(child.webContents.getURL()),
    )
  if (!view) throw new Error('No preview')
  const { webContents } = view
  const dbg = webContents.debugger
  const send = dbg.sendCommand.bind(dbg)
  dbg.sendCommand = (method: string, params?: object, sessionId?: string) => {
    const sent = send(method, params, sessionId)
    if (method === 'Page.captureScreenshot') {
      dbg.sendCommand = send
      webContents.reload()
    }
    return sent
  }
}

/**
 * Runs in main: from now on, counts the preview's captures Chromium draws for
 * (`guiDrawnCaptures`); whether the preview is in sight, where captures copy it instead.
 */
function countDrawnCaptures({ BrowserWindow, WebContentsView }: ElectronModule) {
  const win = BrowserWindow.getAllWindows()[0]
  const view = win?.contentView.children
    .flatMap((child) => (child instanceof WebContentsView ? [child] : child.children))
    .find(
      (child): child is InstanceType<typeof WebContentsView> =>
        child instanceof WebContentsView && /^https?:\/\//.test(child.webContents.getURL()),
    )
  if (!view) throw new Error('No preview')
  const counted = globalThis as { guiDrawnCaptures?: number }
  counted.guiDrawnCaptures = 0
  const dbg = view.webContents.debugger
  const send = dbg.sendCommand.bind(dbg)
  dbg.sendCommand = (method: string, params?: object, sessionId?: string) => {
    if (method === 'Page.captureScreenshot')
      counted.guiDrawnCaptures = (counted.guiDrawnCaptures ?? 0) + 1
    return send(method, params, sessionId)
  }
  return view.webContents.mainFrame.visibilityState === 'visible'
}

/** No morph moving the preview now. */
const resting = (session: GuiSession) =>
  session.app.evaluate(
    () => ((globalThis as { guiMorphing?: Set<number> }).guiMorphing?.size ?? 0) === 0,
  )

async function setup(session: GuiSession) {
  await session.waitForPreview()
  await installToolAgent(session)
  expect(await viewport(session)).toBe('desktop')
  await record(session)
}

test("a width check resizes into the device's viewport and back", async ({ launch }) => {
  const session = await launch({ fixture: 'vite' })
  await setup(session)

  // One check, then the agent thinks past the hold: Mobile shows, then Desktop comes back on
  // its own while the turn is still running.
  const [shot] = await ask(
    session,
    [{ name: 'preview_screenshot', args: { width: 390 } }, { wait: 5000 }],
    async () => {
      await waitFor(async () => (await viewport(session)) === 'mobile', 'the Mobile viewport')
      await expect(
        session.chrome.getByRole('button', { name: 'Viewport: Mobile', exact: true }),
      ).toBeVisible()
      await waitFor(
        async () => (await viewport(session)) === 'desktop',
        'Desktop again after the hold',
      )
      const { turns } = await session.chatSnapshot()
      expect(turns.at(-1)?.status).toBe('running')
    },
  )
  expect(shot.isError, JSON.stringify(shot)).not.toBe(true)
  expect(shot.content.find((item) => item.type === 'text')?.text).toMatch(
    /^viewport at viewport width 390px /,
  )
  const seen = await recorded(session, 'desktop')
  expect(seen.viewports).toEqual(['desktop', 'mobile', 'desktop'])
  // It resized there, as the user's pick does, rather than jumping.
  expect(seen.morphs).toContain('mobile')

  // A run of widths glides from size to size and comes back once, when the turn ends. 768 is
  // no device's: a frame of its own that wide, which the toolbar names.
  await record(session)
  const shots = await ask(
    session,
    [
      { name: 'preview_screenshot', args: { width: 390 } },
      { wait: 400 },
      { name: 'preview_screenshot', args: { width: 768 } },
      { wait: 400 },
      { name: 'preview_screenshot', args: { width: 1440 } },
    ],
    async () => {
      await waitFor(async () => (await viewport(session)) === '768x1180', 'the 768px frame')
      await expect(
        session.chrome.getByRole('button', { name: 'Viewport: 768 × 1180', exact: true }),
      ).toBeVisible()
    },
  )
  expect(shots.map((result) => result.content.find((item) => item.type === 'text')?.text)).toEqual([
    expect.stringMatching(/ width 390px /),
    expect.stringMatching(/ width 768px /),
    expect.stringMatching(/ width 1440px /),
  ])
  await waitFor(async () => (await viewport(session)) === 'desktop', 'Desktop after the turn')
  expect((await recorded(session, 'desktop')).viewports).toEqual([
    'desktop',
    'mobile',
    '768x1180',
    'laptop',
    'desktop',
  ])
})

// Once the agent has clicked, its pointer stays over the page until the turn ends; a width
// check after that is a check all the same, and the preview resizes into it in sight.
test('a width check after a click still resizes into the viewport', async ({ launch }) => {
  const session = await launch({ fixture: 'vite' })
  writeFileSync(
    join(session.fixture.root, 'src', 'App.tsx'),
    'export default function App() { return <main><button id="go">Go</button></main> }',
  )
  const page = await session.previewPage()
  await expect(page.locator('#go')).toBeVisible()
  await setup(session)

  const results = await ask(session, [
    { name: 'preview_click', args: { selector: '#go' } },
    { name: 'preview_screenshot', args: { width: 390 } },
    { name: 'preview_screenshot', args: { width: 820 } },
  ])
  expect(
    results.every((result) => !result.isError),
    JSON.stringify(results),
  ).toBe(true)
  await waitFor(async () => (await viewport(session)) === 'desktop', 'Desktop after the turn')
  const seen = await recorded(session, 'desktop')
  expect(seen.viewports).toEqual(['desktop', 'mobile', 'tablet', 'desktop'])
  expect(seen.morphs).toEqual(expect.arrayContaining(['mobile', 'tablet']))
})

test("the user's viewport pick during the agent's checks stays", async ({ launch }) => {
  const session = await launch({ fixture: 'vite' })
  await setup(session)

  await ask(
    session,
    [{ name: 'preview_screenshot', args: { width: 390 } }, { wait: 1500 }],
    async () => {
      await waitFor(
        async () => (await viewport(session)) === 'mobile' && (await resting(session)),
        'the Mobile viewport, at rest',
      )
      // The user picks Tablet while the agent's Mobile is held.
      await session.chrome.evaluate(() => window.gui.setViewport('tablet'))
    },
  )
  // Neither the hold nor the turn's end puts Desktop back over it.
  await waitFor(resting.bind(null, session), 'the preview at rest')
  expect(await viewport(session)).toBe('tablet')
  expect((await recorded(session, 'desktop')).viewports).toEqual(['desktop', 'mobile', 'tablet'])

  // The next check comes back to the user's Tablet, not Desktop.
  await record(session)
  await ask(session, [{ name: 'preview_screenshot', args: { width: 390 } }])
  await waitFor(async () => (await viewport(session)) === 'tablet', 'Tablet after the turn')
  expect((await recorded(session, 'tablet')).viewports).toEqual(['tablet', 'mobile', 'tablet'])
})

test("a phone the user turned on its side comes back on its side after the agent's check", async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await setup(session)
  await session.chrome.evaluate(() => window.gui.setViewport('mobile'))
  await waitFor(async () => (await viewport(session)) === 'mobile', 'Mobile')
  await session.chrome.evaluate(() => window.gui.rotateViewport())
  await waitFor(
    async () => (await viewport(session)) === 'mobile-rotated' && (await resting(session)),
    'the phone on its side',
  )
  await record(session)
  const [context] = await ask(session, [
    { context: 'The user is viewing the preview' },
    { name: 'preview_screenshot', args: { width: 390 } },
  ])
  // It's told the size as it stands.
  expect(context.content[0]?.text).toContain('its Mobile viewport (844×390 CSS px)')
  await waitFor(async () => (await viewport(session)) === 'mobile-rotated', 'their phone again')
  expect((await recorded(session, 'mobile-rotated')).viewports).toEqual([
    'mobile-rotated',
    'mobile',
    'mobile-rotated',
  ])
  await waitFor(async () => {
    const page = await session.previewPage()
    return page.evaluate(
      () => innerWidth === 844 && screen.orientation.type.startsWith('landscape'),
    )
  }, 'the page on its side again')
})

// Chromium's capture draws the live page at the capture's own offset and scale until it's
// done: each screenshot, and each frame of a filming, flashed the preview small into a corner.
// The page in sight is copied as it's drawn instead.
test('screenshots and filming of the page in sight leave the preview as it is', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  await installToolAgent(session)
  const inSight = await session.app.evaluate(countDrawnCaptures)
  test.skip(!inSight, 'Another window covers the preview, where captures are drawn for it')
  const results = await ask(session, [
    { name: 'preview_screenshot', args: {} },
    { name: 'preview_screenshot', args: { selector: 'button' } },
    { name: 'preview_motion', args: { durationMs: 300, frames: 4 } },
  ])
  for (const result of results) {
    expect(result.isError, JSON.stringify(result)).not.toBe(true)
    expect(result.content.some((item) => item.type === 'image')).toBe(true)
  }

  // An element filmed as the page scrolls it partly away: what's still on screen is copied, and
  // the rest of each frame left blank, rather than drawn by Chromium.
  await ask(session, [{ css: 'body { min-height: 3000px }' }])
  const preview = await session.previewPage()
  await waitFor(
    () => preview.evaluate(() => document.documentElement.scrollHeight > 2000),
    'the page to grow',
  )
  const [scrolled] = await ask(session, [
    {
      name: 'preview_motion',
      args: { play: 'scroll', deltaY: 150, crop: 'button', durationMs: 300, frames: 4 },
    },
  ])
  expect(scrolled.isError, JSON.stringify(scrolled)).not.toBe(true)
  expect(
    scrolled.content.some((item) => item.text?.includes('had scrolled out of view')),
    JSON.stringify(scrolled),
  ).toBe(true)

  expect(
    await session.app.evaluate(
      () => (globalThis as { guiDrawnCaptures?: number }).guiDrawnCaptures,
    ),
  ).toBe(0)
})

// A capture the page reloads under never comes back from Chromium, which until then draws the
// page at the capture's own clip and scale: the user's device frame was left showing their
// page shrunk into a corner, through reloads, until they changed the frame. A full page is
// past what's in sight, so Chromium draws it.
test("a reload during the agent's screenshot leaves the device frame as it was", async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await setup(session)
  const RED = '255,0,0'
  await ask(session, [
    {
      css: 'body { min-height: 3000px } body::after { content: ""; position: fixed; inset: 0; background: rgb(255, 0, 0) }',
    },
  ])
  await session.chrome.evaluate(() => window.gui.setViewport('laptop'))
  const filled = async () => (await session.app.evaluate(drawnColours))?.every((c) => c === RED)
  await waitFor(
    async () =>
      (await session.state()).preview.frame !== null &&
      (await resting(session)) &&
      (await filled()),
    'the laptop frame, filled by the page',
  )

  await session.app.evaluate(reloadDuringNextCapture)
  const [shot] = await ask(session, [{ name: 'preview_screenshot', args: { fullPage: true } }])
  await waitFor(filled, 'the page filling the laptop frame after the screenshot', {
    timeout: 10_000,
  })
  expect(await viewport(session)).toBe('laptop')
  // Taken again once the page reloaded.
  expect(shot.isError, JSON.stringify(shot)).not.toBe(true)
  expect(shot.content.some((item) => item.type === 'image')).toBe(true)
})
