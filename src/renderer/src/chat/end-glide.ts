import type { RefObject } from 'react'
import { Spring } from '../../../shared/motion'
import { animateSpring, prefersReducedMotion } from '../lib/motion'
import { BLOCK_GAP, TRANSCRIPT_END, TRANSCRIPT_INSET, TURN_OVERSCAN } from './turn-layout'

/*
 * What comes and goes in one piece moves the end of the conversation, and all of it would jump
 * by as much. It glides there instead, on the default spring:
 *
 * - In the composer (a notice, the errors, queued messages, an attached image), which takes its
 *   room at once, and has to: main sizes the floating chat to it. Typing isn't part of it: a
 *   new line in the message box moves the end with the key.
 * - In the conversation itself: a sent message, which rises out of the box as what was there
 *   makes room for it, a question and its answer. Not the reply as it streams: that would never
 *   be at rest.
 *
 * As something arrives in the composer, the conversation still reaches down over it, and
 * uncovers it on its way up: cut off at once where it ends up, its last lines would blink out,
 * then slide back into view.
 *
 * Following stops at a card that waits for an answer (`stopAt`): what an agent goes on to say below
 * it would push it out of sight, and nothing would show that it waits.
 *
 * It's all scrolling and room at the end, real layout, so the transcript stays pinned however
 * much arrives in it meanwhile, and lets go as soon as the user scrolls up (`letGo`).
 */

/** The composer: how tall it is without the text in its message box, in px, and its column. */
function composer() {
  const text = document.querySelector<HTMLElement>('[data-composer]')
  const form = text?.closest('form')
  if (!text || !form) return null
  return { stack: form.offsetHeight - text.offsetHeight, column: form.parentElement }
}

export class EndGlide {
  /** How far the end is below where it's going, in px; above it, less than none */
  private readonly offset = new Spring(0)
  private stop: (() => void) | null = null
  /**
   * The scroll position on screen. Asked for in the middle of an update, the element's own may
   * be another: the message box empties first, and the taller transcript is clamped to its end.
   */
  shown = 0
  /** The composer's stack and the transcript's height, as last laid out */
  private last: { stack: number; height: number } | null = null
  /** Something is arriving in the conversation, and isn't all laid out yet */
  private arriving = false
  /** What stands above the composer: the transcript, or the half of the floating chat it's in */
  private above: HTMLElement | null = null
  /** How much has arrived in the composer for that to uncover, in px */
  private cover = 0
  /** How far that reaches over the composer, in px */
  private over = 0
  /** The waiting card that following stops at, by its item's id */
  private card: string | null = null

  constructor(
    private readonly scroller: RefObject<HTMLElement | null>,
    /** All the scroller holds */
    private readonly content: RefObject<HTMLElement | null>,
    /** The transcript is following its end, rather than where the user scrolled to */
    private readonly stick: RefObject<boolean>,
  ) {}

  /** How far short of the end it still is, in px. */
  get short() {
    return Math.max(0, this.offset.value)
  }

  /** On its way: it sets the scroll position every frame. */
  get gliding() {
    return this.stop !== null
  }

  /** Where following has it now: the end, or as near it as the glide is, but not past the card. */
  get place() {
    const el = this.scroller.current
    if (!el) return 0
    const end = el.scrollHeight - el.clientHeight - this.short
    return this.card === null ? end : Math.min(end, this.cardPlace(el, this.card))
  }

  /** Scrolls there. */
  readonly toEnd = () => {
    const el = this.scroller.current
    if (!el) return
    this.makeRoom()
    el.scrollTop = this.place
    this.shown = el.scrollTop
  }

  /** Following goes no further than this card while it waits (null: none does). */
  stopAt(card: string | null) {
    this.card = card
  }

  /** The user scrolled to `top`. Past the card, they've seen it: it follows the end again. */
  scrolledTo(top: number) {
    if (top > this.shown && top > this.place + 1) this.card = null
  }

  /**
   * How far down the waiting card is still whole: at the top of the view, with nothing of what's
   * above it, or one too tall for that with its end in view, where its answers are. By its layout,
   * as a panel that grows is scaled.
   */
  private cardPlace(el: HTMLElement, id: string) {
    const card = el.querySelector<HTMLElement>(`[data-permission="${CSS.escape(id)}"]`)
    const rows = this.content.current?.firstElementChild
    let top = 0
    let at: Element | null = card
    while (at instanceof HTMLElement && at !== rows) {
      top += at.offsetTop
      at = at.offsetParent
    }
    if (!card || !at) return Number.POSITIVE_INFINITY
    top += TRANSCRIPT_INSET
    const view = el.clientHeight - this.over
    return top + Math.max(-BLOCK_GAP, card.offsetHeight + TRANSCRIPT_END - view)
  }

  /**
   * Something came or went in the conversation, which glides to its new end. `from` is the
   * scroll position that has what was there already where it was (null once that's gone: another
   * chat); without it, it goes to the end at once.
   *
   * It's laid out at its end first, and sets off once the update is over, before it's painted:
   * a message flying in is aimed at where it lands (transitions.ts), and all that came with it
   * is in.
   */
  arrived(from: (() => number | null) | null) {
    if (!this.last || this.arriving) return
    this.arriving = true
    this.offset.value = 0
    queueMicrotask(() => {
      this.arriving = false
      const el = this.scroller.current
      const now = composer()
      if (!el || !now) return
      this.makeRoom()
      // What came or went in the composer with it is part of this.
      this.last = { stack: now.stack, height: el.clientHeight - this.over }
      const start = from?.() ?? null
      if (start === null || el.clientHeight === 0 || prefersReducedMotion()) {
        this.offset.finish()
        if (this.stick.current) this.toEnd()
        return
      }
      const up = el.scrollHeight - el.clientHeight - start
      // No further than the rows it passes stay mounted.
      this.offset.value = Math.max(-TURN_OVERSCAN, Math.min(up, TURN_OVERSCAN))
      this.glide()
    })
  }

  /**
   * The transcript's size changed. If the composer's stack did that, the end glides to where
   * it is now; not when the panel's width did (`rewrapped`), which moved everything already.
   */
  resized(rewrapped: boolean) {
    const el = this.scroller.current
    const now = composer()
    const { last } = this
    if (!el || !now) {
      this.last = null
      return
    }
    // Its own height, without what it reaches over.
    const height = el.clientHeight - this.over
    this.last = { stack: now.stack, height }
    if (rewrapped || !last) return
    const grew = now.stack - last.stack
    // How far up the end went, which is less when the composer is at its tallest.
    const up = last.height - height
    if (grew * up <= 0 || prefersReducedMotion()) return
    // Scrolled up, what's read stays put: it only uncovers what arrived.
    if (!this.stick.current && up < 0) return
    let above: HTMLElement = el
    while (above.parentElement && above.parentElement !== now.column) above = above.parentElement
    // Folded away, there's nothing to see move.
    if (above.offsetHeight === 0) return
    this.above = above
    const by = Math.sign(up) * Math.min(Math.abs(up), Math.abs(grew))
    this.cover = Math.max(0, this.cover + by)
    this.offset.value += by
    this.glide()
  }

  /**
   * The user scrolls up: it ends where it is on screen. Each of its frames sets the scroll
   * position, and would take back what they had scrolled by then.
   */
  letGo() {
    if (this.stop) this.dispose()
  }

  dispose() {
    this.stop?.()
    this.stop = null
    this.cover = 0
    this.offset.finish()
    this.makeRoom()
  }

  /** From where the offset has it now, to its end. */
  private glide() {
    const place = () => (this.stick.current ? this.toEnd() : this.makeRoom())
    place()
    this.stop ??= animateSpring(this.offset, {
      update: place,
      rest: () => {
        this.stop = null
        this.cover = 0
      },
    })
  }

  private makeRoom() {
    const { value } = this.offset
    if (this.content.current)
      this.content.current.style.marginBottom = value < 0 ? `${-value}px` : ''
    // In whole px: the room inside then grows by just what the box does, so the transcript
    // hasn't changed size to those watching it.
    const over = Math.min(Math.ceil(this.short), this.cover)
    if (!this.above || over === this.over) return
    this.over = over
    this.above.style.marginBottom = over ? `${-over}px` : ''
    this.above.style.zIndex = over ? '1' : ''
    const el = this.scroller.current
    if (!el) return
    el.style.paddingBottom = over ? `calc(var(--spacing) * 7 + ${over}px)` : ''
    el.toggleAttribute('data-over', over > 0)
  }
}
