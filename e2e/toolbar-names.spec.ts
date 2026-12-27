import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import { sleep, waitFor } from './helpers/env'
import type { GuiSession } from './helpers/session'
import { expect, test } from './helpers/test'

// A toolbar toggle that's on shows its name beside its icon (src/renderer/src/app/tool-toggle.tsx):
// Design mode, Rulers and Voice mode. The name opens and closes on a spring, gives way first
// when the toolbar is short of room, and the toolbar fits by where a name is going, never by a
// width it passes (toolbar-fit.ts). These record every frame of the toolbar in the chrome page.

const TOOLS = ['rulers', 'select', 'voice'] as const
type Tool = (typeof TOOLS)[number]

interface Name {
  /** How wide it's drawn, in px */
  width: number
  /** Its whole width */
  full: number
  /** On its way open or closed */
  moving: boolean
}

interface Frame {
  names: Partial<Record<Tool, Name>>
  /** The toolbar's buttons that show, by name, in order */
  buttons: string[]
}

interface Store {
  guiNameFrames?: Frame[]
  guiNameRecording?: boolean
}

/**
 * Runs in the chrome page: the toolbar's names and the buttons it shows, as laid out now (a
 * name's own width, not scaled by a button's press).
 */
function readToolbar(): Frame {
  const bar = document.querySelector('[data-fit-name]')?.closest('header')
  const names: Frame['names'] = {}
  for (const el of bar?.querySelectorAll<HTMLElement>('[data-fit-name]') ?? []) {
    names[el.dataset.fitName as 'select'] = {
      width: Math.round(Number.parseFloat(getComputedStyle(el).width) * 100) / 100,
      full: Number(el.dataset.fitFull),
      moving: el.dataset.fitTo !== undefined,
    }
  }
  const buttons = [...(bar?.querySelectorAll('button') ?? [])]
    .filter((button) => button.getClientRects().length > 0)
    .map((button) => button.getAttribute('aria-label') ?? button.textContent?.trim() ?? '')
  return { names, buttons }
}

/**
 * Runs in the chrome page: records the toolbar by `read` as it is now, then every frame until
 * stopped.
 */
function startRecording(read: () => Frame) {
  const store = globalThis as unknown as Store
  const frames: Frame[] = [read()]
  store.guiNameFrames = frames
  store.guiNameRecording = true
  const record = () => {
    frames.push(read())
    if (store.guiNameRecording) requestAnimationFrame(record)
  }
  requestAnimationFrame(record)
}

function stopRecording() {
  const store = globalThis as unknown as Store
  store.guiNameRecording = false
  return store.guiNameFrames ?? []
}

const toolbarNow = (chrome: Page) => chrome.evaluate(readToolbar)

/** Two frames of the chrome page: what was waiting to be fitted or drawn has been. */
const nextFrames = (chrome: Page) =>
  chrome.evaluate(
    () =>
      new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))),
  )

/** Every name at rest, open or closed: the toolbar as it stays. */
async function settled(session: GuiSession) {
  await nextFrames(session.chrome)
  return waitFor(async () => {
    const now = await toolbarNow(session.chrome)
    const names = Object.values(now.names)
    return names.length > 0 && names.every((name) => !name.moving) ? now : null
  }, 'the names at rest')
}

/** Every frame of the toolbar while `act` plays out, until its names are at rest. */
async function record(session: GuiSession, act: () => Promise<unknown>) {
  // Both functions go to the page as they are: the recorder calls the reader every frame.
  await session.chrome.evaluate(`(${String(startRecording)})(${String(readToolbar)})`)
  await act()
  await settled(session)
  // A few frames at rest, to see that nothing moves after it.
  await sleep(150)
  return session.chrome.evaluate(stopRecording)
}

/** Each width `tool`'s name was drawn at, in order, each once. */
function widths(frames: Frame[], tool: Tool) {
  return frames
    .map((frame) => frame.names[tool]?.width)
    .filter((width): width is number => width !== undefined)
    .filter((width, i, list) => i === 0 || width !== list[i - 1])
}

/** The name went only one way, from where it was to `end`: no turning back, no jitter. */
function expectOneWay(seen: number[], end: number) {
  const up = end >= (seen[0] ?? 0)
  for (let i = 1; i < seen.length; i++) {
    const step = (seen[i] ?? 0) - (seen[i - 1] ?? 0)
    expect(up ? step : -step).toBeGreaterThan(0)
  }
  expect(seen.at(-1)).toBe(end)
}

/** The buttons were the same in every frame: no tool went into "…" or came back, even for one. */
function expectSteady(frames: Frame[]) {
  const first = frames[0]?.buttons
  expect(first).toBeTruthy()
  for (const frame of frames) expect(frame.buttons).toEqual(first)
}

async function resize(session: GuiSession, width: number) {
  await session.app.evaluate(({ BrowserWindow }, width) => {
    const win = BrowserWindow.getAllWindows()[0]
    const [, height] = win?.getContentSize() ?? []
    win?.setContentSize(width, height ?? 800)
  }, width)
  await waitFor(
    async () => (await session.chrome.evaluate(() => window.innerWidth)) === width,
    `a ${width}px window`,
  )
  return settled(session)
}

/**
 * Main has `label` on or off (`inMain`), and then so does the toolbar that shows it: main's
 * state reaches the page a moment after main has it.
 */
async function shown(
  session: GuiSession,
  label: string,
  pressed: boolean,
  inMain: () => Promise<boolean>,
) {
  await waitFor(inMain, `${label} ${pressed ? 'on' : 'off'}`)
  await expect(
    session.chrome.getByRole('banner').getByRole('button', { name: label, exact: true }),
  ).toHaveAttribute('aria-pressed', String(pressed))
}

const designOn = (session: GuiSession, on: boolean) =>
  shown(session, 'Design mode', on, async () => (await session.state()).preview.selecting === on)

async function toggleDesign(session: GuiSession, on: boolean) {
  await session.chrome.evaluate(() => window.gui.toggleSelect())
  await designOn(session, on)
}

/**
 * Voice mode's test doors (src/main/voice.ts): a transcriber that's ready and hears nothing,
 * and a moment of silence where the microphone would be. Voice mode can be on in a test then,
 * with no microphone anywhere.
 */
function voiceDoors() {
  const doors = mkdtempSync(join(tmpdir(), 'gui-toolbar-names-'))
  const helper = join(doors, 'gui-transcribe')
  writeFileSync(helper, `#!/bin/sh\necho '{"ready":true}'\ncat >/dev/null\n`)
  chmodSync(helper, 0o755)
  // Half a second of silence: 48 kHz mono 16-bit PCM.
  const samples = 24_000
  const wav = Buffer.alloc(44 + samples * 2)
  wav.write('RIFF', 0)
  wav.writeUInt32LE(wav.length - 8, 4)
  wav.write('WAVE', 8)
  wav.write('fmt ', 12)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(48_000, 24)
  wav.writeUInt32LE(96_000, 28)
  wav.writeUInt16LE(2, 32)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36)
  wav.writeUInt32LE(samples * 2, 40)
  const audio = join(doors, 'silence.wav')
  writeFileSync(audio, wav)
  return { doors, env: { GUI_E2E_VOICE_HELPER: helper, GUI_E2E_VOICE_AUDIO: audio } }
}

test('a toggle that’s on shows its name beside its icon, and only while it’s on', async ({
  launch,
}) => {
  const { doors, env } = voiceDoors()
  try {
    const session = await launch({ fixture: 'vite', env })
    await session.waitForPreview()
    const bar = session.chrome.getByRole('banner')
    const design = bar.getByRole('button', { name: 'Design mode', exact: true })
    const rulers = bar.getByRole('button', { name: 'Rulers', exact: true })
    const voice = bar.getByRole('button', { name: 'Voice mode', exact: true })
    const square = async () =>
      Object.fromEntries(
        await Promise.all(
          [design, rulers, voice].map(async (button) => [
            await button.getAttribute('aria-label'),
            await button.evaluate((el) => (el as HTMLElement).offsetWidth),
          ]),
        ),
      )

    // At rest every tool is its icon alone, the toolbar's 28px square. Only the three toggles
    // have a name: not Screenshot, Record or the chat.
    let now = await settled(session)
    expect(Object.keys(now.names).sort()).toEqual([...TOOLS].sort())
    for (const tool of TOOLS) expect(now.names[tool]?.width).toBe(0)
    expect(await square()).toEqual({ 'Design mode': 28, Rulers: 28, 'Voice mode': 28 })
    for (const button of [design, rulers, voice])
      await expect(button).toHaveAttribute('aria-pressed', 'false')
    // Named for assistive tech and in the tooltip as before; the word beside the icon is for the eye.
    await expect(design).toHaveAttribute('title', /^Design mode \(.+\)$/)
    await expect(rulers).toHaveAttribute('title', /^Rulers \(.+\)$/)
    await expect(voice).toHaveAttribute('title', /^Voice mode \(.+\)$/)

    // Design mode on: its name opens beside it, from its icon to its whole width, and it alone.
    const opening = await record(session, async () => {
      await design.click()
      await designOn(session, true)
    })
    now = await settled(session)
    const full = now.names.select?.full ?? 0
    expect(full).toBeGreaterThan(30)
    expect(now.names.select?.width).toBe(full)
    expect(now.names.rulers?.width).toBe(0)
    expect(now.names.voice?.width).toBe(0)
    expectOneWay(widths(opening, 'select'), full)
    // It moved there over several frames, rather than jumping.
    expect(widths(opening, 'select').length).toBeGreaterThan(4)
    await expect(design).toHaveAttribute('aria-pressed', 'true')
    await expect(design.locator('[data-fit-name]')).toHaveText('Design')
    await expect(design.locator('[data-fit-name]')).toHaveAttribute('aria-hidden', 'true')

    // More than one can be open: Rulers, then Voice mode.
    await rulers.click()
    await shown(session, 'Rulers', true, async () => (await session.state()).preview.rulers)
    now = await settled(session)
    expect(now.names.rulers?.width).toBe(now.names.rulers?.full)
    expect(now.names.select?.width).toBe(full)
    await expect(rulers).toHaveAttribute('aria-pressed', 'true')
    await expect(voice).not.toHaveAttribute('aria-disabled', 'true')
    await voice.click()
    await shown(session, 'Voice mode', true, async () => (await session.state()).preview.voice)
    now = await settled(session)
    for (const tool of TOOLS) {
      expect(now.names[tool]?.full).toBeGreaterThan(20)
      expect(now.names[tool]?.width).toBe(now.names[tool]?.full)
    }
    await expect(voice).toHaveAttribute('aria-pressed', 'true')
    await expect(voice.locator('[data-fit-name]')).toHaveText('Voice')
    await expect(rulers.locator('[data-fit-name]')).toHaveText('Rulers')

    // Off, each closes back to its icon.
    const closing = await record(session, async () => {
      await voice.click()
      await shown(session, 'Voice mode', false, async () => !(await session.state()).preview.voice)
      if ((await session.state()).preview.selecting) await toggleDesign(session, false)
      await rulers.click()
      await shown(session, 'Rulers', false, async () => !(await session.state()).preview.rulers)
    })
    now = await settled(session)
    for (const tool of TOOLS) expect(now.names[tool]?.width).toBe(0)
    expect(await square()).toEqual({ 'Design mode': 28, Rulers: 28, 'Voice mode': 28 })
    for (const tool of TOOLS) expect(widths(closing, tool).at(-1)).toBe(0)
  } finally {
    rmSync(doors, { recursive: true, force: true })
  }
})

test('short of room, an open name gives way before any tool goes into “…”, and the fit holds still while a name moves', async ({
  launch,
}) => {
  // Docked, the chat takes the window's left side: the toolbar runs short in reach of 960px.
  const session = await launch({ fixture: 'vite', prefs: { chatSidebar: true } })
  await session.waitForPreview()
  const more = (frame: Frame) => frame.buttons.includes('More tools')
  const widest = await session.app.evaluate(({ screen }) =>
    Math.min(1440, screen.getPrimaryDisplay().workAreaSize.width),
  )
  test.skip(widest < 1200, 'This display has no room for an open name beside the chat')
  await resize(session, widest)
  await toggleDesign(session, true)
  let now = await settled(session)
  const full = now.names.select?.full ?? 0
  expect(now.names.select?.width).toBe(full)
  expect(more(now)).toBe(false)

  // Narrowing the window: the name closes at once (no movement while the window resizes), and
  // before any tool goes into "…". Design mode stays on, as its icon.
  let closedAt = 0
  for (let width = widest - 8; width >= 960; width -= 8) {
    const frames = await record(session, () => resize(session, width))
    for (const frame of frames) expect([0, full]).toContain(frame.names.select?.width)
    now = await settled(session)
    if (more(now)) break
    if (!closedAt && now.names.select?.width === 0) closedAt = width
  }
  expect(closedAt).toBeGreaterThan(0)
  expect(more(now)).toBe(true)
  expect(now.names.select?.width).toBe(0)
  expect((await session.state()).preview.selecting).toBe(true)
  await expect(
    session.chrome.getByRole('button', { name: 'Design mode', exact: true }),
  ).toHaveAttribute('aria-pressed', 'true')

  // The very edge, to the pixel: open at `edge + 1`, closed at `edge`.
  await resize(session, widest)
  await resize(session, closedAt + 8)
  expect((await settled(session)).names.select?.width).toBe(full)
  let edge = closedAt + 8
  while ((await resize(session, edge - 1)).names.select?.width === full) edge--
  edge--
  expect(edge).toBeGreaterThanOrEqual(closedAt)

  // There, turning Design mode off and on again never opens the name, not for a frame, and no
  // tool comes or goes.
  let frames = await record(session, async () => {
    await toggleDesign(session, false)
    await toggleDesign(session, true)
  })
  expectSteady(frames)
  for (const frame of frames) expect(frame.names.select?.width).toBe(0)

  // A pixel or three wider, it stays closed: no flicker at the edge.
  for (const width of [edge + 1, edge + 3, edge + 1, edge]) {
    frames = await record(session, () => resize(session, width))
    for (const frame of frames) expect(frame.names.select?.width).toBe(0)
  }
  // With room for it again, it's back.
  await resize(session, edge + 6)
  expect((await settled(session)).names.select?.width).toBe(full)
  await resize(session, edge + 1)
  expect((await settled(session)).names.select?.width).toBe(full)

  // A pixel from the edge, the name closes and opens on its spring, the toolbar's tools
  // stay as they are in every frame, and the name never turns back on its way.
  frames = await record(session, () => toggleDesign(session, false))
  expectSteady(frames)
  expectOneWay(widths(frames, 'select'), 0)
  frames = await record(session, () => toggleDesign(session, true))
  expectSteady(frames)
  expectOneWay(widths(frames, 'select'), full)
  expect(widths(frames, 'select').length).toBeGreaterThan(4)
  expect(frames.some(more)).toBe(false)

  // At the 960px minimum, docked: some tools are in "…", Design mode is its icon, and turning
  // it off and on changes nothing else, frame by frame.
  await resize(session, 960)
  frames = await record(session, async () => {
    await toggleDesign(session, false)
    await toggleDesign(session, true)
  })
  expectSteady(frames)
  expect(frames.every(more)).toBe(true)
  for (const frame of frames) expect(frame.names.select?.width).toBe(0)
})

test('with Reduce motion, a name shows and goes at once', async ({ launch }) => {
  const session = await launch({ fixture: 'vite', reducedMotion: 'reduce' })
  await session.waitForPreview()
  await settled(session)
  let frames = await record(session, () => toggleDesign(session, true))
  const full = (await settled(session)).names.select?.full ?? 0
  expect(full).toBeGreaterThan(30)
  expect(widths(frames, 'select')).toEqual([0, full])
  for (const frame of frames) expect(frame.names.select?.moving).toBe(false)
  frames = await record(session, () => toggleDesign(session, false))
  expect(widths(frames, 'select')).toEqual([full, 0])
})

test('another tab shows its names at once, without moving', async ({ launch, copyFixture }) => {
  const session = await launch({ fixture: 'vite' })
  const first = await session.waitForPreview()
  // A second project, in a tab of its own, with Design mode off.
  const copy = copyFixture('vite')
  const pkg = join(copy.root, 'package.json')
  writeFileSync(pkg, readFileSync(pkg, 'utf8').replace('"gui-e2e-vite"', '"second-vite"'))
  const { userData, root } = session.fixture
  writeFileSync(join(userData, 'trusted-projects.json'), JSON.stringify([root, copy.root]))
  await session.chrome.evaluate(() => window.gui.newTab())
  await waitFor(async () => (await session.state()).tabs.length === 2, 'a second tab')
  await session.app.evaluate(({ app }, folder) => {
    app.emit('open-file', { preventDefault: () => undefined }, folder)
  }, copy.root)
  const second = await waitFor(
    async () => {
      const state = await session.state()
      const running = state.devServer.status === 'running' && state.preview.visible
      return state.project?.root === copy.root && running ? state : null
    },
    'the second project in its tab',
    { timeout: 120_000 },
  )

  // Rulers on, which is the same in every tab, and Design mode on in the first, once its page
  // shows again (it picks on the page).
  await session.chrome.evaluate((id) => window.gui.selectTab(id), first.activeTab)
  await waitFor(async () => {
    const state = await session.state()
    return state.activeTab === first.activeTab && state.preview.visible
  }, 'tab one, its page showing')
  await session.chrome.evaluate(() => window.gui.toggleRulers())
  await shown(session, 'Rulers', true, async () => (await session.state()).preview.rulers)
  await toggleDesign(session, true)
  const now = await settled(session)
  const full = now.names.select?.full ?? 0
  const rulers = now.names.rulers?.full ?? 0
  expect(full).toBeGreaterThan(30)
  expect(now.names.rulers?.width).toBe(rulers)

  // Switching tabs shows each tab's toolbar as it is, in every frame: Rulers' name stays
  // whole, and Design mode's is whole or gone. (Leaving a tab ends Design mode there.)
  for (const tab of [second.activeTab, first.activeTab]) {
    const frames = await record(session, async () => {
      await session.chrome.evaluate((id) => window.gui.selectTab(id), tab)
      await shown(
        session,
        'Design mode',
        false,
        async () => (await session.state()).activeTab === tab,
      )
    })
    expect((await settled(session)).names.select?.width).toBe(0)
    for (const frame of frames) {
      expect([0, full]).toContain(frame.names.select?.width)
      expect(frame.names.rulers?.width).toBe(rulers)
    }
  }
})
