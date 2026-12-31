import { useEffect, useState } from 'react'
import type { WindowState } from '../../../shared/types'
import { gui } from './api'
import { followState } from './follow-state'

export function useWindowState() {
  const [state, setState] = useState<WindowState | null>(null)
  useEffect(() => followState(gui, setState), [])
  return state
}
