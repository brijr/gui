import { type BrowserWindow, WebContentsView } from 'electron'
import { IS_MAC } from '../shared/platform'
import { TOOLTIP } from '../shared/theme'
import {
  MAX_TOOLTIP_WIDTH,
  placeTooltip,
  type TooltipPlacement,
  type TooltipRequest,
} from '../shared/tooltip'
import { PAGE_ANSWER_MS } from './page-script'
import { smallPage } from './small-page'
import { within } from './web-session'

/**
 * The tooltip view's own document: one small pill drawn in Gui's font and tokens, styled for
 * light and dark appearances. Content is updated exclusively via `.textContent` from main.
 */
const PAGE = `<!doctype html><meta charset="utf-8"><style>
:root {
  color-scheme: light dark;
  --bg: ${TOOLTIP.light.bg};
  --fg: ${TOOLTIP.light.fg};
  --muted: ${TOOLTIP.light.muted};
  --border: ${TOOLTIP.light.border};
  --shadow: ${TOOLTIP.light.shadow};
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: ${TOOLTIP.dark.bg};
    --fg: ${TOOLTIP.dark.fg};
    --muted: ${TOOLTIP.dark.muted};
    --border: ${TOOLTIP.dark.border};
    --shadow: ${TOOLTIP.dark.shadow};
  }
}
html, body {
  margin: 0;
  padding: 0;
  width: 100%;
  height: 100%;
  overflow: hidden;
  background: transparent;
  user-select: none;
  pointer-events: none;
}
#tip {
  position: fixed;
  box-sizing: border-box;
  width: max-content;
  max-width: ${MAX_TOOLTIP_WIDTH}px;
  padding: 4px 8px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--fg);
  box-shadow: var(--shadow);
  font: 500 12px/16px -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif;
  font-synthesis: none;
  -webkit-font-smoothing: antialiased;
  overflow-wrap: break-word;
  opacity: 0;
}
#tip.shown { opacity: 1; }
#row { display: flex; align-items: baseline; gap: 6px; }
#label { min-width: 0; }
#shortcut {
  flex-shrink: 0;
  font-size: 11px;
  line-height: 16px;
  font-weight: 500;
  color: var(--muted);
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}
#detail {
  margin-top: 1px;
  font-size: 11px;
  line-height: 15px;
  font-weight: 400;
  color: var(--muted);
  white-space: pre-line;
}
#shortcut:empty, #detail:empty { display: none; }
</style><body><div id="tip" data-gui-tooltip=""><div id="row"><span id="label"></span><span id="shortcut"></span></div><div id="detail"></div></div><script>
window.__setTooltip = (data) => {
  const tip = document.getElementById('tip');
  const label = document.getElementById('label');
  const shortcut = document.getElementById('shortcut');
  const detail = document.getElementById('detail');
  if (!tip || !label || !shortcut || !detail) return;
  label.textContent = data.label || '';
  shortcut.textContent = data.shortcut || '';
  detail.textContent = data.detail || '';
  tip.style.left = data.x + 'px';
  tip.style.top = data.y + 'px';
  tip.style.maxWidth = data.maxWidth + 'px';
  tip.classList.add('shown');
};
</script></body>`

/**
 * A window's floating tooltip view: one transparent WebContentsView placed on top of the
 * preview, picker, guides and chat views so toolbar and chrome tooltips appear promptly and
 * reliably over native child views (where HTML tooltips would be clipped, and native `title`
 * tooltips on macOS are slow or suppressed in hidden-inset title bars).
 *
 * Lazily created on first show, never mounted while hidden, and dismissed immediately on any
 * pointer/blur/resize/menu/tab event so it can never intercept input.
 */
class WindowTooltip {
  private readonly view = new WebContentsView({
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      javascript: true,
      focusOnNavigation: IS_MAC,
    },
  })
  private ready = false
  private readonly keepPage: () => void
  private seq = 0
  private pending: { seq: number; req: TooltipRequest; placement: TooltipPlacement } | null = null
  private disposed = false

  constructor(private readonly win: BrowserWindow) {
    this.view.setBackgroundColor('#00000000')
    this.view.setVisible(false)
    const wc = this.view.webContents
    wc.on('will-navigate', (event) => event.preventDefault())
    wc.setWindowOpenHandler(() => ({ action: 'deny' }))
    // Belt-and-suspenders: if the pointer ever lands on the tooltip view before the chrome's
    // leave event arrives, drop it immediately so it never swallows a click or hover.
    wc.on('input-event', (_event, input) => {
      if (
        input.type === 'mouseEnter' ||
        input.type === 'mouseMove' ||
        input.type === 'mouseDown' ||
        input.type === 'mouseWheel'
      ) {
        this.hide()
      }
    })
    wc.on('did-finish-load', () => {
      this.ready = true
      const next = this.pending
      if (next && next.seq === this.seq) {
        this.pending = null
        void this.paint(next.seq, next.req, next.placement)
      }
    })
    this.keepPage = smallPage(wc, PAGE, () => {
      this.ready = false
      this.hide()
    })
  }

  /** Shows `req` in window content coordinates, clamped inside the window and clear of its anchor. */
  show(req: TooltipRequest) {
    if (this.disposed || this.win.isDestroyed()) return
    const [width = 0, height = 0] = this.win.getContentSize()
    if (width <= 0 || height <= 0) return
    this.keepPage()
    const placement = placeTooltip(req.anchor, req.size, { width, height }, req.barBottom)
    const seq = ++this.seq
    if (!this.ready) {
      this.pending = { seq, req, placement }
      return
    }
    this.pending = null
    void this.paint(seq, req, placement)
  }

  /** Hides the tooltip synchronously and detaches it from the window's view hierarchy. */
  hide() {
    this.seq += 1
    this.pending = null
    if (this.disposed || this.win.isDestroyed()) return
    this.view.setVisible(false)
    const { contentView } = this.win
    if (contentView.children.includes(this.view)) contentView.removeChildView(this.view)
  }

  private async paint(seq: number, req: TooltipRequest, placement: TooltipPlacement) {
    const wc = this.view.webContents
    if (this.disposed || this.win.isDestroyed() || wc.isDestroyed()) return
    const payload = JSON.stringify({
      label: req.label,
      shortcut: req.shortcut ?? '',
      detail: req.detail ?? '',
      x: placement.inset.x,
      y: placement.inset.y,
      maxWidth: placement.maxWidth,
    })
    const set = wc.executeJavaScript(`window.__setTooltip(${payload})`).then(() => true)
    if (!(await within(set, PAGE_ANSWER_MS))) return
    if (this.disposed || this.win.isDestroyed() || seq !== this.seq) return
    this.view.setBounds(placement.bounds)
    const { contentView } = this.win
    const children = contentView.children
    const at = children.indexOf(this.view)
    if (at !== children.length - 1) {
      if (at !== -1) contentView.removeChildView(this.view)
      contentView.addChildView(this.view)
    }
    this.view.setVisible(true)
  }

  destroy() {
    if (this.disposed) return
    this.disposed = true
    this.seq += 1
    this.pending = null
    if (!this.view.webContents.isDestroyed()) this.view.webContents.close()
  }
}

const tooltips = new WeakMap<BrowserWindow, WindowTooltip>()

/** The window's tooltip overlay, created on first use and closed with the window. */
export function windowTooltip(win: BrowserWindow): WindowTooltip {
  let tip = tooltips.get(win)
  if (!tip) {
    const made = new WindowTooltip(win)
    tip = made
    tooltips.set(win, made)
    const hide = () => made.hide()
    win.on('blur', hide)
    win.on('hide', hide)
    win.on('minimize', hide)
    win.on('resize', hide)
    win.on('move', hide)
    win.on('enter-full-screen', hide)
    win.on('leave-full-screen', hide)
    win.once('closed', () => {
      tooltips.delete(win)
      made.destroy()
    })
  }
  return tip
}

/** Hides the window's tooltip if one was created, without creating one. */
export function hideWindowTooltip(win: BrowserWindow) {
  tooltips.get(win)?.hide()
}
