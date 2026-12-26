import { afterAll, beforeEach, expect, test } from 'bun:test'

// The conversation's glide to its new end (src/renderer/src/chat/end-glide.ts), on a page made
// of the few numbers it reads, with frames run by hand.

const FRAME = 1000 / 60
let frames: ((now: number) => void)[] = []
let now = 0
const media = { matches: false }
const page = {
  visibilityState: 'visible',
  querySelector: () => text,
  addEventListener: () => {},
}
const text = { offsetHeight: 20, closest: () => form }
const column = {}
const form = { offsetHeight: 100, parentElement: column }

/** What the test stands in for, to put back: other tests share this process. */
const globals = globalThis as Record<string, unknown>
const names = ['window', 'document', 'matchMedia', 'requestAnimationFrame', 'HTMLElement'] as const
const before = names.map((name) => [name, Object.getOwnPropertyDescriptor(globals, name)] as const)
Object.assign(globals, {
  window: { gui: new Proxy({}, { get: () => () => Promise.resolve({}) }) },
  document: page,
  matchMedia: () => media,
  requestAnimationFrame: (run: (now: number) => void) => frames.push(run),
  HTMLElement: class {},
})

const { EndGlide } = await import('../src/renderer/src/chat/end-glide')

afterAll(() => {
  for (const [name, was] of before) {
    if (was) Object.defineProperty(globals, name, was)
    else delete globals[name]
  }
})

beforeEach(() => {
  frames = []
  media.matches = false
  page.visibilityState = 'visible'
})

/** A conversation 1000 px long in a view of 400, at its end. */
function conversation() {
  let top = 600
  const el = {
    scrollHeight: 1000,
    clientHeight: 400,
    offsetHeight: 400,
    parentElement: column,
    style: {} as Record<string, string>,
    over: false,
    /** How often its scroll position was set */
    moves: 0,
    toggleAttribute: (_name: string, on: boolean) => {
      el.over = on
    },
    get scrollTop() {
      return top
    },
    set scrollTop(to: number) {
      el.moves++
      top = Math.max(0, Math.min(to, el.scrollHeight - el.clientHeight))
    },
  }
  const ref = <T>(current: unknown) => ({ current: current as T })
  const stick = { current: true }
  const glide = new EndGlide(ref<HTMLElement>(el), ref<HTMLElement>({ style: {} }), stick)
  glide.resized(false)
  /** Something 60 px tall arrives in it, and what was there stays where it was. */
  const arrive = async () => {
    const from = el.scrollTop
    el.scrollHeight += 60
    glide.arrived(() => from)
    glide.toEnd()
    await Promise.resolve()
  }
  return { el, glide, arrive }
}

function frame() {
  // The glide's start is by the real clock.
  now = Math.max(now, performance.now()) + FRAME
  const due = frames
  frames = []
  for (const run of due) run(now)
}

/** Every place it's drawn at until no more frames are asked for. */
function play(el: { scrollTop: number }) {
  const places = [el.scrollTop]
  while (frames.length > 0 && places.length < 200) {
    frame()
    places.push(el.scrollTop)
  }
  return places
}

test('what was there glides to its new end, a frame at a time', async () => {
  const { el, glide, arrive } = conversation()
  await arrive()
  expect(glide.gliding).toBe(true)
  const places = play(el)
  expect(places[0]).toBe(600)
  expect(places.at(-1)).toBe(660)
  expect(places.length).toBeGreaterThan(15)
  for (let i = 1; i < places.length; i++) {
    expect(places[i] ?? 0).toBeGreaterThanOrEqual(places[i - 1] ?? 0)
  }
  expect(glide.gliding).toBe(false)
})

test('a chat out of sight is at its end at once, without a frame', async () => {
  page.visibilityState = 'hidden'
  const { el, glide, arrive } = conversation()
  await arrive()
  expect(frames).toHaveLength(0)
  expect(glide.gliding).toBe(false)
  expect(el.scrollTop).toBe(660)
  // Nor when something arrives in the composer under it.
  form.offsetHeight += 30
  el.clientHeight -= 30
  glide.resized(false)
  form.offsetHeight -= 30
  expect(frames).toHaveLength(0)
  expect(el.over).toBe(false)
})

test('with reduced motion it is there at once, without a frame', async () => {
  media.matches = true
  const { el, glide, arrive } = conversation()
  await arrive()
  expect(frames).toHaveLength(0)
  expect(el.scrollTop).toBe(660)
  // Nor when something arrives in the composer under it.
  form.offsetHeight += 30
  el.clientHeight -= 30
  glide.resized(false)
  form.offsetHeight -= 30
  expect(frames).toHaveLength(0)
  expect(el.over).toBe(false)
})

test('while it reaches over the composer it says so, for its edge to show what is under it', () => {
  const { el, glide } = conversation()
  // A notice, 30 px tall.
  form.offsetHeight += 30
  el.clientHeight -= 30
  glide.resized(false)
  expect(el.over).toBe(true)
  expect(el.style.marginBottom).toBe('-30px')
  expect(el.style.paddingBottom).toContain('30px')
  play(el)
  form.offsetHeight -= 30
  expect(el.over).toBe(false)
  expect(el.style.marginBottom).toBe('')
  expect(el.style.paddingBottom).toBe('')
})
