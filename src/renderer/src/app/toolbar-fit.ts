import { type RefObject, useLayoutEffect, useReducer, useRef, useState } from 'react'
import { flushSync } from 'react-dom'

/*
 * How a toolbar fits its window. One part of it stretches (the address field, or the room
 * before the canvas's zoom), marked `data-fit-flex`; everything else keeps its size. When the
 * stretching part would get narrower than its minimum, the toolbar makes room in a fixed
 * order of steps: a tool first drops its keys (`compact`), and later goes into the toolbar's
 * "…" menu (`hidden`). With room again, the steps come undone, last first.
 *
 * Any button can join: give it a step, render it by `fit(id)`, and say what it is in the "…"
 * menu while it's hidden. Buttons with no step (the project menu, Record, the chat) are
 * measured as they are and never give way.
 *
 * A toggle's name, beside its icon only while it's on (tool-toggle.tsx, `data-fit-name`), gives
 * way by its tool's `compact` step, first of all. That step gives back the name's whole width
 * (`data-fit-full`) whether the name shows just then or not, so turning a toggle on or off never
 * takes or undoes a step by itself, only shows its name or not. A name opening or closing counts
 * at the width it's going to (`data-fit-to`), never at a width it passes on the way, so the
 * steps can't change while it moves.
 */

/** One way a toolbar makes room. */
export interface FitStep {
  /** The tool's id, as `fit` is asked for it */
  tool: string
  to: 'compact' | 'hidden'
}

export type ToolFit = 'full' | 'compact' | 'hidden'

interface FitOptions {
  /** The room the stretching part keeps before any tool gives way, in px */
  min: number
  /** The bar's padding where it comes to rest: the sidebar beside it may be sliding */
  padding: { left: number; right: number }
  /**
   * While the chat sidebar slides, tools only give way: they come back once it's at rest, so
   * nothing pops in mid-slide.
   */
  sliding: boolean
  /** Another set of steps (a canvas's board, or a frame opened on it) starts over */
  key?: string
  /**
   * What the tools show apart from their size, such as which toggles are on: when it changes,
   * the bar fits again before it's painted, by where the tools are going.
   */
  content?: string
}

/** Room given up, or taken back, by less than this doesn't undo a step: no flicker at the edge. */
const HYSTERESIS = 4

/**
 * The width of everything in `bar` but its stretching part, with the gaps between them, as it
 * will be: a name on its way open or closed counts at its end width.
 */
function naturalWidth(bar: HTMLElement) {
  const children = [...bar.children] as HTMLElement[]
  const first = children[0]
  const last = children.at(-1)
  if (!first || !last) return 0
  const flex = children.find((child) => child.dataset.fitFlex !== undefined)
  let moving = 0
  for (const name of bar.querySelectorAll<HTMLElement>('[data-fit-to]'))
    moving += Number(name.dataset.fitTo) - name.getBoundingClientRect().width
  return (
    last.getBoundingClientRect().right -
    first.getBoundingClientRect().left -
    (flex?.getBoundingClientRect().width ?? 0) +
    moving
  )
}

/** The whole width of `tool`'s name in `bar`, shown or not; 0 when it has none. */
function nameRoom(bar: HTMLElement, tool: string) {
  const name = bar.querySelector<HTMLElement>(`[data-fit-name="${tool}"]`)
  return Number(name?.dataset.fitFull) || 0
}

/** What a fit was measured from, to tell what changed since. */
interface Measured {
  key: string
  /** The bar's width inside its padding at rest */
  available: number
  natural: number
  sliding: boolean
}

/**
 * Fits the toolbar `ref` by taking `steps` in order, as many as it needs. Returns how each
 * tool shows now, whether any is in the "…" menu, and whether the steps last changed for the
 * bar's own size (`instant`: the window resizing, the sidebar sliding, another set of steps),
 * when what they change shows at once rather than moving.
 */
export function useToolbarFit(
  ref: RefObject<HTMLElement | null>,
  steps: readonly FitStep[],
  { min, padding, sliding, key = '', content = '' }: FitOptions,
) {
  const [taken, setTaken] = useState({ key, count: 0, instant: true })
  const count = taken.key === key ? taken.count : 0
  /** What each step gave back when it was taken, in px */
  const gains = useRef<{ key: string; widths: number[] }>({ key, widths: [] })
  /** The natural width before the step being taken, measured once it's on screen */
  const pending = useRef<{ step: number; natural: number } | null>(null)
  /** A change of steps just made, which the steps it leads to carry on: for size, or not */
  const chain = useRef<boolean | null>(null)
  const measured = useRef<Measured | null>(null)
  const room = useRef({ padding, key, sliding })
  room.current = { padding, key, sliding }
  const [tick, remeasure] = useReducer((n: number) => n + 1, 0)

  // Measure before paint only when fit inputs, taken steps, what the tools show, or observed
  // children/sizes change.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `tick` is the signal from ResizeObserver/MutationObserver, `content` from the tools.
  useLayoutEffect(() => {
    if (gains.current.key !== key) {
      gains.current = { key, widths: [] }
      pending.current = null
    }
    const bar = ref.current
    if (!bar) return
    const natural = naturalWidth(bar)
    const available = bar.clientWidth - padding.left - padding.right
    const last = pending.current
    pending.current = null
    if (last && last.step === count - 1) {
      const step = steps[last.step]
      // A name's step gives back the whole name, even taken while it didn't show.
      const name = step?.to === 'compact' ? nameRoom(bar, step.tool) : 0
      gains.current.widths[last.step] = Math.max(last.natural - natural, name)
    }
    const seen = measured.current
    measured.current = { key, available, natural, sliding }
    // Steps taken or undone one after another carry on as the first was: for the bar's size
    // (a resize can take several at once), or for what the tools show.
    const sized =
      seen === null ||
      seen.key !== key ||
      seen.sliding !== sliding ||
      Math.abs(seen.available - available) >= 0.5
    const instant = chain.current ?? sized
    chain.current = null
    const spare = available - natural
    if (spare < min && count < steps.length) {
      pending.current = { step: count, natural }
      chain.current = instant
      setTaken({ key, count: count + 1, instant })
      return
    }
    const gain = gains.current.widths[count - 1]
    if (!sliding && count > 0 && gain !== undefined && spare - gain >= min + HYSTERESIS) {
      chain.current = instant
      setTaken({ key, count: count - 1, instant })
    }
  }, [ref, key, count, steps.length, min, padding.left, padding.right, sliding, tick, content])

  // The window resizing, or a tool that keeps its place changing size (Record while it
  // records), fits it again at once. Not the stretching part: it changes with every frame of
  // the sidebar's slide, and fitting goes by where the sidebar is going. Nor a name moving:
  // its end width is what's measured, so a frame of it changes nothing and isn't fitted again.
  const observed = useRef<{
    bar: HTMLElement | null
    resize: ResizeObserver
    mutation: MutationObserver
    elements: Set<Element>
  } | null>(null)
  const mounted = useRef(false)
  useLayoutEffect(() => {
    const bar = ref.current
    const prevBar = observed.current?.bar ?? null
    const wasMounted = mounted.current
    mounted.current = true
    if (bar === prevBar) return
    if (observed.current) {
      observed.current.resize.disconnect()
      observed.current.mutation.disconnect()
      observed.current = null
    }
    if (!bar) return
    const elements = new Set<Element>()
    const resize = new ResizeObserver(() => {
      const seen = measured.current
      const now = room.current
      if (
        seen &&
        seen.key === now.key &&
        seen.sliding === now.sliding &&
        Math.abs(seen.available - (bar.clientWidth - now.padding.left - now.padding.right)) < 0.5 &&
        Math.abs(seen.natural - naturalWidth(bar)) < 0.5
      )
        return
      flushSync(remeasure)
    })
    const syncChildren = () => {
      const wanted = new Set<Element>([bar])
      for (const child of bar.children) {
        if (!(child instanceof HTMLElement) || child.dataset.fitFlex === undefined)
          wanted.add(child)
      }
      for (const element of elements) {
        if (wanted.has(element)) continue
        resize.unobserve(element)
        elements.delete(element)
      }
      for (const element of wanted) {
        if (elements.has(element)) continue
        resize.observe(element, { box: 'border-box' })
        elements.add(element)
      }
    }
    const mutation = new MutationObserver(() => {
      syncChildren()
      remeasure()
    })
    syncChildren()
    mutation.observe(bar, { childList: true })
    observed.current = { bar, resize, mutation, elements }
    if (wasMounted) remeasure()
  })
  useLayoutEffect(
    () => () => {
      observed.current?.resize.disconnect()
      observed.current?.mutation.disconnect()
      observed.current = null
    },
    [],
  )

  const fit = (tool: string): ToolFit => {
    let state: ToolFit = 'full'
    for (const step of steps.slice(0, count)) if (step.tool === tool) state = step.to
    return state
  }
  const overflowing = steps.slice(0, count).some((step) => step.to === 'hidden')
  return { fit, overflowing, instant: taken.key !== key || taken.instant }
}
