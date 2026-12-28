import { app, BrowserWindow, screen, type WebContents } from 'electron'
import { IS_LINUX } from '../shared/platform'
import type { Point } from '../shared/types'

/**
 * On Wayland a program can't ask where the pointer is, and Electron answers {0, 0}. Each mouse
 * event does say where it was, measured from where its window's bounds are too. So on Linux the
 * last one is kept, whichever of Gui's pages (or frame in one) it went to.
 */
let heard: { contents: WebContents; at: Point } | null = null

/** Follows the pointer on Linux. `byAgent`: the mouse event reaching the page is the agent's. */
export function followPointer(byAgent: (contents: WebContents) => boolean, linux = IS_LINUX) {
  if (!linux) return
  app.on('web-contents-created', (_event, contents) => {
    contents.on('before-mouse-event', (_mouseEvent, { type, globalX, globalY }) => {
      if (byAgent(contents)) return
      if (type === 'mouseLeave') {
        // Another page may have it already.
        if (heard?.contents === contents) heard = null
      } else if (globalX !== undefined && globalY !== undefined)
        heard = { contents, at: { x: globalX, y: globalY } }
    })
  })
}

/** Where the pointer is, measured as `win`'s bounds are; null when nobody can say. */
export function pointerOnScreen(win: BrowserWindow, linux = IS_LINUX): Point | null {
  const at = screen.getCursorScreenPoint()
  if (!linux || at.x !== 0 || at.y !== 0) return at
  // Each window counts from its own corner there, so only what this one heard is about it.
  if (!heard || heard.contents.isDestroyed()) return null
  return BrowserWindow.fromWebContents(heard.contents) === win ? heard.at : null
}
