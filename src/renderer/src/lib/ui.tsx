import {
  type ComponentProps,
  type ReactNode,
  type Ref,
  type RefObject,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import {
  ariaShortcut,
  type ShortcutId,
  shortcutText,
  withShortcut,
} from '../../../shared/shortcuts'
import { cn } from './cn'
import type { IconComponent } from './icons'
import { useDelayedLoading } from './use-delayed-loading'

/*
 * Controls. Sizes: xs 20px inside the address field; sm 24px for in-row actions (queue, turn
 * footer, list rows), md 28px the default, lg 32px only for the canvas's primary call to
 * action. One look per state: hover tints, pressed (a toggle that's on) is a neutral fill with
 * the full text color (ON), solid accent is only ever the one primary action in view, while it
 * can be taken, disabled fades to 50% (a primary goes neutral), focus is the global neutral
 * outline. Icon-only controls rest in the quietest text color, so a row of them recedes until
 * pointed at. aria-disabled (still focusable, its tooltip saying why) looks and acts as
 * disabled does: no hover, no press. Held down, a control dims at once (PRESS) and eases back
 * when let go. Icons inside controls are 14px; chevrons and other trailing glyphs 12px. A
 * control with a keyboard shortcut takes its id (`shortcut`, from src/shared/shortcuts.ts): its
 * tooltip names the keys and `aria-keyshortcuts` gives them. Only a labelled Button shows them
 * as keys too, and only where they're needed to get out (Exit focus mode).
 */

/**
 * Press feedback: dims the moment it's pressed, with no transition in, and eases back over
 * the press duration when released (the transition that applies is the one in effect after
 * the change). Pair with a transition that includes opacity, and `scale` for one that shrinks:
 * Tailwind's scale-* sets that property, which a list naming `transform` leaves out.
 */
export const PRESS = 'active:not-aria-disabled:opacity-70 active:transition-none'

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger'
export type ControlSize = 'sm' | 'md' | 'lg'

/** Every control's base: a rounded inline row, its colors easing, the press (PRESS) at once. */
export const CONTROL = `no-drag inline-flex items-center whitespace-nowrap rounded-md font-medium transition-[color,background-color,border-color,opacity,scale] motion-safe:active:not-aria-disabled:not-disabled:scale-[0.97] ${PRESS}`

/** Disabled, a control fades; a primary one goes neutral instead (VARIANT), as a pale accent still reads as live. */
export const FADE = 'disabled:opacity-50 aria-disabled:opacity-50'

/**
 * On: a toggle that's pressed, a button whose menu or picker is open. A neutral fill and the
 * full text color, darker again on hover; the one on-style for every control.
 */
export const ON = `bg-fill text-fg enabled:not-aria-disabled:hover:tint ${FADE}`
/** The same look on a button while the menu or picker it opens is open (aria-expanded). */
export const OPEN = 'aria-expanded:bg-fill aria-expanded:text-fg'

/**
 * A hit area 4px taller than the control and 2px wider each side, drawn by nothing: for 28px
 * controls in a bar, set at least 4px apart so neighbours' areas never meet. Out of the
 * window's drag region with the control.
 */
export const HIT_AREA =
  'relative before:absolute before:-inset-x-0.5 before:-inset-y-1 before:no-drag'

/** For 24px controls spaced 2px apart: expand only to their shared midpoint. */
export const TIGHT_HIT_AREA =
  'relative before:absolute before:-inset-x-px before:-inset-y-1 before:no-drag'

const BUTTON_SIZE: Record<ControlSize, string> = {
  sm: 'h-6 gap-1 px-2 text-small',
  md: 'h-7 gap-1.5 px-2.5 text-small',
  lg: 'h-8 gap-1.5 px-3 text-body',
}

/**
 * 2px less on the side with an icon: an icon's box is mostly empty at its edges, so even
 * padding reads as more room on that side than beside the text.
 */
const ICON_SIDE: Record<ControlSize, string> = { sm: 'pl-1.5', md: 'pl-2', lg: 'pl-2.5' }
const TRAILING_SIDE: Record<ControlSize, string> = { sm: 'pr-1.5', md: 'pr-2', lg: 'pr-2.5' }

/**
 * Pulled out by its own padding at the start or end of a line (`bleed`), so a ghost button's
 * label (or icon) lines up with the text above and below it, and its fill reaches past the
 * line only when pointed at. Less where an icon or trailing glyph sits on that side, as its
 * padding is (ICON_SIDE, TRAILING_SIDE).
 */
const BLEED_START: Record<ControlSize, { plain: string; icon: string }> = {
  sm: { plain: '-ml-2', icon: '-ml-1.5' },
  md: { plain: '-ml-2.5', icon: '-ml-2' },
  lg: { plain: '-ml-3', icon: '-ml-2.5' },
}
const BLEED_END: Record<ControlSize, { plain: string; icon: string }> = {
  sm: { plain: '-mr-2', icon: '-mr-1.5' },
  md: { plain: '-mr-2.5', icon: '-mr-2' },
  lg: { plain: '-mr-3', icon: '-mr-2.5' },
}
/**
 * Pulled out that far, its focus outline sits on its own edge rather than past it: a List
 * clips at its rounded edge (lib/surface.tsx), and the outline would lose that side.
 */
const BLEED_FOCUS = 'focus-visible:-outline-offset-1'

// In a Windows contrast theme fills are gone: a filled button keeps its edge as a border there.
const VARIANT: Record<ButtonVariant, string> = {
  primary:
    'bg-accent text-accent-fg enabled:not-aria-disabled:hover:bg-accent-hover disabled:bg-fill disabled:text-subtle aria-disabled:bg-fill aria-disabled:text-subtle forced-colors:border',
  // A soft fill, with no outline or shadow: a border only when the system asks for more
  // contrast (--control-line), so it keeps its size either way.
  secondary: `border border-control-line bg-fill text-fg enabled:not-aria-disabled:hover:tint ${FADE}`,
  ghost: `text-muted enabled:not-aria-disabled:hover:bg-hover enabled:not-aria-disabled:hover:text-fg ${FADE}`,
  danger: `bg-danger-soft text-danger enabled:not-aria-disabled:hover:tint ${FADE} forced-colors:border`,
}

interface ButtonLook {
  variant?: ButtonVariant
  size?: ControlSize
  /** A leading icon beside a label: 2px less padding on that side */
  icon?: boolean
  /** A trailing glyph: 2px less padding on that side */
  trailing?: boolean
  /** At the start or end of a line, pulled out by its padding (BLEED_START, BLEED_END) */
  bleed?: 'start' | 'end'
}

/**
 * A labelled button's classes, for Button here and the kit's (components/ui/button.tsx), so
 * the two can't drift apart. A label starts at the left, even in a button wider than it.
 */
export function buttonClass({
  variant = 'secondary',
  size = 'md',
  icon = false,
  trailing = false,
  bleed,
}: ButtonLook) {
  return cn(
    CONTROL,
    'justify-start',
    BUTTON_SIZE[size],
    icon && ICON_SIDE[size],
    trailing && TRAILING_SIDE[size],
    VARIANT[variant],
    bleed === 'start' && BLEED_START[size][icon ? 'icon' : 'plain'],
    bleed === 'end' && BLEED_END[size][trailing ? 'icon' : 'plain'],
    bleed && BLEED_FOCUS,
  )
}

/** Out of sight in its place, a touch smaller, while something else shows there. */
const SWAPPED_OUT = 'opacity-0 motion-safe:scale-75 duration-(--motion-exit)'
/** Past a spinner's fade out (--motion-exit), when it can go. */
const SPINNER_GONE = 200

/** A spinner that fades in where it's wanted and out again, and turns only that long. */
function FadingSpinner({ shown, className }: { shown: boolean; className?: string }) {
  const [present, setPresent] = useState(shown)
  if (shown && !present) setPresent(true)
  useEffect(() => {
    if (shown) return
    const timer = setTimeout(() => setPresent(false), SPINNER_GONE)
    return () => clearTimeout(timer)
  }, [shown])
  return (
    present && (
      <span
        className={cn(
          'flex transition-opacity duration-(--motion-exit) starting:opacity-0',
          !shown && 'opacity-0',
          className,
        )}
      >
        <Spinner className="size-full" />
      </span>
    )
  )
}

interface SwapIconProps {
  icon: IconComponent
  /** A spinner takes its place */
  loading?: boolean
  /** Turns, whichever icon shows */
  turning?: boolean
  /** What the icon itself takes: its size */
  className?: string
  ref?: Ref<HTMLSpanElement>
}

/**
 * A control's icon. When it changes (Camera to a check once that's done) or gives way to a
 * spinner, the one fades into the other in its place. What it shows first is simply there.
 */
export function SwapIcon({ icon, loading = false, turning, className, ref }: SwapIconProps) {
  // The one showing, and the one before it, kept unseen for when it comes back. In the order
  // they came: moving one in the page would cut its fade short.
  const [{ icons, shown }, setIcons] = useState({ icons: [{ id: 0, icon }], shown: 0 })
  const current = icons.find(({ id }) => id === shown)
  if (current && current.icon !== icon) {
    const id = Math.max(...icons.map((each) => each.id)) + 1
    const before = icons.find((each) => each.icon === icon)
    setIcons(before ? { icons, shown: before.id } : { icons: [current, { id, icon }], shown: id })
  }
  return (
    <span
      ref={ref}
      className={cn('grid shrink-0 *:col-start-1 *:row-start-1', turning && 'animate-spin')}
    >
      {icons.map(({ id, icon: Icon }) => (
        <Icon
          key={id}
          className={cn(
            'pointer-events-none transition-[opacity,scale] duration-(--motion-pop)',
            id > 0 && 'starting:opacity-0 motion-safe:starting:scale-75',
            (id !== shown || loading) && SWAPPED_OUT,
            className,
          )}
          aria-hidden="true"
        />
      ))}
      <FadingSpinner shown={loading} className={className} />
    </span>
  )
}

interface BusyLabelProps extends ComponentProps<'span'> {
  /** A spinner takes the words' place, in the middle of the room they keep */
  loading: boolean
}

/** A button's words, where it has no icon for the spinner to take the place of. */
export function BusyLabel({ loading, className, children, ...props }: BusyLabelProps) {
  return (
    <span className="relative min-w-0">
      <span
        {...props}
        className={cn(
          'transition-opacity duration-(--motion-exit)',
          loading && 'opacity-0',
          className,
        )}
      >
        {children}
      </span>
      <FadingSpinner
        shown={loading}
        className="absolute top-1/2 left-1/2 size-3 -translate-x-1/2 -translate-y-1/2"
      />
    </span>
  )
}

/** Ghost, for an icon alone: the quietest text color at rest. */
const ICON_GHOST = `text-subtle enabled:not-aria-disabled:hover:bg-hover enabled:not-aria-disabled:hover:text-fg ${FADE}`

/**
 * An icon control's colors: ghost (or `variant`) at rest; `pressed`, the neutral ON fill, or
 * solid accent for an active creative mode (`activeTone`, Design mode).
 */
export function iconLook(
  pressed: boolean | undefined,
  activeTone: 'neutral' | 'accent' = 'neutral',
  variant: 'ghost' | 'primary' | 'secondary' = 'ghost',
) {
  if (pressed) return activeTone === 'accent' ? VARIANT.primary : ON
  return variant === 'ghost' ? ICON_GHOST : VARIANT[variant]
}

interface ButtonProps extends ComponentProps<'button'> {
  /**
   * primary: the one thing to do next (at most one per view). secondary: the default, a soft
   * fill, for other actions and retries. ghost: quiet actions next to a primary, in headers,
   * and every Cancel. danger: confirming something destructive, or stopping something running
   * (Record while it records).
   */
  variant?: ButtonVariant
  size?: ControlSize
  /**
   * At the start or end of a line (a ghost button in a section's header): pulled out by its
   * own padding, so its label lines up with the text above and below.
   */
  bleed?: 'start' | 'end'
  /** Leading icon, 14px */
  icon?: IconComponent
  /** Trailing glyph, 12px: a menu's chevron, an external link */
  trailingIcon?: IconComponent
  /** Working: disabled, and after a moment a spinner in place of the icon, or of the words */
  loading?: boolean
  /** Its keyboard shortcut, named in the tooltip */
  shortcut?: ShortcutId
  /** Shows the shortcut as keys at the end too: only where it's the way out (Exit focus mode) */
  keys?: boolean
}

/** A labelled action. Use IconButton when the action is an icon alone, Toggle for on/off. */
export function Button({
  variant = 'secondary',
  size = 'md',
  bleed,
  icon: Icon,
  trailingIcon: Trailing,
  loading = false,
  shortcut,
  keys = false,
  disabled,
  title,
  className,
  children,
  onClick,
  ...props
}: ButtonProps) {
  // Shortcut-only controls still need a tooltip naming the action. Native titles can
  // appear over the preview's WebContentsView, where an HTML tooltip would be covered.
  const labelId = useId()
  const spinning = useDelayedLoading(loading)
  const iconOnly = Icon && (children === undefined || children === null || children === false)
  // With a shortcut, a labelled button's tooltip is its label and keys.
  const tooltip =
    title ??
    (iconOnly || shortcut
      ? (props['aria-label'] ?? (typeof children === 'string' ? children : undefined))
      : undefined)
  return (
    <button
      type="button"
      disabled={disabled && !loading}
      aria-busy={loading || undefined}
      title={tooltip && shortcut ? withShortcut(tooltip, shortcut) : tooltip}
      aria-keyshortcuts={shortcut && ariaShortcut(shortcut)}
      className={cn(
        buttonClass({
          variant,
          size,
          icon: Boolean(Icon && !iconOnly),
          trailing: Boolean(Trailing),
          bleed,
        }),
        className,
      )}
      {...props}
      aria-disabled={loading || props['aria-disabled']}
      aria-label={props['aria-label']}
      aria-labelledby={
        props['aria-labelledby'] ?? (loading && !Icon && !props['aria-label'] ? labelId : undefined)
      }
      onClick={(event) => {
        if (loading || props['aria-disabled']) {
          event.preventDefault()
          return
        }
        onClick?.(event)
      }}
    >
      {Icon && <SwapIcon icon={Icon} loading={spinning} className="size-3.5" />}
      {!iconOnly && (
        // Shrinks with the button and ends in "…" where it runs out (min-w-0, block truncate).
        <BusyLabel id={labelId} loading={spinning && !Icon} className="block truncate">
          {children}
        </BusyLabel>
      )}
      {shortcut && keys && (
        // On a filled button the keys take its text color. Out of the button's name:
        // aria-keyshortcuts says them.
        <Kbd
          aria-hidden="true"
          // Whole, whatever the room: squeezed, the keys would run out of their box.
          className="shrink-0"
          tone={variant === 'primary' || variant === 'danger' ? 'inherit' : 'muted'}
        >
          {shortcutText(shortcut)}
        </Kbd>
      )}
      {Trailing && <Trailing className="pointer-events-none size-3 shrink-0" aria-hidden="true" />}
    </button>
  )
}

interface IconButtonProps extends Omit<ComponentProps<'button'>, 'children'> {
  /** What it does, in words: the accessible name and the tooltip (required) */
  label: string
  /** Its keyboard shortcut, named in the tooltip */
  shortcut?: ShortcutId
  /** A tooltip other than the label, such as what it just did */
  title?: string
  icon: IconComponent
  size?: 'xs' | 'sm' | 'md'
  /** ghost, the default; primary for Send; secondary for a filled one like Stop */
  variant?: 'ghost' | 'primary' | 'secondary'
  /** Makes it a toggle: aria-pressed, and the neutral ON fill while pressed */
  pressed?: boolean
  /** Highlight a pressed toggle in the accent color (active creative mode like Design mode). */
  activeTone?: 'neutral' | 'accent'
  /** Turns the icon while something loads (Reload) */
  loading?: boolean
  /** Fills the icon's shape (Stop's square) */
  filled?: boolean
}

/**
 * Whether the icon in `mark` turns: while something loads and, that done, until it has come
 * round to upright from where it was. Stopped there, it would snap.
 */
function useTurning(mark: RefObject<HTMLElement | null>, loading: boolean) {
  const [turning, setTurning] = useState(false)
  if (loading && !turning) setTurning(true)
  useEffect(() => {
    const spin = turning && mark.current?.getAnimations().at(-1)
    if (!spin) return
    if (loading) {
      // Loading again before it came to rest, it turns on from upright
      spin.currentTime = 0
      return
    }
    const turned = spin.effect?.getComputedTiming().progress ?? 0
    const landing = mark.current?.animate(
      { transform: [`rotate(${turned}turn)`, 'rotate(1turn)'] },
      { duration: 300, easing: 'cubic-bezier(0.23, 1, 0.32, 1)', fill: 'forwards' },
    )
    landing?.addEventListener('finish', () => setTurning(false))
    return () => landing?.cancel()
  }, [mark, turning, loading])
  return turning
}

/** An action shown as an icon alone. Toolbars, panel headers, remove buttons in rows. */
export function IconButton({
  label,
  shortcut,
  icon: Icon,
  size = 'md',
  variant = 'ghost',
  pressed,
  activeTone = 'neutral',
  loading = false,
  filled = false,
  disabled,
  onClick,
  title,
  className,
  ...props
}: IconButtonProps) {
  const mark = useRef<HTMLSpanElement>(null)
  const turning = useTurning(mark, useDelayedLoading(loading))
  // A `title` of its own (what it just did) stands in for the label and keys for a moment.
  const tooltip = title ?? (shortcut ? withShortcut(label, shortcut) : label)
  return (
    <button
      type="button"
      disabled={disabled && !loading}
      aria-busy={loading || undefined}
      aria-label={label}
      title={tooltip}
      aria-keyshortcuts={shortcut && ariaShortcut(shortcut)}
      aria-pressed={pressed}
      className={cn(
        CONTROL,
        'shrink-0 justify-center',
        size === 'xs' ? 'size-5 rounded-sm' : size === 'sm' ? 'size-6' : 'size-7',
        iconLook(pressed, activeTone, variant),
        className,
      )}
      {...props}
      aria-disabled={loading || props['aria-disabled']}
      onClick={(event) => {
        if (loading || props['aria-disabled']) {
          event.preventDefault()
          return
        }
        onClick?.(event)
      }}
    >
      <SwapIcon
        ref={mark}
        icon={Icon}
        turning={turning}
        className={cn('size-3.5', filled && 'fill-current')}
      />
    </button>
  )
}

interface ToggleProps extends Omit<ComponentProps<'button'>, 'children'> {
  pressed: boolean
  icon?: IconComponent
  children: ReactNode
  /** md, the default; sm in a row of sm buttons (a turn's Follow up) */
  size?: 'sm' | 'md'
}

/** A labelled on/off control (aria-pressed). Its weight never changes with its state. */
export function Toggle({
  pressed,
  icon: Icon,
  size = 'md',
  title,
  className,
  children,
  ...props
}: ToggleProps) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      title={title}
      className={cn(
        CONTROL,
        BUTTON_SIZE[size],
        'shrink-0 justify-start',
        pressed ? ON : VARIANT.ghost,
        className,
      )}
      {...props}
    >
      {Icon && <Icon className="pointer-events-none size-3.5 shrink-0" aria-hidden="true" />}
      {children}
    </button>
  )
}

interface Segment<T extends string> {
  value: T
  label: string
  icon?: IconComponent
  /** Tooltip, when it should say more than the label */
  title?: string
  /** Its keyboard shortcut, named in the tooltip */
  shortcut?: ShortcutId
}

interface SegmentedControlProps<T extends string> {
  segments: readonly Segment<T>[]
  value: T
  onChange: (value: T) => void
  /** Names the group (or use aria-labelledby) */
  label?: string
  'aria-labelledby'?: string
  /** Icons only; each label becomes the segment's name and tooltip */
  iconOnly?: boolean
  /** Segments share the width and truncate (effort levels) */
  stretch?: boolean
  /** Shown but not choosable, e.g. while what it sets is switched off */
  disabled?: boolean
  className?: string
}

/** A segmented control's thumb: the chosen segment, raised off the --fill track. Both kits draw it. */
export const THUMB = 'rounded-sm bg-thumb shadow-control'

/**
 * The thumb slides, by transform and width, to a segment chosen with the pointer. Chosen from
 * the keyboard, shown for the first time, or with reduced motion, it's simply there.
 */
export const THUMB_MOTION =
  'transition-[translate,width] duration-(--duration-layout) ease-(--easing-move) motion-reduce:transition-none'

/** How long after a press the value it asked for still counts as the pointer's (it may come back from main). */
const POINTED_FOR = 1000

/**
 * Puts the thumb under the control's pressed segment, by the segment's layout box (offsets
 * ignore a popover's opening scale), or hides it while none is pressed. `placed` remembers
 * where it is, so a resize that moves nothing doesn't cut a slide short.
 */
function placeThumb(
  track: HTMLElement,
  thumb: HTMLElement,
  placed: RefObject<string | null>,
  slide: boolean,
) {
  const chosen = track.querySelector<HTMLElement>(':scope > button[aria-pressed="true"]')
  if (!chosen) {
    thumb.style.visibility = 'hidden'
    placed.current = null
    return
  }
  const place = `${chosen.offsetLeft}px ${chosen.offsetWidth}px`
  if (place === placed.current) return
  const atOnce = !slide || placed.current === null
  if (atOnce) thumb.style.transition = 'none'
  thumb.style.visibility = ''
  thumb.style.translate = `${chosen.offsetLeft}px`
  thumb.style.width = `${chosen.offsetWidth}px`
  if (atOnce) {
    // Takes the new place before the transition comes back, so it doesn't run from the old one.
    void thumb.offsetWidth
    thumb.style.transition = ''
  }
  placed.current = place
}

/**
 * One choice out of a few, side by side: the viewport, effort levels. A group of pressed
 * buttons on a filled track, 28px tall, the chosen one on a raised thumb.
 */
export function SegmentedControl<T extends string>({
  segments,
  value,
  onChange,
  label,
  'aria-labelledby': labelledBy,
  iconOnly = false,
  stretch = false,
  disabled = false,
  className,
}: SegmentedControlProps<T>) {
  const track = useRef<HTMLFieldSetElement>(null)
  const thumb = useRef<HTMLSpanElement>(null)
  const placed = useRef<string | null>(null)
  // The segment last pressed with the pointer, and when: the thumb slides only to that one.
  const pointed = useRef<{ value: T; at: number } | null>(null)
  const order = segments.map((segment) => segment.value).join('\n')

  // biome-ignore lint/correctness/useExhaustiveDependencies: other segments (`order`) put the chosen one somewhere else.
  useLayoutEffect(() => {
    const pointer = pointed.current
    pointed.current = null
    const slide =
      pointer !== null && pointer.value === value && performance.now() - pointer.at < POINTED_FOR
    if (track.current && thumb.current) placeThumb(track.current, thumb.current, placed, slide)
  }, [value, order])

  // The segments change size with the control (a popover's width, a font arriving): the thumb
  // follows at once rather than trailing behind.
  useEffect(() => {
    const fieldset = track.current
    if (!fieldset || order === '') return
    const observer = new ResizeObserver(() => {
      if (track.current && thumb.current) placeThumb(track.current, thumb.current, placed, false)
    })
    observer.observe(fieldset)
    for (const button of fieldset.querySelectorAll(':scope > button')) observer.observe(button)
    return () => observer.disconnect()
  }, [order])

  return (
    <fieldset
      ref={track}
      aria-label={label}
      aria-labelledby={labelledBy}
      disabled={disabled}
      className={cn(
        'no-drag relative isolate flex min-w-0 items-center gap-0.5 rounded-md bg-fill p-0.5 disabled:opacity-50',
        className,
      )}
    >
      <span
        ref={thumb}
        aria-hidden="true"
        className={cn('pointer-events-none absolute top-0.5 left-0 -z-1 h-6', THUMB, THUMB_MOTION)}
      />
      {segments.map((segment) => {
        const on = segment.value === value
        const Icon = segment.icon
        const title = segment.title ?? (iconOnly ? segment.label : undefined)
        return (
          <button
            key={segment.value}
            type="button"
            aria-pressed={on}
            aria-label={iconOnly ? segment.label : undefined}
            title={title && segment.shortcut ? withShortcut(title, segment.shortcut) : title}
            aria-keyshortcuts={segment.shortcut && ariaShortcut(segment.shortcut)}
            onClick={(event) => {
              // A click from the keyboard (Space, Enter) has no pointer behind it: detail 0.
              pointed.current =
                event.detail > 0 ? { value: segment.value, at: performance.now() } : null
              onChange(segment.value)
            }}
            className={cn(
              'flex h-6 items-center justify-center rounded-sm text-small font-medium transition-[color,opacity]',
              PRESS,
              iconOnly ? 'w-6' : stretch ? 'px-1.5' : 'px-2',
              stretch && 'min-w-0 flex-auto',
              on ? 'text-fg' : 'text-muted enabled:hover:text-fg',
            )}
          >
            {Icon && <Icon className="pointer-events-none size-3.5 shrink-0" aria-hidden="true" />}
            {!iconOnly && <span className="truncate">{segment.label}</span>}
          </button>
        )
      })}
    </fieldset>
  )
}

/**
 * Something is in progress. sm (12px) inline next to text and inside buttons; md (16px)
 * for a centered loading state. Takes the current text color. It turns in 24 steps a second,
 * nearly smooth at this size: the window is drawn again for each, all the time an agent works.
 */
export function Spinner({ size = 'sm', className }: { size?: 'sm' | 'md'; className?: string }) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      className={cn(
        'pointer-events-none shrink-0 animate-spin select-none [animation-timing-function:steps(24)]',
        size === 'sm' ? 'size-3' : 'size-4',
        className,
      )}
    >
      <circle cx="8" cy="8" r="6.25" stroke="currentColor" strokeOpacity="0.25" strokeWidth="1.5" />
      <path
        d="M14.25 8A6.25 6.25 0 0 0 8 1.75"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  )
}

/** Code inside running text: a command, a file name, a branch. A step smaller than its text. */
export function Code({ children, className }: { children: ReactNode; className?: string }) {
  return <code className={cn('inline-code', className)}>{children}</code>
}

/** Words with their `backticked` spans as code; the rest stays text. */
export function withCode(text: string) {
  return text.split(/`([^`\n]+)`/).map((part, index) =>
    // Odd parts are the code; the list never reorders.
    // biome-ignore lint/suspicious/noArrayIndexKey: see above
    index % 2 ? <Code key={index}>{part}</Code> : part,
  )
}

interface KbdProps extends ComponentProps<'kbd'> {
  /** muted (default) in running text; inherit takes the text's color, inside a filled button */
  tone?: 'muted' | 'inherit'
}

/** A key or shortcut named in running text, e.g. ⌘D. */
export function Kbd({ children, tone = 'muted', className, ...props }: KbdProps) {
  return (
    <kbd
      className={cn(
        'inline-flex h-4 min-w-4 items-center justify-center rounded-sm px-1 font-sans text-caption font-medium',
        tone === 'muted' ? 'bg-fill text-muted' : 'ring-1 ring-current/40 text-current',
        className,
      )}
      {...props}
    >
      {children}
    </kbd>
  )
}

/** A shortcut as keycaps, one per key: ⇧ ⌘ L. */
export function Keys({ keys }: { keys: readonly string[] }) {
  return (
    <kbd className="inline-flex shrink-0 items-center gap-0.5">
      {keys.map((key) => (
        <Kbd key={key}>{key}</Kbd>
      ))}
    </kbd>
  )
}

interface TextButtonProps extends ComponentProps<'button'> {
  /** accent (default): an action in running text. muted: a quieter one beside a label. */
  tone?: 'accent' | 'muted'
  loading?: boolean
}

/**
 * An action that reads as text: "Check now" beside a status, a link-like step inside a
 * sentence. Small and medium weight; hover underlines it.
 */
export function TextButton({
  tone = 'accent',
  loading = false,
  disabled,
  onClick,
  children,
  className,
  ...props
}: TextButtonProps) {
  const spinning = useDelayedLoading(loading)
  return (
    <button
      type="button"
      className={cn(
        'text-small font-medium relative before:absolute before:-inset-1 before:no-drag no-drag inline-flex items-center gap-1 rounded-sm underline-offset-2 transition-[color,opacity] hover:underline disabled:pointer-events-none disabled:opacity-50 aria-disabled:pointer-events-none aria-disabled:opacity-50',
        PRESS,
        tone === 'accent' ? 'text-accent-text' : 'text-muted hover:text-fg',
        className,
      )}
      {...props}
      disabled={disabled && !loading}
      aria-disabled={loading || props['aria-disabled']}
      aria-busy={loading || undefined}
      onClick={(event) => {
        if (loading || props['aria-disabled']) {
          event.preventDefault()
          return
        }
        onClick?.(event)
      }}
    >
      <BusyLabel loading={spinning}>{children}</BusyLabel>
    </button>
  )
}

/**
 * A link in running text to a page that opens in the browser (Terms, Privacy policy): the
 * text's own color with a thin underline, full strength when pointed at. Its hit area reaches
 * 4px past the words, as a TextButton's does.
 */
export function Link({ className, children, ...props }: ComponentProps<'a'>) {
  return (
    <a
      target="_blank"
      rel="noreferrer"
      {...props}
      className={cn(
        'relative rounded-sm underline decoration-from-font underline-offset-2 transition-[color,opacity] before:absolute before:-inset-1 hover:text-fg',
        PRESS,
        className,
      )}
    >
      {children}
    </a>
  )
}

interface PromptButtonProps extends Omit<ComponentProps<'button'>, 'className'> {
  /** Sending: a spinner before the text, and it's disabled */
  loading?: boolean
}

/**
 * A suggested prompt in a list of ideas to start with: a small secondary button whose text
 * wraps over as many lines as it needs, rather than truncating.
 */
export function PromptButton({
  loading = false,
  disabled,
  children,
  onClick,
  ...props
}: PromptButtonProps) {
  const labelId = useId()
  const spinning = useDelayedLoading(loading)
  return (
    <button
      type="button"
      disabled={disabled && !loading}
      aria-busy={loading || undefined}
      className={cn(
        'no-drag inline-flex max-w-full cursor-pointer items-center gap-1 rounded-lg px-2.5 py-1.5 text-left text-small font-medium transition-[color,background-color,border-color,opacity,scale] motion-safe:active:not-aria-disabled:not-disabled:scale-[0.985]',
        PRESS,
        VARIANT.secondary,
      )}
      {...props}
      aria-disabled={loading || props['aria-disabled']}
      aria-label={props['aria-label']}
      aria-labelledby={
        props['aria-labelledby'] ?? (loading && !props['aria-label'] ? labelId : undefined)
      }
      onClick={(event) => {
        if (loading || props['aria-disabled']) {
          event.preventDefault()
          return
        }
        onClick?.(event)
      }}
    >
      <BusyLabel id={labelId} loading={spinning}>
        {children}
      </BusyLabel>
    </button>
  )
}

interface ProgressProps {
  /** 0 to 1; leave it out while there's no telling how far along it is */
  value?: number
  /** What's progressing, for assistive tech */
  label: string
  className?: string
}

/**
 * Where a meter's bar sits for `value` (0 to 1): as wide as its track, which clips it, and slid
 * back by what's left, so its end stays round where scaling would squash it.
 */
export const filledTo = (value: number) =>
  `translateX(${(Math.max(0, Math.min(1, value)) - 1) * 100}%)`

/** How far along something is: a 4px neutral bar on a fill track. */
export function Progress({ value, label, className }: ProgressProps) {
  const known = value !== undefined
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={known ? 0 : undefined}
      aria-valuemax={known ? 100 : undefined}
      aria-valuenow={known ? Math.round(value * 100) : undefined}
      className={cn('h-1 w-full overflow-hidden rounded-full bg-fill', className)}
    >
      <div
        // Remounted when it becomes known, so the sweep doesn't slide into the value.
        key={known ? 'known' : 'unknown'}
        className={cn(
          'h-full rounded-full bg-muted transition-transform duration-(--motion-panel) motion-reduce:transition-none',
          // Unknown: a third of the bar sweeps across; with reduced motion it pulses in place.
          !known && 'w-1/3 animate-sweep motion-reduce:w-full motion-reduce:animate-pulse',
        )}
        style={known ? { transform: filledTo(value) } : undefined}
      />
    </div>
  )
}

/**
 * A count or an order on the corner of something: the number of a picked element. 16px, accent,
 * like the outlines it sits on.
 */
export function Counter({ children, className, ...rest }: ComponentProps<'span'>) {
  return (
    <span
      {...rest}
      className={cn(
        'flex size-4 shrink-0 items-center justify-center rounded-full bg-accent text-caption font-medium text-accent-fg tabular-nums',
        className,
      )}
    >
      {children}
    </span>
  )
}
