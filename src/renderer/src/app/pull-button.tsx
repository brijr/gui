import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { SPRINGS, Spring } from '../../../shared/motion'
import type { BranchStatus } from '../../../shared/types'
import { gui } from '../lib/api'
import { cn } from '../lib/cn'
import { ArrowDown, Check } from '../lib/icons'
import { animateSpring, motionMs, prefersReducedMotion, usePresence } from '../lib/motion'
import { CONTROL, Spinner } from '../lib/ui'
import { presence, unfold } from './tool-toggle'

/*
 * New commits on the branch's remote, right after the branch's name in the project button: an
 * arrow and how many. Pointed at, or focused from the keyboard, it opens to its words, "Get 2
 * commits", as a tool's name does (tool-toggle.tsx); a click brings them in. The arrow gives
 * its place to the spinner meanwhile, then to a check, and the button leaves.
 *
 * Its width is one spring, from nothing through the arrow and number to all its words, so it can
 * turn round anywhere on the way. The project button keeps that much room before its chevron
 * (`--pull-room`, on the toolbar), and the address field stays where it is while it has any to
 * spare (AddressBar). It shows at once, without moving, with what a tab or project opens with.
 */

/** Between the button and the chevron, in px */
const GAP = 4
/** How long the check stays once the commits are in */
const DONE_MS = 1500
/** Pointed at for this long, it opens: passing over it on the way to something else doesn't. */
const HOVER_MS = 80
/** What a tab or project has to show this soon after it opens is there, rather than arriving. */
const OPENING_MS = 1000

export interface Pull {
  /** Commits the remote branch has and this one doesn't */
  count: number
  phase: 'ready' | 'pulling' | 'done'
}

interface Pulled {
  scene: string
  count: number
  phase: 'pulling' | 'done'
}

/**
 * What the button has to say in `scene` (a tab, its project and branch): commits to get, getting
 * them, or that they're in, for a moment after a pull the user asked for. Null with nothing.
 */
export function usePull(branch: BranchStatus | null, scene: string): Pull | null {
  const behind = branch?.behind ?? 0
  const pulling = branch?.pulling ?? false
  const [last, setLast] = useState<Pulled | null>(null)
  const current = last?.scene === scene ? last : null

  // The count can change while it pulls (it asks the remote first), and reads 0 once it's over.
  const count = behind || current?.count || 0
  let next: Pulled | null = null
  if (pulling) next = count ? { scene, count, phase: 'pulling' } : null
  else if (current) next = branch?.got ? { ...current, phase: 'done' } : null
  if (next?.phase !== last?.phase || next?.count !== last?.count || next?.scene !== last?.scene)
    setLast(next)

  useEffect(() => {
    if (last?.phase !== 'done') return
    const timer = setTimeout(() => setLast(null), DONE_MS)
    return () => clearTimeout(timer)
  }, [last])

  if (next) return { count: next.count, phase: next.phase }
  return behind > 0 ? { count: behind, phase: 'ready' } : null
}

const number = (count: number) => count.toLocaleString('en-US')
const commits = (count: number) => (count === 1 ? 'commit' : 'commits')

/** The button's words, also its name for assistive tech. */
export function pullLabel({ count, phase }: Pull) {
  const verb = { ready: 'Get', pulling: 'Getting', done: 'Got' }[phase]
  return `${verb} ${number(count)} ${commits(count)}`
}

/** Its tooltip: what's there, then what a click does, or why it can't just now. */
function pullTitle(pull: Pull, branch: string | null, agentWorking: boolean) {
  const { count, phase } = pull
  if (phase !== 'ready') return pullLabel(pull)
  const news = `${number(count)} new ${commits(count)}${branch ? ` on ${branch}` : ''}`
  const them = count === 1 ? 'it' : 'them'
  return agentWorking
    ? `${news}\nYou can get ${them} when your agent is done`
    : `${news}\nClick to bring ${them} into your project`
}

const same = (a: Pull | null, b: Pull | null) => a?.count === b?.count && a?.phase === b?.phase

interface Motion {
  /** The room it takes, in px: its width and the gap after it */
  spring: Spring
  stop: (() => void) | null
  /** What it last showed for */
  seen: { shown: boolean; open: boolean; scene: string }
  /** When that tab or project came up */
  since: number
  /** The width it's leaving from; null while it stays */
  from: number | null
  /** What its words add to its width */
  words: number
  bar: HTMLElement | null
}

/** Its width as laid out: a press scales the button, which its box would count. */
const widthOf = (el: Element | null) =>
  el ? Number.parseFloat(getComputedStyle(el).width) || 0 : 0

/**
 * Its words open only where the address field can stay as it is (toolbar.tsx,
 * ADDRESS_KEEPS_PLACE): pointing at something mustn't move the rest of the bar. Short of that
 * the tooltip has them.
 */
function hasRoom(motion: Motion | null) {
  const flex = motion?.bar?.querySelector<HTMLElement>('[data-fit-flex]')
  const field = flex?.firstElementChild
  if (!motion?.bar || !flex || !field) return false
  const names = Number.parseFloat(motion.bar.style.getPropertyValue('--open-names')) || 0
  const spare =
    flex.clientWidth - motion.words - Number.parseFloat(getComputedStyle(field).maxWidth)
  return spare >= Math.abs(motion.spring.target + motion.words - names)
}

export function PullButton({
  pull,
  branch,
  agentWorking,
  scene,
  held,
  near,
  project,
}: {
  pull: Pull | null
  branch: string | null
  /** It waits while the agent works, so files don't change in the middle of a turn. */
  agentWorking: boolean
  /** What the toolbar shows (the tab, its project and branch): another shows at once */
  scene: string
  /** The mouse is down on the project button or this one: nothing moves until it's let go. */
  held: boolean
  /** The pointer is over the project button: commits just found wait until it's gone. */
  near: boolean
  /** The project button, which takes the keyboard when this one leaves with it */
  project: RefObject<HTMLButtonElement | null>
}) {
  const slot = useRef<HTMLSpanElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  const clip = useRef<HTMLSpanElement>(null)
  const motion = useRef<Motion | null>(null)
  const [over, setOver] = useState(false)
  const [pointed, setPointed] = useState(false)
  const [focused, setFocused] = useState(false)
  if (pointed && !over) setPointed(false)
  useEffect(() => {
    if (!over) return
    const timer = setTimeout(() => setPointed(hasRoom(motion.current)), HOVER_MS)
    return () => clearTimeout(timer)
  }, [over])

  // What it shows (`live`), and while it leaves, what it last showed.
  const [shown, setShown] = useState({ scene, live: pull, last: pull })
  const other = shown.scene !== scene
  const waits = !other && (held || (near && !shown.last))
  if (other || (!waits && !same(shown.live, pull)))
    setShown({ scene, live: pull, last: pull ?? (other ? null : shown.last) })
  const { live, last } = shown
  const phase = last?.phase
  const blocked = agentWorking && phase === 'ready'
  const open = !blocked && (pointed || focused)
  const digits = last ? number(last.count) : ''

  // biome-ignore lint/correctness/useExhaustiveDependencies: `digits` is part of what's measured.
  useLayoutEffect(() => {
    motion.current ??= {
      spring: new Spring(0),
      stop: null,
      seen: { shown: false, open: false, scene },
      since: performance.now(),
      from: null,
      words: 0,
      bar: null,
    }
    const now = motion.current
    const { spring, seen } = now
    now.seen = { shown: live !== null, open, scene }
    if (seen.scene !== scene) now.since = performance.now()
    now.bar ??= project.current?.closest('header') ?? null

    const el = slot.current
    const box = clip.current
    const inner = box?.firstElementChild
    if (!el || !box || !(inner instanceof HTMLElement)) {
      now.stop?.()
      now.stop = null
      now.from = null
      spring.retarget(0)
      spring.finish()
      now.bar?.style.removeProperty('--pull-room')
      setOver(false)
      setFocused(false)
      return
    }
    const words = [...inner.querySelectorAll<HTMLElement>('[data-pull-word]')]
    const full = words.map((word) => widthOf(word.firstElementChild))
    // Whole pixels at rest, so the chevron after it keeps them too.
    const closed = Math.ceil(words.reduce((sum, word) => sum - widthOf(word), widthOf(inner)))
    const more = Math.ceil(full.reduce((sum, width) => sum + width, 0))
    now.words = more

    const draw = (room: number) => {
      const width = Math.max(0, room - GAP)
      el.style.width = `${width}px`
      now.bar?.style.setProperty('--pull-room', `${room}px`)
      // Leaving, it goes as it is. Otherwise its words come once the arrow and number are whole.
      const whole = now.from ?? Math.max(closed, width)
      el.style.opacity = width < whole ? String(presence(width / whole)) : ''
      unfold(box, width, whole)
      if (now.from !== null) return
      const share = Math.max(0, width - closed) / more
      for (const [i, word] of words.entries()) unfold(word, (full[i] ?? 0) * share, full[i] ?? 0)
    }
    const target = live ? GAP + closed + (open ? more : 0) : 0
    const rest = () => {
      now.stop = null
      delete el.dataset.fitTo
      draw(target)
      if (live) return
      if (document.activeElement === button.current) project.current?.focus({ preventScroll: true })
      setOver(false)
      setFocused(false)
      setShown((was) => (was.live ? was : { ...was, last: null }))
    }
    if (live) now.from = null
    else now.from ??= Math.max(1, spring.value - GAP)

    const arriving = !seen.shown && live !== null
    const still =
      prefersReducedMotion() ||
      seen.scene !== scene ||
      (arriving && performance.now() - now.since < OPENING_MS)
    now.stop?.()
    spring.retarget(target, target < spring.value ? SPRINGS.exit : SPRINGS.default)
    if (still || spring.atRest(0.1)) {
      spring.finish()
      rest()
      return
    }
    el.dataset.fitTo = String(target)
    now.stop = animateSpring(spring, { precision: 0.1, update: draw, rest })
  }, [live, open, digits, scene])
  useLayoutEffect(
    () => () => {
      motion.current?.stop?.()
      motion.current?.bar?.style.removeProperty('--pull-room')
      motion.current = null
    },
    [],
  )

  const leaving = !live
  return (
    <>
      <span role="status" className="sr-only">
        {live?.phase === 'done' && pullLabel(live)}
      </span>
      {last && (
        // After the branch's name, inside the project button, which leaves it the room
        // (`--pull-room`). Apart from the button, whose own opacity eases when it's pressed.
        <span
          ref={slot}
          className="absolute inset-y-1 left-[calc(anchor(--project-line_right)+6px)] flex w-0"
        >
          <button
            ref={button}
            type="button"
            data-pull={last.phase}
            aria-label={pullLabel(last)}
            title={leaving ? undefined : pullTitle(last, branch, agentWorking)}
            aria-busy={last.phase === 'pulling' || undefined}
            aria-disabled={blocked || last.phase !== 'ready' || undefined}
            className={cn(
              CONTROL,
              // 20px tall, as the controls inside the address field.
              'relative w-full rounded-sm bg-fill text-small text-muted tabular-nums',
              // 40px each way, clear of the branch's own button (WorktreeButton) and the chevron.
              'before:absolute before:-inset-y-2.5 before:-right-[3px] before:-left-0.5 before:no-drag',
              blocked ? '*:opacity-50' : !leaving && 'hover:tint hover:text-fg',
            )}
            onPointerEnter={() => setOver(true)}
            onPointerLeave={() => setOver(false)}
            onFocus={(event) =>
              setFocused(event.currentTarget.matches(':focus-visible') && hasRoom(motion.current))
            }
            onBlur={() => setFocused(false)}
            onClick={() => {
              if (live?.phase === 'ready' && !blocked) gui.pullBranch()
            }}
          >
            <span ref={clip} aria-hidden="true" className="h-full overflow-hidden">
              <span className="flex h-full w-max items-center px-1.5">
                <PullMark phase={last.phase} />
                <span data-pull-word="" className="w-0 shrink-0 overflow-hidden">
                  <span className="grid w-max pr-[3px] *:col-start-1 *:row-start-1">
                    <span className={cn(last.phase === 'done' && 'invisible')}>Get</span>
                    <span className={cn(last.phase !== 'done' && 'invisible')}>Got</span>
                  </span>
                </span>
                <span>{digits}</span>
                <span data-pull-word="" className="w-0 shrink-0 overflow-hidden">
                  <span className="block w-max pl-[3px]">{commits(last.count)}</span>
                </span>
              </span>
            </span>
          </button>
        </span>
      )}
    </>
  )
}

/** The arrow, the spinner while it pulls, then a check: each fades into the next in one place. */
function PullMark({ phase }: { phase: Pull['phase'] }) {
  const spinning = usePresence(phase === 'pulling', motionMs('--motion-exit'))
  const look = (shown: boolean) =>
    cn(
      'size-3 transition-[opacity,scale] duration-(--motion-pop)',
      !shown && 'opacity-0 motion-safe:scale-75',
    )
  return (
    <span className="mr-[3px] grid size-3 shrink-0 *:col-start-1 *:row-start-1">
      <ArrowDown className={look(phase === 'ready')} />
      {spinning && (
        <span
          className={cn(
            'transition-opacity duration-(--motion-exit) starting:opacity-0',
            phase !== 'pulling' && 'opacity-0',
          )}
        >
          <Spinner />
        </span>
      )}
      <Check className={look(phase === 'done')} />
    </span>
  )
}
