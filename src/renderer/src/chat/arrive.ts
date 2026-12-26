import { createContext, useContext, useState } from 'react'

/** What arrives above the message box (a notice, the queue) rises in as a transcript row does. */
const ARRIVE = 'motion-safe:animate-row-in motion-reduce:animate-row-fade'

/** True once the composer has been on screen a frame (Composer's `settled`). */
export const ComposerSettled = createContext(true)

/** Whether something showed up after the composer did, not with it. */
export function useArrives() {
  const settled = useContext(ComposerSettled)
  const [arrives] = useState(settled)
  return arrives
}

/** ARRIVE, for something that shows up after the composer did; nothing if it came with it. */
export function useArrive() {
  return useArrives() ? ARRIVE : undefined
}
