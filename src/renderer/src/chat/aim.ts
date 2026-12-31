import { type PointerEvent, type RefObject, useEffect, useRef } from 'react'
import { ANSWER_AFTER_MS } from '../../../shared/types'

/*
 * What a press on a waiting card was meant for. A card comes up by itself, and moves as others
 * come and go around it: a click aimed at one card's Allow can land on the next one's. So a press
 * counts only on what was on screen half a second before, and only if nothing else that can be
 * pressed has been under the pointer since. One that doesn't count does nothing at all.
 *
 * Where the card is going by itself costs no clicks: a card that slid away and back, or moves as
 * a reply streams, is still the one they aimed at.
 */

interface Box {
  left: number
  top: number
  right: number
  bottom: number
}

/** How long it's kept what was where. A busy page hears of a click a while after it was made. */
const KEPT_MS = 5000

/** What could be pressed on the page, and where, as it changed. */
export class Places<Control> {
  private readonly shots: { at: number; boxes: ReadonlyMap<Control, Box> }[] = []

  /** From `at` on, these are on screen, there, until the next time. */
  record(at: number, boxes: ReadonlyMap<Control, Box>) {
    this.shots.push({ at, boxes })
    // The last one before that is what was there at the time.
    while (this.shots.length > 1 && this.shots[1].at < at - KEPT_MS) this.shots.shift()
  }

  /** Whether a press on `control`, made at `at` on that point of the page, was meant for it. */
  meant(control: Control, x: number, y: number, at: number) {
    const from = this.shots.findLastIndex((shot) => shot.at <= at - ANSWER_AFTER_MS)
    if (from < 0 || !this.shots[from].boxes.has(control)) return false
    return !this.shots
      .slice(from)
      .some(({ boxes }) =>
        [...boxes].some(
          ([other, box]) =>
            other !== control && x >= box.left && x <= box.right && y >= box.top && y <= box.bottom,
        ),
      )
  }
}

const PRESSABLE = 'button, a[href], input, select, summary, [role="option"], [role="menuitem"]'

/** A long list whose parts lie one under the other, so that those in view are found quickly. */
const STACKED = '[data-stacked]'
/** How far a part may reach out of its place: the gap between two, one that slides in. */
const NEAR = 200

/** The parts of a stacked list that are in view, or near it. */
export function partsInView(list: Pick<Element, 'children'>, clip: Pick<Box, 'top' | 'bottom'>) {
  const parts = list.children
  // The first that ends below the view's top. One that isn't shown has no place: the next has.
  let from = 0
  let to = parts.length
  while (from < to) {
    const middle = (from + to) >> 1
    let shown = middle
    let box = parts[shown].getBoundingClientRect()
    while (box.width === 0 && shown + 1 < to) box = parts[++shown].getBoundingClientRect()
    if (box.width > 0 && box.bottom < clip.top - NEAR) from = shown + 1
    else to = middle
  }
  const found: Element[] = []
  for (; from < parts.length; from++) {
    const { width, top } = parts[from].getBoundingClientRect()
    if (width > 0 && top > clip.bottom + NEAR) break
    found.push(parts[from])
  }
  return found
}

/** Every control in `element`, but for those in parts of a stacked list that are out of view. */
function eachControl(element: Element, clip: Box | null, take: (control: Element) => void) {
  if (element.matches(PRESSABLE)) take(element)
  if (clip && element.matches(STACKED))
    for (const part of partsInView(element, clip)) eachControl(part, clip, take)
  else if (clip && element.querySelector(STACKED))
    for (const child of element.children) eachControl(child, clip, take)
  else for (const control of element.querySelectorAll(PRESSABLE)) take(control)
}

/** Controls go by number in what's kept: the elements of turns scrolled away would stay with it. */
const numbers = new WeakMap<Element, number>()
let numbered = 0
function numberOf(control: Element) {
  const number = numbers.get(control) ?? ++numbered
  numbers.set(control, number)
  return number
}

/** What of the page's controls is in view, by at least half its height. */
function controlsInView() {
  const boxes = new Map<number, Box>()
  if (document.hidden) return boxes
  const take = (clip: Box | null) => (control: Element) => {
    const { left, right, top, bottom } = control.getBoundingClientRect()
    if (right === left || bottom === top) return
    const box = { left, right, top, bottom }
    if (clip) {
      box.top = Math.max(top, clip.top)
      box.bottom = Math.min(bottom, clip.bottom)
      if (box.bottom - box.top < (bottom - top) / 2) return
    }
    boxes.set(numberOf(control), box)
  }
  const view = document.querySelector('[data-transcript]')
  if (!view) return boxes
  const clip = view.getBoundingClientRect()
  eachControl(view, clip, take(clip))
  // And all that's around it.
  const around = take(null)
  for (let inner = view; inner.parentElement; inner = inner.parentElement)
    for (const beside of inner.parentElement.children)
      if (beside !== inner) eachControl(beside, null, around)
  return boxes
}

/** What was where, for all the cards that wait. */
let places: Places<number> | null = null
let cards = 0
let frame = 0

const look = () => places?.record(performance.now(), controlsInView())

/** Looks again once it has been drawn: the second frame begins after the first is on screen. */
function changed() {
  if (frame) return
  frame = requestAnimationFrame(() => {
    frame = requestAnimationFrame(() => {
      frame = 0
      look()
    })
  })
}

/** Keeps what is where on the page while a card waits, until the returned stop. */
function keepPlaces() {
  if (++cards === 1) {
    places = new Places()
    window.addEventListener('scroll', changed, true)
    window.addEventListener('pointerdown', look)
    document.addEventListener('visibilitychange', changed)
  }
  changed()
  return () => {
    if (--cards > 0) return
    places = null
    cancelAnimationFrame(frame)
    frame = 0
    window.removeEventListener('scroll', changed, true)
    window.removeEventListener('pointerdown', look)
    document.removeEventListener('visibilitychange', changed)
  }
}

/**
 * For a card that waits for an answer (`waiting`): handlers for its element, which keep a press
 * that was meant for something else from its buttons. Keys and screen readers press what they're
 * on, so theirs always count.
 */
export function useAim(card: RefObject<HTMLElement | null>, waiting: boolean) {
  /** The pointer whose press didn't count, until it's down again */
  const missed = useRef<number | null>(null)

  useEffect(() => {
    if (!waiting) return
    const stop = keepPlaces()
    // Whatever moves the card changes the height of what it's in, or scrolls it.
    const sizes = new ResizeObserver(changed)
    const view = card.current?.closest('[data-transcript]')
    for (const element of [card.current, card.current?.closest('article'), view])
      if (element) sizes.observe(element)
    if (view?.firstElementChild) sizes.observe(view.firstElementChild)
    return () => {
      sizes.disconnect()
      stop()
    }
  }, [card, waiting])

  return {
    onPointerDownCapture: (event: PointerEvent) => {
      const control = (event.target as Element).closest(PRESSABLE)
      const { clientX, clientY, timeStamp } = event
      const meant = !control || places?.meant(numberOf(control), clientX, clientY, timeStamp)
      missed.current = meant ? null : event.pointerId
    },
    // Or it would take the keyboard, and the next Return would answer.
    onMouseDownCapture: (event: { preventDefault(): void }) => {
      if (missed.current !== null) event.preventDefault()
    },
    onClickCapture: (event: { nativeEvent: Event; stopPropagation(): void }) => {
      // A click no pointer made has an id of its own.
      const { pointerId } = event.nativeEvent as globalThis.PointerEvent
      if (missed.current !== null && pointerId === missed.current) event.stopPropagation()
    },
  }
}
