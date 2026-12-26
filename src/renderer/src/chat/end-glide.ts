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
 * It's all scrolling and room at the end, real layout, so the transcript stays pinned however
 * much arrives in it meanwhile, and lets go as soon as the user scrolls.
 */

/** How tall the composer is without the text in its message box, in px. */
function stackHeight() {
  const text = document.querySelector<HTMLElement>('[data-composer]')
  const form = text?.closest('form')
  return text && form ? form.offsetHeight - text.offsetHeight : null
}

export class EndGlide {
  /** How far the end is below where it's going, in px; above it, less than none */
  private readonly offset = new Spring(0)
  private stop: (() => void) | null = null
  /** The composer's stack and the transcript's height, as last laid out */
  private last: { stack: number | null; height: number } | null = null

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
    const height = this.scroller.current?.clientHeight ?? 0
    const stack = stackHeight()
    const { last } = this
    this.last = { stack, height }
    if (!this.stick.current || arrived || !last || stack === null || last.stack === null) return
    const grew = stack - last.stack
    // How far up the end went, which is less when the composer is at its tallest.
    const up = last.height - height
    if (grew * up <= 0 || prefersReducedMotion()) return
    this.offset.value += Math.sign(up) * Math.min(Math.abs(up), Math.abs(grew))
    this.stop ??= animateSpring(this.offset, {
      update: () => (this.stick.current ? this.toEnd() : this.makeRoom()),
      rest: () => {
        this.stop = null
      },
    })
  }

  dispose() {
    this.stop?.()
  }

  private makeRoom() {
    const { value } = this.offset
    if (this.content.current)
      this.content.current.style.marginBottom = value < 0 ? `${-value}px` : ''
  }
}
