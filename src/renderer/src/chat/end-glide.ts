import type { RefObject } from 'react'
import { Spring } from '../../../shared/motion'
import { animateSpring, prefersReducedMotion } from '../lib/motion'

/*
 * What comes and goes in the composer (a notice, the errors, queued messages, an attached
 * image) takes its room at once, and has to: main sizes the floating chat to it. So the
 * conversation above, pinned to its end, would jump by as much. It glides there instead, on
 * the default spring. Typing isn't part of it: a new line in the message box moves the end
 * with the key.
 *
 * Going up, it still reaches down over what arrived, and uncovers it on its way: cut off at
 * once where it ends up, its last lines would blink out, then slide back into view.
 *
 * It's all scrolling and room at the end, real layout, so the transcript stays pinned however
 * much arrives in it meanwhile, and lets go as soon as the user scrolls.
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
  /** The composer's stack and the transcript's height, as last laid out */
  private last: { stack: number; height: number } | null = null
  /** What stands above the composer: the transcript, or the half of the floating chat it's in */
  private above: HTMLElement | null = null
  /** How far that reaches over the composer, in px */
  private over = 0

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

  /** Scrolls to the end, or as near it as the glide is. */
  readonly toEnd = () => {
    const el = this.scroller.current
    if (!el) return
    this.makeRoom()
    el.scrollTop = el.scrollHeight - el.clientHeight - this.short
  }

  /**
   * The transcript's size changed. If the composer's stack did that, the end glides to where
   * it is now, unless something just `arrived` in it, which moved everything already.
   */
  resized(arrived: boolean) {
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
    if (arrived || !last) return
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
    this.offset.value += Math.sign(up) * Math.min(Math.abs(up), Math.abs(grew))
    this.makeRoom()
    this.stop ??= animateSpring(this.offset, {
      update: () => (this.stick.current ? this.toEnd() : this.makeRoom()),
      rest: () => {
        this.stop = null
      },
    })
  }

  dispose() {
    this.stop?.()
    this.stop = null
    this.offset.finish()
    this.makeRoom()
  }

  private makeRoom() {
    const { value } = this.offset
    if (this.content.current)
      this.content.current.style.marginBottom = value < 0 ? `${-value}px` : ''
    // In whole px: the room inside then grows by just what the box does, so the transcript
    // hasn't changed size to those watching it.
    const over = Math.ceil(this.short)
    if (!this.above || over === this.over) return
    this.over = over
    this.above.style.marginBottom = over ? `${-over}px` : ''
    this.above.style.zIndex = over ? '1' : ''
    if (this.scroller.current)
      this.scroller.current.style.paddingBottom = over ? `calc(var(--spacing) * 7 + ${over}px)` : ''
  }
}
