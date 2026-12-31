import { type MouseEvent, type PointerEvent, type RefObject, useLayoutEffect, useRef } from 'react'
import { ANSWER_AFTER_MS } from '../../../shared/types'

/** Where Stop stood as it went, and when. */
export interface StopGone {
  box: { left: number; right: number; top: number; bottom: number }
  at: number
}

/**
 * Whether a press at `x`, `y`, made at `at`, was for the Stop that stood there until a moment
 * before: they were on their way to it as the reply ended by itself.
 */
export function meantStop(gone: StopGone | null, x: number, y: number, at: number) {
  if (!gone || at - gone.at >= ANSWER_AFTER_MS) return false
  const { left, right, top, bottom } = gone.box
  return x >= left && x <= right && y >= top && y <= bottom
}

/**
 * Send comes to stand where Stop was as a reply ends, and would send what's half written to
 * someone who meant to stop it. Handlers for Send that keep such a press from doing anything;
 * its keys, and a press beside where Stop was, always send. So does every press in a chat with no
 * messages yet (`empty`): there they stopped the reply themselves, for the new chat. `stop` is
 * there while `working`, and as it goes.
 */
export function useLateStop(stop: RefObject<HTMLElement | null>, working: boolean, empty: boolean) {
  const gone = useRef<StopGone | null>(null)
  /** The pointer whose press was for Stop, until it's down again */
  const late = useRef<number | null>(null)
  useLayoutEffect(() => {
    if (!working) return
    return () => {
      const box = stop.current?.getBoundingClientRect()
      gone.current = box ? { box, at: performance.now() } : null
    }
  }, [stop, working])
  return {
    onPointerDown: ({ clientX, clientY, timeStamp, pointerId }: PointerEvent) => {
      const meant = !empty && meantStop(gone.current, clientX, clientY, timeStamp)
      late.current = meant ? pointerId : null
    },
    // Or it would take the keyboard from the message box.
    onMouseDown: (event: MouseEvent) => {
      if (late.current !== null) event.preventDefault()
    },
    onClick: (event: MouseEvent) => {
      // Return in the message box clicks it too, with an id no pointer has.
      const { pointerId } = event.nativeEvent as globalThis.PointerEvent
      if (late.current !== null && pointerId === late.current) event.preventDefault()
    },
  }
}
