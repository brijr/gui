import type { Turn, Variant, VariationAction, VariationsShown } from '../shared/types'
import type { ChatController } from './chat'
import type { Inspector } from './inspector'

/**
 * Variations (docs/variations.md): versions of one element the agent wrote as real code behind
 * a small switch, which Gui flips in the preview from a row above the chat's message box. Gui
 * owns which version shows; the page keeps it in localStorage, so it survives hot reload and
 * reloads. A set belongs to the project opening and to the chat turn that made it.
 */

/** Versions the agent can show at once, besides the original. */
export const MAX_VARIANTS = 15
/** Set and version ids: plain, so they're safe in a storage key and an attribute selector. */
export const VARIATION_ID = /^[a-z0-9][a-z0-9-]{0,39}$/
/** The code as it was: always a version, first, so ‹ › compare against it. */
export const ORIGINAL = 'original'

const storageKey = (set: string) => `gui:variation:${set}`
/** The root of whichever version renders carries the set's id, and its own (`data-gui-variant`). */
export const elementOf = (set: string) => `[data-gui-variation="${set}"]`

/** How long the page has to show a version the agent asked for. */
const SHOW_TIMEOUT_MS = 3000
const SHOW_POLL_MS = 100
/** How long a flip waits for the new version to render before it scrolls to it, or doesn't. */
const REVEAL_WAIT_MS = 1000
/** The longest a smooth scroll to it is waited for. */
const SCROLL_END_MS = 1000
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** What preview_variations asks: the set's id, its new versions in order (optional when switching the active set), and one to show. */
export interface VariationsInput {
  set: string
  variants?: Variant[]
  show?: string
}

interface Shown {
  set: string
  /** The original first, then the agent's, in its order */
  variants: Variant[]
  index: number
  /** The turn that made the set: undone in the chat, it takes the set with it */
  turnId: string
  chat: ChatController
  generation: number
  error: string | null
}

export interface VariationsDeps {
  inspector: Inspector
  chat: () => ChatController | null
  /** The project opening's (ProjectResources) */
  generation: () => number
  stillCurrent: (generation: number) => boolean
  /** The preview shows the user's app, not a website */
  onApp: () => boolean
  /** Shows the set in the chat, above the message box (null: takes it away) */
  setShown: (shown: VariationsShown | null) => void
  /** Sends the agent a message from the user, as the board's starters do */
  send: (text: string) => Promise<boolean>
}

export class Variations {
  private shown: Shown | null = null

  constructor(private readonly deps: VariationsDeps) {}

  /** preview_variations: shows `show` (by default the first new version); what the agent is told. */
  async show({ set, variants, show }: VariationsInput): Promise<string> {
    const chat = this.deps.chat()
    const turnId = chat?.workingTurnId
    if (!chat || !turnId) throw new Error('Show variations while you work on a message.')
    if (!this.deps.onApp())
      throw new Error(
        "The preview shows a website: go back to the user's app first (preview_navigate with /).",
      )
    const same = this.shown?.set === set && this.shown.chat === chat ? this.shown : null
    const list = variants?.length ? variants : same?.variants.slice(1)
    if (!list?.length) {
      throw new Error('Pass `variants` when showing a variation set for the first time.')
    }
    const ids = list.map((variant) => variant.id)
    if (ids.includes(ORIGINAL))
      throw new Error(
        `"${ORIGINAL}" is Gui's own version, the code as it was; leave it out of \`variants\`.`,
      )
    if (new Set(ids).size !== ids.length) throw new Error('Give every version its own id.')
    const all = [{ id: ORIGINAL, name: 'Original' }, ...list]
    const index = show === undefined ? 1 : all.findIndex((variant) => variant.id === show)
    if (index < 0)
      throw new Error(
        `\`show\` is none of the versions: ${show} (valid: ${all.map((v) => v.id).join(', ')})`,
      )

    const generation = this.deps.generation()
    const shown: Shown = {
      set,
      variants: all,
      index,
      // Shown again later on (fixed, or flipped to check it): it's still the first turn's set,
      // and undoing that turn in the chat takes it away.
      turnId: same?.turnId ?? turnId,
      chat,
      generation,
      error: null,
    }
    // The set comes up in the chat once the page shows the version it names, never before:
    // naming one the page doesn't show would have the user judge the wrong thing.
    const before = this.shown
    const variant = all[index]
    await this.write(set, variant.id)
    const showing = await this.waitFor(set, variant.id)
    if (this.shown !== before || !this.deps.stillCurrent(generation) || this.deps.chat() !== chat)
      return 'The user closed the versions meanwhile.'
    if (showing === null)
      throw new Error(
        `Nothing to choose from yet: nothing in the page matches ${elementOf(set)}. Put data-gui-variation="${set}" and data-gui-variant="<version id>" on the root element of every version, the original too, then call this again.`,
      )
    if (showing !== variant.id) {
      const other = all.find((v) => v.id === showing)
      throw new Error(
        `Nothing to choose from yet: Gui switched to "${variant.id}", but the page shows ${other ? `"${other.id}"` : 'another version'}. Make the switch read localStorage and re-render on the gui:variation event, as this tool describes, then call this again.`,
      )
    }
    this.shown = shown
    this.render()
    await this.reveal(set, variant.id)
    return `The preview shows ${variationLabel(all, index)}, scrolled into view, and the user's chat shows the set in a row above the message box. The user flips through the versions there, then keeps one (Use this, which sends you a message) or closes the row, which changes nothing: the versions and the switch stay in the code.`
  }

  /** What the user did in the chat's row. */
  async act(action: VariationAction) {
    const shown = this.current()
    if (!shown) return
    if (action === 'previous' || action === 'next') {
      const count = shown.variants.length
      shown.index = (shown.index + (action === 'next' ? 1 : -1) + count) % count
      shown.error = null
      this.render()
      const variant = shown.variants[shown.index].id
      await this.write(shown.set, variant)
      await this.reveal(shown.set, variant)
    } else if (action === 'use') {
      const sent = await this.deps.send(keepPrompt(shown.set, shown.variants[shown.index]))
      if (this.shown !== shown) return
      if (sent) this.clear()
      else this.fail(shown, "Couldn't send that to the agent.")
    } else {
      // Closed, and nothing else changes: the page keeps showing the version it shows and the
      // code keeps the set. Undoing the message in the chat still takes the versions back out.
      this.clear()
    }
  }

  /** A turn changed: the set goes once the turn that made it is undone, with its code. */
  onTurn(turn: Turn) {
    const shown = this.shown
    if (!shown || shown.turnId !== turn.id || !turn.reverted) return
    this.clear()
    void this.write(shown.set, null)
  }

  /** The chat was reset, or the project closed: the set goes with it. */
  clear() {
    if (!this.shown) return
    this.shown = null
    this.deps.setShown(null)
  }

  /** The set, while it's still the open project's and chat's. */
  private current() {
    const shown = this.shown
    if (shown && (!this.deps.stillCurrent(shown.generation) || this.deps.chat() !== shown.chat)) {
      this.clear()
      return null
    }
    return shown
  }

  private fail(shown: Shown, error: string) {
    shown.error = error
    this.render()
  }

  private render() {
    const shown = this.shown
    if (!shown) return this.deps.setShown(null)
    this.deps.setShown({ label: variationLabel(shown.variants, shown.index), error: shown.error })
  }

  /**
   * Flips the page's switch, in the page's own world: the version to show in localStorage
   * (null: forgotten), and a `gui:variation` event so the switch renders it now.
   */
  private async write(set: string, variant: string | null) {
    if (!this.deps.onApp()) return
    const args = JSON.stringify({ key: storageKey(set), set, variant })
    const expression = `(({ key, set, variant }) => {
      try { variant === null ? localStorage.removeItem(key) : localStorage.setItem(key, variant) } catch {}
      if (variant !== null) dispatchEvent(new CustomEvent('gui:variation', { detail: { set, variant } }))
    })(${args})`
    await this.deps.inspector.command('Runtime.evaluate', { expression }).catch(() => undefined)
  }

  /**
   * Scrolls the page to the set's element once it renders `variant` (a short wait), unless it's
   * in full view already: centered; a version taller than the page shows its top, and stays put
   * while it fills the page. Smooth unless the page prefers
   * reduced motion, and done once the scroll ends, so a screenshot after it sees the page at
   * rest. Scrolling never moves the focus.
   */
  private async reveal(set: string, variant: string) {
    if (!this.deps.onApp()) return
    const args = JSON.stringify({
      selector: `${elementOf(set)}[data-gui-variant="${variant}"]`,
      wait: REVEAL_WAIT_MS,
      end: SCROLL_END_MS,
    })
    const expression = `(async ({ selector, wait, end }) => {
      const until = performance.now() + wait
      let element = document.querySelector(selector)
      while (!element && performance.now() < until) {
        await new Promise((next) => { requestAnimationFrame(next); setTimeout(next, 50) })
        element = document.querySelector(selector)
      }
      if (!element) return
      const { top, bottom, height } = element.getBoundingClientRect()
      const tall = height > innerHeight
      if (tall ? top <= 0 && bottom >= innerHeight : top >= 0 && bottom <= innerHeight) return
      const smooth = !matchMedia('(prefers-reduced-motion: reduce)').matches
      element.scrollIntoView({ block: tall ? 'start' : 'center', inline: 'nearest', behavior: smooth ? 'smooth' : 'instant' })
      if (smooth) await new Promise((done) => { addEventListener('scrollend', done, { once: true, capture: true }); setTimeout(done, end) })
    })(${args})`
    await this.deps.inspector
      .command('Runtime.evaluate', { expression, awaitPromise: true })
      .catch(() => undefined)
  }

  /**
   * Which version the page's element says it shows, once it's `variant` or the wait is over;
   * null when there's no element. Page data: only ever compared, never passed on.
   */
  private async waitFor(set: string, variant: string) {
    const expression = `document.querySelector(${JSON.stringify(elementOf(set))})?.getAttribute('data-gui-variant') ?? null`
    let showing: string | null = null
    for (let waited = 0; waited <= SHOW_TIMEOUT_MS; waited += SHOW_POLL_MS) {
      const { result } = await this.deps.inspector
        .command<{ result: { value?: unknown } }>('Runtime.evaluate', {
          expression,
          returnByValue: true,
        })
        .catch(() => ({ result: { value: null } }))
      showing = typeof result.value === 'string' ? result.value : null
      if (showing === variant) return showing
      await sleep(SHOW_POLL_MS)
    }
    return showing
  }
}

/** What the row calls the version at `index` of a set's `variants`, the original first. */
export function variationLabel(variants: readonly Variant[], index: number) {
  if (index === 0) return 'Original'
  return `${index} of ${variants.length - 1} · ${variants[index]?.name ?? ''}`
}

/** What Use this asks the agent. */
function keepPrompt(set: string, variant: Variant) {
  const which = variant.id === ORIGINAL ? 'the original' : `"${variant.name}" (\`${variant.id}\`)`
  return `Keep ${which} of the "${set}" variations as the real code. Remove the other versions and Gui's switch (its localStorage reading, event listener and data-gui-variation attributes), so nothing of the set is left.`
}
