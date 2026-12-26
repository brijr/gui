import {
  type ComponentProps,
  type MouseEvent,
  type ReactNode,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
} from 'react'
import { SPRINGS, Spring } from '../../../shared/motion'
import { ariaShortcut, type ShortcutId, withShortcut } from '../../../shared/shortcuts'
import { cn } from '../lib/cn'
import type { IconComponent } from '../lib/icons'
import { animateSpring, prefersReducedMotion } from '../lib/motion'
import { CONTROL, HIT_AREA, iconLook } from '../lib/ui'

/*
 * A toolbar toggle that names itself while it's on: Design mode, Rulers, Voice. Off, it's its
 * icon alone, as the toolbar's other tools; on, its color and, while the toolbar has room for
 * it (toolbar-fit.ts), its name beside the icon.
 *
 * The name opens and closes by its width, on a spring (src/shared/motion.ts), so the button's
 * fill, its width and the name come in as one movement and the tools beside it glide aside
 * with it, the address field too where it has to. The width is real layout, written to the
 * element each frame: a few small elements in one bar, which keeps the fill's corners and the
 * letters as they are (no scaling) and the rest of the bar in step without a copy of it. The
 * toolbar fits by where the name is going (`data-fit-to`), not by a width it passes.
 *
 * Clicked again on its way, it turns round from where it is with the speed it has; closing
 * goes on the quicker exit spring. It shows at once, without moving, when it first appears, on
 * another tab or frame (`scene`), when the toolbar gives way or makes room for its size
 * (`instant`), and with Reduce motion. The color changes with the press, as any control's.
 */

/** An element's width as laid out: a press scales the button it's in, which its box would count. */
export const widthOf = (el: Element | null) =>
  el ? Number.parseFloat(getComputedStyle(el).width) || 0 : 0

/**
 * How much of the name shows as it opens or closes, by the share of it uncovered: nothing for
 * its first letter's width, all of it a little before it's whole, so no letter is ever seen
 * cut sharply.
 */
export function presence(share: number) {
  const t = Math.min(1, Math.max(0, (share - 0.15) / 0.7))
  return t * t * (3 - 2 * t)
}

/**
 * What's open beside the tools in `bar` just now, in px: the address field keeps its place by
 * it (`--open-names`, AddressBar) while there's room.
 */
function syncOpenNames(name: HTMLElement) {
  const bar = name.closest<HTMLElement>('header')
  if (!bar) return
  let open = 0
  for (const each of bar.querySelectorAll<HTMLElement>('[data-unfold]'))
    open += Number.parseFloat(each.style.width) || 0
  bar.style.setProperty('--open-names', `${open}px`)
}

/**
 * The soft edge, in px, that the name comes out of and goes back into while it's partly open:
 * letters fade at the edge rather than being cut. It narrows to nothing as the name is whole.
 */
const EDGE = 12

/** Draws what `name` holds `width` px open, of `full`. */
export function unfold(name: HTMLElement, width: number, full: number) {
  const open = Math.min(full, Math.max(0, width))
  name.style.width = `${open}px`
  const edge = Math.min(EDGE, full - open)
  name.style.maskImage =
    open > 0 && edge >= 0.5 ? `linear-gradient(to left, transparent, #000 ${edge}px)` : ''
  const text = name.firstElementChild
  if (text instanceof HTMLElement)
    text.style.opacity = open >= full ? '' : String(presence(full ? open / full : 0))
}

interface Motion {
  /** How wide it's open, in px */
  spring: Spring
  /** What it holds, whole, in px: whole pixels, so the button's icon and its neighbours keep them */
  full: number
  stop: (() => void) | null
  /** What it last showed for; null before it's first shown */
  seen: { on: boolean; room: boolean; scene: string } | null
}

interface UnfoldProps extends Omit<ComponentProps<'span'>, 'ref'> {
  on: boolean
  /** The toolbar has room for it (its fit step isn't taken) */
  room?: boolean
  /** The toolbar's last change of fit was for its own size: what's open follows it at once */
  instant: boolean
  /** What the toolbar shows (the tab, the frame): another shows at once */
  scene: string
}

/**
 * What opens beside a tool while it's `on`, as its name does: a toggle's name, the time while
 * it records, the picks on a remote page. Shut, it takes no room.
 */
export function Unfold({
  on,
  room = true,
  instant,
  scene,
  className,
  children,
  ...props
}: UnfoldProps) {
  const box = useRef<HTMLSpanElement>(null)
  const motion = useRef<Motion | null>(null)
  const open = on && room
  // What it last held goes with it as it shuts.
  const [last, setLast] = useState<ReactNode>(null)
  if (open && last !== children) setLast(children)
  const [resized, remeasure] = useReducer((n: number) => n + 1, 0)

  // biome-ignore lint/correctness/useExhaustiveDependencies: `resized` is the signal that what it holds changed size.
  useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    const full = Math.ceil(widthOf(el.firstElementChild))
    el.dataset.fitFull = String(full)
    const target = open ? full : 0
    motion.current ??= { spring: new Spring(target), full, stop: null, seen: null }
    const now = motion.current
    const { seen, spring } = now
    now.seen = { on, room, scene }
    if (seen && spring.target === target) return
    const draw = () => {
      unfold(el, spring.value, now.full)
      syncOpenNames(el)
    }
    const rest = () => {
      now.stop = null
      now.full = Number(el.dataset.fitFull)
      delete el.dataset.fitTo
      draw()
      if (!spring.target) setLast(null)
    }
    // First shown, it's as it is, without moving. Turned on or off moves; the toolbar giving
    // way or making room moves only when that's for what the tools show, not for its size.
    const fitted = seen?.on === on && seen.room !== room
    if (seen?.scene !== scene || (fitted && instant) || prefersReducedMotion()) {
      now.stop?.()
      spring.retarget(target)
      spring.finish()
      rest()
      return
    }
    now.full = Math.max(full, spring.value)
    spring.retarget(target, open ? SPRINGS.default : SPRINGS.exit)
    el.dataset.fitTo = String(target)
    now.stop ??= animateSpring(spring, { precision: 0.1, update: draw, rest })
  }, [on, room, scene, instant, resized])

  // What it holds changes size while it's open: it follows.
  useLayoutEffect(() => {
    const held = box.current?.firstElementChild
    if (!held) return
    const observer = new ResizeObserver(() => {
      if (Math.ceil(widthOf(held)) !== motion.current?.full) remeasure()
    })
    observer.observe(held)
    return () => {
      observer.disconnect()
      motion.current?.stop?.()
    }
  }, [])

  return (
    // Its width is the motion's (above); shut until it's measured.
    <span {...props} ref={box} data-unfold="" className="block w-0 shrink-0 overflow-hidden">
      <span className={cn('block w-max', className)}>{open ? children : (last ?? children)}</span>
    </span>
  )
}

export function ToolToggle({
  tool,
  label,
  name,
  shortcut,
  icon: Icon,
  on,
  accent = false,
  room,
  unavailable,
  onToggle,
  onNear,
  instant,
  scene,
}: {
  /** Its id in the toolbar's fit steps ('select', 'rulers', 'voice') */
  tool: string
  /** Its accessible name and tooltip: "Design mode" */
  label: string
  /** The word beside the icon while it's on: "Design" */
  name: string
  shortcut: ShortcutId
  icon: IconComponent
  on: boolean
  /** Solid accent while on (a creative mode) rather than the neutral fill */
  accent?: boolean
  /** The toolbar has room for the name (its fit step isn't taken) */
  room: boolean
  /**
   * Why it can't be used just now, or null. It stays in the tab order then, aria-disabled,
   * with this as its tooltip.
   */
  unavailable: string | null
  onToggle: () => void
  /** The pointer came to it: a click may follow */
  onNear?: () => void
  /** The toolbar's last change of fit was for its own size: the name follows it at once */
  instant: boolean
  /** What the toolbar shows (the tab, the frame): another shows at once */
  scene: string
}) {
  const blocked = unavailable !== null
  return (
    <button
      type="button"
      aria-label={label}
      title={unavailable ?? withShortcut(label, shortcut)}
      aria-keyshortcuts={ariaShortcut(shortcut)}
      aria-pressed={on}
      aria-disabled={blocked || undefined}
      // The icon alone is the toolbar's 28px square; the name opens to its right.
      className={cn(
        CONTROL,
        HIT_AREA,
        'h-7 shrink-0 justify-start px-[7px]',
        iconLook(on, accent ? 'accent' : 'neutral'),
      )}
      onPointerEnter={blocked ? undefined : onNear}
      onClick={(event: MouseEvent) => {
        if (blocked) {
          event.preventDefault()
          return
        }
        onToggle()
      }}
    >
      <Icon className="pointer-events-none size-3.5 shrink-0" aria-hidden="true" />
      <Unfold
        data-fit-name={tool}
        aria-hidden="true"
        className="pr-[3px] pl-1.5 text-small"
        on={on}
        room={room}
        instant={instant}
        scene={scene}
      >
        {name}
      </Unfold>
    </button>
  )
}
