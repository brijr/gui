import type { Point } from '../shared/types'
import { DWELL_MS } from './input-pace'
import { prefersReducedMotion } from './panel-flight'
import type { Picker } from './picker'
import type { AgentPointer } from './preview-interactions'
import type { TabHost } from './tab-host'

/**
 * Whether anyone can see the tab's page: it's the tab in its window, and the window is neither
 * hidden nor minimized. One without the keyboard, or on another screen, is still watched.
 */
export function tabSeen(host: Pick<TabHost, 'win' | 'isActive'>, tab: { readonly id: string }) {
  const { win } = host
  return host.isActive(tab) && !win.isDestroyed() && win.isVisible() && !win.isMinimized()
}

export interface PointerDeps {
  picker: Pick<
    Picker,
    'guiding' | 'guideCursor' | 'guideClick' | 'guideShowAt' | 'guideKey' | 'followScroll'
  >
  /** The page is laid out where the user could see it, and they aren't picking there */
  inSight: () => boolean
  /** The user can see the tab (`tabSeen`), or a recording of its page is under way */
  watched: () => boolean
  /** Starts showing the pointer; false when it can't be */
  begin: () => boolean
}

/**
 * The agent's pointer over `picker`'s page: every click, hover and keystroke the agent makes
 * shows it, so the user can follow along, walkthrough or not, at a pace they can follow. Not
 * while the page is out of sight or they're picking: then the input goes at once. Behind
 * another tab, or in a hidden window, the pointer still goes where the agent acts, so it's
 * there when the user comes back; only nobody waits for it.
 */
export function agentPointer({ picker, inSight, watched, begin }: PointerDeps): AgentPointer {
  return {
    paced: () => !prefersReducedMotion() && watched() && (picker.guiding || inSight()),
    move: async (at: Point, { click = false, ms, passing = false } = {}) => {
      if (!picker.guiding && !begin()) return
      if (watched()) {
        // With Reduce motion it's there at once, and rests as long.
        const glide = picker.guideCursor(at, prefersReducedMotion() ? 0 : ms)
        await new Promise((resolve) => setTimeout(resolve, glide + (passing ? 0 : DWELL_MS)))
      } else picker.guideCursor(at, 0)
      // Once the pointer is there, as the click it shows goes through
      if (click) picker.guideClick()
    },
    showAt: (at) => {
      if (!picker.guiding && !begin()) return
      picker.guideShowAt(at)
    },
    scroll: (ms) => picker.followScroll(ms),
    key: (label) => picker.guideKey(label),
  }
}
