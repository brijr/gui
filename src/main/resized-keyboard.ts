import { type BrowserWindow, type WebContentsView, webContents } from 'electron'
import { IS_MAC } from '../shared/platform'

/** This long without a new place for the chat, and the resizes in a row (an edge dragged) are over. */
const SETTLED_MS = 100

/**
 * The chat's keyboard while the window gets smaller. Un-maximized, tiled or snapped, it can lose
 * more at once than the chat's distance from its edge. Electron says so only afterwards, and until
 * the chat has its new place it lies outside, where Windows and Linux take the keyboard from it and
 * give it to nobody: typing and shortcuts did nothing until a click. Once it's in the window again,
 * the chat gets it back, only if that is how it lost it and nobody has it by then.
 */
export class ResizedKeyboard {
  private lost = false
  private timer: NodeJS.Timeout | null = null

  /** `here`: the chat's place is in `win`, the one in front of its tabs. */
  constructor(
    private readonly view: () => WebContentsView,
    private readonly win: () => BrowserWindow,
    private readonly here: () => boolean,
  ) {}

  /** The keyboard left the chat. */
  left() {
    if (!IS_MAC && this.here() && this.win().isFocused() && this.outside()) this.lost = true
  }

  /** The chat was given its place, which a window being resized does again and again. */
  placed() {
    if (!this.lost) return
    this.stop()
    this.timer = setTimeout(() => this.giveBack(), SETTLED_MS)
  }

  stop() {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  private giveBack() {
    this.timer = null
    // Its place follows from the canvas's, which the window's page has yet to report.
    if (this.here() && this.outside()) return
    this.lost = false
    if (!this.here() || !this.view().getVisible() || !this.win().isFocused()) return
    if (!webContents.getFocusedWebContents()) this.view().webContents.focus()
  }

  private outside() {
    const { x, y, width, height } = this.view().getBounds()
    const [contentWidth, contentHeight] = this.win().getContentSize()
    return x >= contentWidth || y >= contentHeight || x + width <= 0 || y + height <= 0
  }
}
