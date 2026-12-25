import { afterAll, afterEach, describe, expect, mock, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Events } from '../src/shared/ipc'
import type { PickOverlayState, Rect } from '../src/shared/types'
import { ELECTRON_EXPORTS } from './electron-stand-in'

type Op =
  | { kind: 'send'; state: PickOverlayState }
  | { kind: 'bounds'; rect: Rect }
  | { kind: 'visible'; visible: boolean }
  | { kind: 'focus' }

const userData = await mkdtemp(join(tmpdir(), 'gui-picker-flash-'))
let reducedMotion = false
let ops: Op[] = []
let loads = 0
let failLoad = false

class FakeWebContents extends EventEmitter {
  private destroyed = false
  loading = false
  isLoading = () => this.loading
  setWindowOpenHandler = () => undefined
  isDestroyed = () => this.destroyed
  getURL = () => 'file:///pick.html'
  loadURL = async () => undefined
  loadFile = async () => {
    loads++
    if (failLoad) throw new Error('ERR_FAILED')
  }
  reload = () => undefined
  paste = () => undefined
  pasteAndMatchStyle = () => undefined
  focus = () => {
    ops.push({ kind: 'focus' })
  }
  send = (channel: string, payload: unknown) => {
    if (channel === Events.pickState) {
      ops.push({ kind: 'send', state: structuredClone(payload as PickOverlayState) })
    }
  }
  close = () => {
    this.destroyed = true
  }
}

/** The overlay's place in the window: what's shown and where */
class FakeView {
  children: unknown[] = []
  private visible = true
  private bounds: Rect = { x: 0, y: 0, width: 0, height: 0 }
  setBackgroundColor = () => undefined
  setVisible = (visible: boolean) => {
    this.visible = visible
    ops.push({ kind: 'visible', visible })
  }
  getVisible = () => this.visible
  setBounds = (rect: Rect) => {
    this.bounds = { ...rect }
    ops.push({ kind: 'bounds', rect: { ...rect } })
  }
  getBounds = () => ({ ...this.bounds })
  addChildView = (view: unknown) => {
    this.children.push(view)
  }
}

class FakeWebContentsView {
  webContents = new FakeWebContents()
  bounds: Rect | null = null
  constructor(readonly options?: { webPreferences?: Record<string, unknown> }) {}
  setBackgroundColor = () => undefined
  setBounds = (rect: Rect) => {
    this.bounds = { ...rect }
  }
}

mock.module('electron', () => ({
  ...ELECTRON_EXPORTS,
  app: { ...ELECTRON_EXPORTS.app, isPackaged: false, getPath: () => userData },
  systemPreferences: {
    getUserDefault: () => 0.4,
    getAnimationSettings: () => ({ prefersReducedMotion: reducedMotion }),
  },
  View: FakeView,
  WebContentsView: FakeWebContentsView,
}))

const { Picker } = await import('../src/main/picker')

const FULL_BOUNDS: Rect = { x: 0, y: 80, width: 1000, height: 600 }

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

const pickers: InstanceType<typeof Picker>[] = []

function makePicker(boxImpl?: (node: number) => Promise<Rect | null>, onEarlyEscape?: () => void) {
  const inspector = {
    box: boxImpl ?? (async () => ({ x: 100, y: 120, width: 80, height: 40 })),
    nodeAt: async () => null,
    label: async () => null,
    scroll: async () => ({ x: 0, y: 0 }),
  }
  const preview = { sendInputEvent: () => undefined }
  const picker = new Picker(preview as never, inspector as never, () => 1, onEarlyEscape)
  pickers.push(picker)
  return picker
}

afterEach(() => {
  reducedMotion = false
  failLoad = false
  loads = 0
  for (const picker of pickers.splice(0)) picker.dispose()
  ops = []
})

afterAll(async () => {
  mock.module('electron', () => ELECTRON_EXPORTS)
  await rm(userData, { recursive: true, force: true })
})

describe('Picker mode transitions and flash prevention', () => {
  test('guide() defers setBounds and setVisible until mode: guide state is sent', async () => {
    const pendingBox = deferred<Rect | null>()
    const picker = makePicker(() => pendingBox.promise)
    ops = []

    expect(picker.guide(FULL_BOUNDS, 42, 'Check this button')).toBe(true)
    // Wait for scheduled refresh() to start and suspend inside inspector.box().
    await wait(15)

    // While measuring, the overlay must stay hidden and never apply bounds or flash idle/pick UI.
    expect(ops).toEqual([])
    expect(picker.view.getVisible()).toBe(false)

    // Even a resize while the first guide frame is pending must not expand or show the view yet.
    const resized: Rect = { x: 10, y: 90, width: 980, height: 580 }
    picker.setBounds(resized)
    expect(ops).toEqual([])

    pendingBox.resolve({ x: 100, y: 120, width: 80, height: 40 })
    await wait(20)

    expect(ops.map((op) => op.kind)).toEqual(['send', 'bounds', 'visible'])
    const sent = ops[0]
    expect(sent?.kind).toBe('send')
    if (sent?.kind === 'send') {
      expect(sent.state.mode).toBe('guide')
      expect(sent.state.guide?.caption).toBe('Check this button')
      expect(sent.state.guide?.rect).toEqual({ x: 100, y: 120, width: 80, height: 40 })
      expect(sent.state.guide?.leaving).toBe(false)
    }
    expect(ops[1]).toEqual({ kind: 'bounds', rect: resized })
    expect(ops[2]).toEqual({ kind: 'visible', visible: true })
  })

  test('start() sends mode: pick before showing, and stop() sends mode: idle before next guide', async () => {
    const picker = makePicker()
    ops = []

    picker.start(FULL_BOUNDS, null)
    const firstSend = ops.findIndex((op) => op.kind === 'send')
    const firstShow = ops.findIndex((op) => op.kind === 'visible' && op.visible)
    expect(firstSend).toBeGreaterThanOrEqual(0)
    expect(firstShow).toBeGreaterThan(firstSend)
    const startSend = ops[firstSend]
    if (startSend?.kind === 'send') {
      expect(startSend.state.mode).toBe('pick')
      expect(startSend.state.run).toBe(1)
    }

    ops = []
    picker.stop()
    expect(ops).toContainEqual({ kind: 'visible', visible: false })
    const stopSend = ops.find((op) => op.kind === 'send')
    expect(stopSend?.kind).toBe('send')
    if (stopSend?.kind === 'send') {
      expect(stopSend.state.mode).toBe('idle')
    }
  })

  test('hasCaption, hasGuideNode, and guideShowAt reflect and preserve pointer state', async () => {
    const picker = makePicker()
    expect(picker.hasCaption).toBe(false)
    expect(picker.hasGuideNode).toBe(false)

    picker.guide(FULL_BOUNDS, null, null)
    expect(picker.hasCaption).toBe(false)
    expect(picker.hasGuideNode).toBe(false)

    // No shownAt yet: guideShowAt places cursor immediately with glide 0.
    ops = []
    picker.guideShowAt({ x: 250, y: 180 })
    await wait(20)
    const first = ops.find((op) => op.kind === 'send')
    expect(first?.kind).toBe('send')
    if (first?.kind === 'send') {
      expect(first.state.guide?.cursor).toEqual({ x: 250, y: 180 })
      expect(first.state.guide?.glide).toBe(0)
    }

    // Already shown: guideShowAt leaves cursor alone.
    ops = []
    picker.guideShowAt({ x: 500, y: 400 })
    await wait(20)
    expect(ops.filter((op) => op.kind === 'send')).toEqual([])

    picker.guide(FULL_BOUNDS, 99, 'Caption text')
    expect(picker.hasCaption).toBe(true)
    expect(picker.hasGuideNode).toBe(true)
  })

  test('fadeOutGuide sets leaving: true then ends guide, and cancels on new input', async () => {
    const picker = makePicker()
    picker.guide(FULL_BOUNDS, null, null)
    picker.guideCursor({ x: 120, y: 140 }, 0)
    await wait(20)

    // Start fading out, then interrupt with guideCursor: must stay alive and clear leaving.
    ops = []
    picker.fadeOutGuide(40)
    await wait(15)
    const leavingSend = ops.find((op) => op.kind === 'send')
    expect(leavingSend?.kind).toBe('send')
    if (leavingSend?.kind === 'send') {
      expect(leavingSend.state.guide?.leaving).toBe(true)
    }

    ops = []
    picker.guideCursor({ x: 220, y: 240 }, 0)
    await wait(60)
    expect(picker.guiding).toBe(true)
    const resumed = ops.find((op) => op.kind === 'send')
    expect(resumed?.kind).toBe('send')
    if (resumed?.kind === 'send') {
      expect(resumed.state.guide?.leaving).toBe(false)
      expect(resumed.state.guide?.cursor).toEqual({ x: 220, y: 240 })
    }

    // Now let fadeOutGuide finish uninterrupted.
    ops = []
    picker.fadeOutGuide(30)
    await wait(60)
    expect(picker.guiding).toBe(false)
    expect(picker.view.getVisible()).toBe(false)
    const lastSend = [...ops].reverse().find((op) => op.kind === 'send')
    expect(lastSend?.kind).toBe('send')
    if (lastSend?.kind === 'send') {
      expect(lastSend.state.mode).toBe('idle')
    }
  })

  test('fadeOutGuide ends immediately when reduced motion is preferred', async () => {
    reducedMotion = true
    const picker = makePicker()
    picker.guide(FULL_BOUNDS, null, 'Step')
    await wait(20)

    ops = []
    picker.fadeOutGuide(160)
    expect(picker.guiding).toBe(false)
    expect(picker.view.getVisible()).toBe(false)
    const sent = ops.find((op) => op.kind === 'send')
    expect(sent?.kind).toBe('send')
    if (sent?.kind === 'send') {
      expect(sent.state.mode).toBe('idle')
    }
  })

  test('followScroll refreshes active guide outlines at ~60fps during agent scrolling', async () => {
    let calls = 0
    const picker = makePicker(async () => {
      calls++
      return { x: 100, y: 120 - calls * 5, width: 80, height: 40 }
    })
    picker.guide(FULL_BOUNDS, 5, 'Following')
    await wait(20)
    const before = calls

    picker.followScroll(100)
    await wait(110)

    // Without followScroll, IDLE_REFRESH_MS (250ms) would produce 0 refreshes in 110ms.
    expect(calls - before).toBeGreaterThanOrEqual(3)
  })
})

describe('the overlay is made on first use', () => {
  test('a tab that never picks never makes it', async () => {
    const picker = makePicker()
    // What a tab tells its overlay as it opens, and as a pick comes from the phone.
    picker.setComments(true)
    picker.setOutlined([
      { id: 'a', kind: 'region', number: 1, area: { x: 0, y: 0, width: 9, height: 9 } },
    ])
    picker.setBounds(FULL_BOUNDS)
    picker.endGuide()
    picker.stop()
    await wait(20)
    expect(loads).toBe(0)
    // Not even an empty one: a window's contents without a page keep Playwright waiting for ever.
    expect(picker.view.children).toHaveLength(0)
  })

  test('it fills its place in the window, and follows its size', () => {
    const picker = makePicker()
    const place = picker.view as unknown as FakeView
    picker.setBounds(FULL_BOUNDS)
    picker.load()
    const [overlay] = place.children as FakeWebContentsView[]
    expect(place.children).toHaveLength(1)
    picker.start(FULL_BOUNDS, null)
    expect(place.getBounds()).toEqual(FULL_BOUNDS)
    expect(overlay?.bounds).toEqual({ x: 0, y: 0, width: 1000, height: 600 })
    picker.setBounds({ x: 40, y: 80, width: 500, height: 300 })
    expect(overlay?.bounds).toEqual({ x: 0, y: 0, width: 500, height: 300 })
  })

  test('picking loads it before the overlay shows, and only once', async () => {
    const picker = makePicker()
    const view = picker.view as unknown as FakeView
    const loadsWhenShown: number[] = []
    const setVisible = view.setVisible
    view.setVisible = (visible) => {
      if (visible) loadsWhenShown.push(loads)
      setVisible(visible)
    }
    picker.start(FULL_BOUNDS, null)
    picker.stop()
    picker.start(FULL_BOUNDS, null)
    expect(loadsWhenShown).toEqual([1, 1])
    // The pointer had come to the button first: it's the same load.
    picker.load()
    expect(loads).toBe(1)
  })

  test("the agent's first step loads it at once, and is drawn as the page comes", async () => {
    const box = deferred<Rect | null>()
    const picker = makePicker(() => box.promise)
    picker.guide(FULL_BOUNDS, 7, 'Look here')
    // Not only once the step is measured
    expect(loads).toBe(1)
    box.resolve({ x: 100, y: 120, width: 80, height: 40 })
    await wait(20)
    picker.guideCursor({ x: 140, y: 140 })
    await wait(20)

    // All of that went to a page that wasn't there yet.
    ops = []
    picker.contents?.emit('did-finish-load')
    await wait(20)
    const sent = ops.find((op) => op.kind === 'send')
    expect(sent?.kind === 'send' && sent.state.guide).toMatchObject({
      caption: 'Look here',
      cursor: { x: 140, y: 140 },
      step: 1,
      clicks: 0,
    })
  })

  test('a load that failed is tried again by the next use', async () => {
    const picker = makePicker()
    const { error } = console
    console.error = () => undefined
    try {
      failLoad = true
      picker.start(FULL_BOUNDS, null)
      await wait(5)
    } finally {
      console.error = error
    }
    failLoad = false
    picker.stop()
    picker.start(FULL_BOUNDS, null)
    expect(loads).toBe(2)
  })

  test('only picking gives it the keyboard, never its page loading', async () => {
    const picker = makePicker()
    const focused = () => ops.filter((op) => op.kind === 'focus').length
    // The pointer passes Design mode's button, then the agent points at something.
    picker.load()
    picker.guide(FULL_BOUNDS, 7, 'Look here')
    picker.guideCursor({ x: 140, y: 140 })
    picker.contents?.emit('did-finish-load')
    await wait(20)
    expect(focused()).toBe(0)
    // Electron gives a page that loads the keyboard, unless it's told not to.
    const [overlay] = (picker.view as unknown as FakeView).children as FakeWebContentsView[]
    expect(overlay?.options?.webPreferences?.focusOnNavigation).toBe(false)

    picker.start(FULL_BOUNDS, null)
    expect(focused()).toBe(1)
  })

  test('Esc ends picking while its page still loads; then the page hears it', () => {
    let escapes = 0
    const picker = makePicker(undefined, () => escapes++)
    const contents = () => picker.contents as unknown as FakeWebContents
    /** Whether the page gets the key */
    const press = (key: string, type = 'keyDown') => {
      let heard = true
      contents().emit(
        'before-input-event',
        { preventDefault: () => (heard = false) },
        { type, key },
      )
      return heard
    }
    picker.load()
    contents().loading = true
    expect(press('Escape')).toBe(true)
    picker.start(FULL_BOUNDS, null)
    expect(press('a')).toBe(true)
    expect(press('Escape', 'keyUp')).toBe(true)
    expect(escapes).toBe(0)
    expect(press('Escape')).toBe(false)
    expect(escapes).toBe(1)
    contents().loading = false
    expect(press('Escape')).toBe(true)
    expect(escapes).toBe(1)
  })

  test('a closed tab loads nothing', () => {
    const picker = makePicker()
    picker.dispose()
    picker.load()
    expect(loads).toBe(0)
  })
})
