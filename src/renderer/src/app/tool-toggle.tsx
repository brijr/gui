import { type MouseEvent, useLayoutEffect, useRef } from 'react'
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

/** The name's width whole: the button keeps whole pixels, so its icon and its neighbours do. */
const fullWidth = (text: HTMLElement) => Math.ceil(text.getBoundingClientRect().width)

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
 * The names open in `bar` just now, in px: the address field keeps its place by them
 * (`--open-names`, AddressBar) while there's room.
 */
function syncOpenNames(name: HTMLElement) {
  const bar = name.closest<HTMLElement>('header')
  if (!bar) return
  let open = 0
  for (const each of bar.querySelectorAll<HTMLElement>('[data-fit-name]'))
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

/** Draws the name `width` px open, of `full`. */
function draw(name: HTMLElement, width: number, full: number) {
  unfold(name, width, full)
  syncOpenNames(name)
}

interface Motion {
  /** The name's width, in px */
  spring: Spring
  stop: (() => void) | null
  /** What it last showed for */
  seen: { named: boolean; on: boolean; scene: string }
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
  const nameRef = useRef<HTMLSpanElement>(null)
  const motion = useRef<Motion | null>(null)
  const named = on && room

  useLayoutEffect(() => {
    const el = nameRef.current
    const text = el?.firstElementChild
    if (!el || !(text instanceof HTMLElement)) return
    const full = fullWidth(text)
    el.dataset.fitFull = String(full)
    const target = named ? full : 0
    const current = motion.current
    if (!current) {
      // First shown: as it is, without moving.
      motion.current = { spring: new Spring(target), stop: null, seen: { named, on, scene } }
      draw(el, target, full)
      return
    }
    const { seen, spring } = current
    current.seen = { named, on, scene }
    if (seen.named === named && spring.target === target) return
    // Turned on or off moves; the toolbar giving way or making room moves only when that's
    // for what the tools show, not for its size.
    const still = seen.scene !== scene || (seen.on === on && instant) || prefersReducedMotion()
    if (still) {
      current.stop?.()
      current.stop = null
      spring.retarget(target)
      spring.finish()
      delete el.dataset.fitTo
      draw(el, target, full)
      return
    }
    spring.retarget(target, named ? SPRINGS.default : SPRINGS.exit)
    el.dataset.fitTo = String(target)
    current.stop ??= animateSpring(spring, {
      precision: 0.1,
      update: (width) => draw(el, width, full),
      rest: () => {
        current.stop = null
        delete el.dataset.fitTo
        draw(el, spring.target, full)
      },
    })
  }, [named, on, scene, instant])
  useLayoutEffect(() => () => motion.current?.stop?.(), [])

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
      {/* Its width is the motion's (above); closed until it's measured. */}
      <span
        ref={nameRef}
        data-fit-name={tool}
        aria-hidden="true"
        className="w-0 shrink-0 overflow-hidden"
      >
        <span className="block w-max pr-[3px] pl-1.5 text-small">{name}</span>
      </span>
    </button>
  )
}
