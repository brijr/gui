import { describe, expect, spyOn, test } from 'bun:test'
import { agentPointer, tabSeen } from '../src/main/agent-pointer'
import { DWELL_MS } from '../src/main/input-pace'
import type { TabHost } from '../src/main/tab-host'

const GLIDE = 700

/** A pointer over a page the user watches or not, and what its overlay was told. */
function pointer({ watched = true, inSight = true, guiding = false } = {}) {
  const now = { watched, inSight }
  const told: string[] = []
  const picker = {
    guiding,
    guideCursor: (_at: { x: number; y: number }, ms?: number) => {
      told.push(`cursor ${ms ?? 'glides'}`)
      return ms ?? GLIDE
    },
    guideClick: () => void told.push('click'),
    guideShowAt: () => void told.push('show'),
    guideKey: () => void told.push('key'),
    followScroll: () => void told.push('scroll'),
  }
  const made = agentPointer({
    picker,
    inSight: () => now.inSight,
    watched: () => now.watched,
    begin: () => {
      if (now.inSight) picker.guiding = true
      return now.inSight
    },
  })
  return { made, told, now, picker }
}

/** Runs `move`, and gives every wait it asked for, which end at once here. */
async function waits(move: () => Promise<void>) {
  const asked: number[] = []
  const timer = spyOn(globalThis, 'setTimeout').mockImplementation(((
    run: () => void,
    ms: number,
  ) => {
    asked.push(ms)
    queueMicrotask(run)
    return 0
  }) as unknown as typeof setTimeout)
  try {
    await move()
  } finally {
    timer.mockRestore()
  }
  return asked
}

const at = { x: 40, y: 60 }

describe("the agent's pointer", () => {
  test('watched, it glides, rests, then clicks', async () => {
    const { made, told } = pointer()
    expect(made.paced()).toBe(true)
    expect(await waits(() => made.move(at, { click: true }))).toEqual([GLIDE + DWELL_MS])
    expect(told).toEqual(['cursor glides', 'click'])
  })

  test('unwatched, no input waits for it, and it is where the agent acted', async () => {
    const { made, told, picker } = pointer({ watched: false })
    expect(made.paced()).toBe(false)
    expect(await waits(() => made.move(at, { click: true }))).toEqual([])
    expect(await waits(() => made.move(at, { ms: 600, passing: true }))).toEqual([])
    expect(told).toEqual(['cursor 0', 'click', 'cursor 0'])
    // Shown when the user comes back.
    expect(picker.guiding).toBe(true)
  })

  test('a walkthrough under way when the page goes out of view holds no input up', async () => {
    const { made, now } = pointer({ guiding: true })
    expect(made.paced()).toBe(true)
    now.watched = false
    expect(made.paced()).toBe(false)
    expect(await waits(() => made.move(at))).toEqual([])
    // Back in view, it takes its time again.
    now.watched = true
    expect(made.paced()).toBe(true)
    expect(await waits(() => made.move(at))).toEqual([GLIDE + DWELL_MS])
  })

  test('while the user picks, or a sheet covers the page, nothing shows and nothing waits', async () => {
    const { made, told } = pointer({ inSight: false })
    expect(made.paced()).toBe(false)
    expect(await waits(() => made.move(at, { click: true }))).toEqual([])
    expect(told).toEqual([])
  })
})

describe('whether anyone can see a tab', () => {
  const tab = { id: 'mine' }
  const seen = (state: {
    active?: string
    visible?: boolean
    minimized?: boolean
    gone?: boolean
  }) =>
    tabSeen(
      {
        isActive: (each: { id: string }) => each.id === (state.active ?? 'mine'),
        win: {
          isDestroyed: () => state.gone ?? false,
          isVisible: () => {
            if (state.gone) throw new Error('Object has been destroyed')
            return state.visible ?? true
          },
          isMinimized: () => state.minimized ?? false,
          // Another app has the keyboard: the user may well be watching.
          isFocused: () => false,
        },
      } as unknown as TabHost,
      tab,
    )

  test('in front in a window on screen, with or without the keyboard', () => {
    expect(seen({})).toBe(true)
  })

  test('not behind another tab, nor in a hidden, minimized or closed window', () => {
    expect(seen({ active: 'other' })).toBe(false)
    expect(seen({ visible: false })).toBe(false)
    expect(seen({ minimized: true })).toBe(false)
    expect(seen({ gone: true })).toBe(false)
  })
})
