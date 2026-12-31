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
const names = [
  'window',
  'document',
  'matchMedia',
  'requestAnimationFrame',
  'HTMLElement',
  'CSS',
] as const
const before = names.map((name) => [name, Object.getOwnPropertyDescriptor(globals, name)] as const)
Object.assign(globals, {
  window: { gui: new Proxy({}, { get: () => () => Promise.resolve({}) }) },
  document: page,
  matchMedia: () => media,
  requestAnimationFrame: (run: (now: number) => void) => frames.push(run),
  HTMLElement: class {},
  CSS: { escape: (id: string) => id },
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
    querySelector: (selector: string) => cards.get(selector) ?? null,
  }
  const cards = new Map<string, unknown>()
  const rows = {}
  const ref = <T>(current: unknown) => ({ current: current as T })
  const stick = { current: true }
  const glide = new EndGlide(
    ref<HTMLElement>(el),
    ref<HTMLElement>({ style: {}, firstElementChild: rows }),
    stick,
  )
  glide.resized(false)
  /** Something 60 px tall arrives in it, and what was there stays where it was. */
  const arrive = async () => {
    const from = el.scrollTop
    el.scrollHeight += 60
    glide.arrived(() => from)
    glide.toEnd()
    await Promise.resolve()
  }
  /** A card `height` tall comes up at its end and waits, in its turn and its row. */
  const ask = (id: string, height: number) => {
    const inside = (offsetTop: number, offsetParent: unknown) =>
      Object.assign(new (globals.HTMLElement as new () => object)(), {
        offsetTop,
        offsetParent,
        offsetHeight: height,
      })
    // The room over the first turn, and under the last.
    const turn = inside(el.scrollHeight - 28 - 16 - 50, rows)
    cards.set(`[data-permission="${id}"]`, inside(0, inside(50, turn)))
    el.scrollHeight += height
    glide.stopAt(id)
    glide.toEnd()
    return turn
  }
  /** As a reply streams, a line at a time. */
  const say = (lines: number) => {
    for (let line = 0; line < lines; line++) {
      el.scrollHeight += 20
      glide.toEnd()
    }
  }
  return { el, glide, arrive, ask, say }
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

/** Where the card at the end of `conversation` is as far up as it goes: 12 px below the view's top. */
const CARD = 1000 - 28 - 12

test('what is said below a waiting card pushes it up to the top of the view, and no further', () => {
  const { el, glide, ask, say } = conversation()
  ask('build', 130)
  expect(el.scrollTop).toBe(730)
  say(5)
  expect(el.scrollTop).toBe(830)
  say(60)
  expect(el.scrollTop).toBe(CARD)
  // Answered, it follows the end again.
  glide.stopAt(null)
  glide.toEnd()
  expect(el.scrollTop).toBe(el.scrollHeight - 400)
})

test('with several cards waiting it stops at the one it’s told, then at the next', () => {
  const { el, glide, ask, say } = conversation()
  ask('build', 130)
  say(5)
  ask('remove', 130)
  glide.stopAt('build')
  say(60)
  expect(el.scrollTop).toBe(CARD)
  glide.stopAt('remove')
  glide.toEnd()
  expect(el.scrollTop).toBe(CARD + 130 + 100)
})

test('of a waiting card taller than the view, its end stays in sight: its answers are there', () => {
  const { el, ask, say } = conversation()
  ask('build', 600)
  const atEnd = el.scrollTop
  expect(atEnd).toBe(el.scrollHeight - 400)
  say(60)
  expect(el.scrollTop).toBe(atEnd)
  // So it does in a view that gets too small for the card.
  const small = conversation()
  small.ask('build', 130)
  small.say(60)
  small.el.clientHeight = 100
  small.glide.toEnd()
  expect(small.el.scrollTop).toBe(CARD + 12 + 130 + 28 - 100)
})

test('scrolled past a waiting card it follows the end again; above it, it doesn’t', () => {
  const { el, glide, ask, say } = conversation()
  const turn = ask('build', 130)
  say(60)
  /** As the transcript hears of it */
  const scroll = (top: number) => {
    glide.scrolledTo(top)
    glide.shown = top
  }
  scroll(CARD - 300)
  scroll(CARD - 200)
  say(1)
  expect(el.scrollTop).toBe(CARD)
  // Where it was put, while the pointer is down: what's above the card has just folded.
  turn.offsetTop -= 40
  scroll(CARD)
  say(1)
  expect(el.scrollTop).toBe(CARD - 40)
  scroll(CARD + 200)
  say(1)
  expect(el.scrollTop).toBe(el.scrollHeight - 400)
})

test('something that arrives below a waiting card doesn’t move it', async () => {
  const { el, ask, say, arrive } = conversation()
  ask('build', 130)
  say(60)
  await arrive()
  expect(new Set(play(el))).toEqual(new Set([CARD]))
})

test('a waiting card that isn’t drawn holds nothing back', () => {
  const { el, glide, say } = conversation()
  glide.stopAt('elsewhere')
  say(60)
  expect(el.scrollTop).toBe(el.scrollHeight - 400)
})
