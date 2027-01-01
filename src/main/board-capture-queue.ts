import { untilQuiet } from './user-input'

/**
 * What goes first: what the user or the agent waits for (a screenshot, an export, a sharp part),
 * then the thumbnails in view, then those of pages just rewritten. What's left is `background`
 * or below it, and waits while the user is doing something. `last` is after every other.
 */
export const CAPTURE_PRIORITY = {
  last: -2,
  background: 0,
  rewritten: 1,
  visible: 2,
  interactive: 3,
} as const

/** How long the user has done nothing before a capture nobody is looking at starts. */
const QUIET_MS = 300

export interface CaptureJob<T> {
  done: Promise<T | null>
  cancel(): void
  promote(priority: number): void
}

interface PendingJob {
  priority(): number
  run(): Promise<void>
  yields(): boolean
  cancel(): void
}

/** All boards share this budget; requested screenshots can pass queued thumbnails. */
export class BoardCaptureQueue {
  private pending: PendingJob[] = []
  private running = new Set<PendingJob>()
  private pumping = false
  private waiting: ReturnType<typeof setTimeout> | null = null

  /** `quietIn` says in how many milliseconds a background capture may start: 0 is now. */
  constructor(
    private readonly concurrency = 1,
    private readonly quietIn: () => number = () => 0,
  ) {
    if (concurrency < 1) throw new Error('Capture concurrency must be positive')
  }

  /**
   * `priority` is asked for each time one is picked: what's in view changes while they wait. One
   * that `yields` is cancelled as soon as one that doesn't is waiting for its turn.
   */
  schedule<T>(
    priority: number | (() => number),
    run: (signal: AbortSignal) => Promise<T>,
    yields: () => boolean = () => false,
  ): CaptureJob<T> {
    const abort = new AbortController()
    let finish!: (result: T | null) => void
    let fail!: (error: unknown) => void
    const done = new Promise<T | null>((resolve, reject) => {
      finish = resolve
      fail = reject
    })
    let raised = Number.NEGATIVE_INFINITY
    const job: PendingJob = {
      priority: () => Math.max(raised, typeof priority === 'number' ? priority : priority()),
      run: async () => {
        try {
          const result = await run(abort.signal)
          finish(abort.signal.aborted ? null : result)
        } catch (error) {
          if (abort.signal.aborted) finish(null)
          else fail(error)
        }
      },
      yields,
      cancel: () => {
        abort.abort()
        const index = this.pending.indexOf(job)
        if (index < 0) return
        this.pending.splice(index, 1)
        finish(null)
      },
    }
    this.pending.push(job)
    this.pumpSoon()
    return {
      done,
      cancel: job.cancel,
      promote: (priority) => {
        raised = Math.max(priority, raised)
        this.pumpSoon()
      },
    }
  }

  /** The first of those that matter most now, taken off the list; null when they're to wait. */
  private next() {
    let at = -1
    let most = Number.NEGATIVE_INFINITY
    for (let i = 0; i < this.pending.length; i++) {
      const priority = this.pending[i].priority()
      if (at >= 0 && priority <= most) continue
      at = i
      most = priority
    }
    if (at < 0) return null
    const wait = most > CAPTURE_PRIORITY.background ? 0 : this.quietIn()
    if (wait > 0) {
      this.waiting ??= setTimeout(() => {
        this.waiting = null
        this.pumpSoon()
      }, wait)
      return null
    }
    return this.pending.splice(at, 1)[0]
  }

  private pumpSoon() {
    if (this.pumping) return
    this.pumping = true
    queueMicrotask(() => {
      this.pumping = false
      while (this.running.size < this.concurrency) {
        const next = this.next()
        if (!next) return
        this.running.add(next)
        void next.run().finally(() => {
          this.running.delete(next)
          this.pumpSoon()
        })
      }
      if (this.pending.some((job) => !job.yields()))
        for (const job of this.running) if (job.yields()) job.cancel()
    })
  }
}

export const boardCaptureQueue = new BoardCaptureQueue(1, () => untilQuiet(QUIET_MS))
