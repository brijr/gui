import { performance } from 'node:perf_hooks'
import { app, ipcMain, systemPreferences, type WebContents } from 'electron'
import { Events, Send } from '../shared/ipc'
import { Spring, type SpringConfig } from '../shared/motion'

/*
 * The main process's side of src/shared/motion.ts. The floating chat is a native view, so its
 * motion is main's: a pair of springs stepped on the display's frames, each step moving the
 * view with `setBounds`.
 */

export interface Point {
  x: number
  y: number
}

/**
 * The system's Reduce motion setting, read when an animation starts. Unpackaged builds take
 * GUI_E2E_REDUCED_MOTION=1 or 0 over it, so the end-to-end tests don't depend on the machine
 * they run on (CI's runner has Reduce motion on).
 */
export function prefersReducedMotion() {
  const forced = app.isPackaged ? undefined : process.env.GUI_E2E_REDUCED_MOTION
  if (forced === '1') return true
  if (forced === '0') return false
  try {
    return systemPreferences.getAnimationSettings().prefersReducedMotion
  } catch {
    return false
  }
}

/**
 * Without the page's frames for this long (it's hidden, or busy), a timer steps in, at about
 * 60 Hz, until they come back.
 */
const FALLBACK_MS = 34
const FALLBACK_INTERVAL_MS = 1000 / 60

/** Steps what moves on a page's frames, to `now` (`performance.now()`). */
type FrameTick = (now: number) => void

/** One page's frames: what steps on them, and the timer that covers for them. */
interface FrameClock {
  ticks: Set<FrameTick>
  /** When the page last sent a frame; the timer's own steps don't count, so once it takes
   *  over it steps on every tick, not every third, until the page's frames come back. */
  lastFrame: number
  fallback: NodeJS.Timeout
}

const frameClocks = new Map<WebContents, FrameClock>()
let listening = false

/**
 * Runs `tick` once per frame the display shows, until the returned stop is called. Main has no
 * vsync of its own, and a timer at the refresh rate beats against it (timers land on whole
 * milliseconds and drift), so a moving view judders: a frame repeated, then a double step.
 * Instead `contents`' page (the preload) sends a message from each of its animation frames
 * while asked to. A timer covers for it while it has none.
 *
 * Everything on one page's frames steps together, to the same `now`: the page's messages and
 * the timer are shared, so two views that move as one (the chat docking, the preview narrowing
 * beside it) never come apart, however late the frames are.
 */
export function onDisplayFrames(contents: WebContents, tick: FrameTick): () => void {
  if (!listening) {
    listening = true
    ipcMain.on(Send.displayFrame, (event) => {
      const clock = frameClocks.get(event.sender)
      if (!clock) return
      clock.lastFrame = performance.now()
      stepAll(clock, clock.lastFrame)
    })
  }
  const clock = frameClocks.get(contents) ?? startClock(contents)
  // Its own, so the same function given twice steps twice.
  const step: FrameTick = (now) => tick(now)
  clock.ticks.add(step)
  return () => {
    if (!clock.ticks.delete(step) || clock.ticks.size > 0) return
    clearInterval(clock.fallback)
    frameClocks.delete(contents)
    if (!contents.isDestroyed()) contents.send(Events.displayFrames, false)
  }
}

function startClock(contents: WebContents): FrameClock {
  const clock: FrameClock = {
    ticks: new Set(),
    lastFrame: performance.now(),
    fallback: setInterval(() => {
      const now = performance.now()
      if (now - clock.lastFrame > FALLBACK_MS) stepAll(clock, now)
    }, FALLBACK_INTERVAL_MS),
  }
  frameClocks.set(contents, clock)
  if (!contents.isDestroyed()) contents.send(Events.displayFrames, true)
  return clock
}

function stepAll(clock: FrameClock, now: number) {
  for (const each of [...clock.ticks]) each(now)
}

/**
 * Steps follow real time, so a late tick catches up (the springs are exact for any step); a
 * stall longer than this is taken as this long.
 */
const MAX_STEP = 0.1

/**
 * The seconds a spring in main steps for `elapsed` real seconds: capped at MAX_STEP, and in
 * unpackaged builds slowed by `globalThis.guiMotionScale` (say 10, ten times slower), so the
 * end-to-end tests can capture a morph partway through.
 */
export function motionStep(elapsed: number) {
  const step = Math.min(elapsed, MAX_STEP)
  if (app.isPackaged) return step
  const scale = (globalThis as { guiMotionScale?: number }).guiMotionScale
  return typeof scale === 'number' && scale > 0 ? step / scale : step
}

interface FlightOptions {
  /** The page whose frames it steps on: the window's own */
  frames: WebContents
  from: Point
  /** Units per second: the release velocity of a throw, or a flight's that was redirected */
  velocity: Point
  config: SpringConfig
  /**
   * Where it's going, asked again before every step: the window, the canvas or the panel's
   * size can change mid-flight, and the flight follows.
   */
  target: () => Point
  /** After every step: lay the view out at `point` */
  frame: () => void
  /** Once it's landed on its target */
  rest: () => void
}

/**
 * A point (the floating panel's anchored corner) springing to a target, X and Y on springs of
 * their own. Steps on the display's frames until both rest, then lands exactly on the
 * target and stops its timer. `stop` leaves it where it is, for a grab mid-flight.
 */
export class Flight {
  private readonly x: Spring
  private readonly y: Spring
  private unsubscribe: (() => void) | null
  private last = performance.now()
  private readonly options: FlightOptions

  constructor(options: FlightOptions) {
    this.options = options
    const { from, velocity, config } = options
    const target = options.target()
    this.x = new Spring(from.x, { target: target.x, velocity: velocity.x, config })
    this.y = new Spring(from.y, { target: target.y, velocity: velocity.y, config })
    this.unsubscribe = onDisplayFrames(options.frames, (now) => {
      try {
        this.tick(now)
      } catch (error) {
        // A window gone mid-flight: stop here rather than fail at the display's rate.
        this.stop()
        console.error('[gui] panel flight stopped', error)
      }
    })
  }

  /** Where it is now. */
  get point(): Point {
    return { x: this.x.value, y: this.y.value }
  }

  /** How fast it's moving, in units per second. */
  get velocity(): Point {
    return { x: this.x.velocity, y: this.y.velocity }
  }

  get running() {
    return this.unsubscribe !== null
  }

  /** Stops where it is. */
  stop() {
    this.unsubscribe?.()
    this.unsubscribe = null
  }

  /** Lands on its target now, without the rest of the motion. */
  finish() {
    if (!this.running) return
    this.stop()
    const target = this.options.target()
    this.x.retarget(target.x)
    this.y.retarget(target.y)
    this.x.finish()
    this.y.finish()
    this.options.rest()
  }

  private tick(now: number) {
    if (!this.running) return
    const dt = motionStep((now - this.last) / 1000)
    this.last = now
    const target = this.options.target()
    this.x.retarget(target.x)
    this.y.retarget(target.y)
    this.x.step(dt)
    this.y.step(dt)
    if (this.x.atRest() && this.y.atRest()) {
      this.stop()
      this.x.finish()
      this.y.finish()
      this.options.rest()
      return
    }
    this.options.frame()
  }
}
