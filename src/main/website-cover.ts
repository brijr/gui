import { drawnAgain } from './page-capture'
import type { Website } from './website'

/** What can show something typed or picked, on any page */
export const FIELDS = `textarea, select, :read-write, ${['textbox', 'searchbox', 'combobox', 'spinbutton'].map((role) => `[role~="${role}" i]`).join(', ')}`

/** Inputs you press or drag, with nothing typed in them */
const CONTROLS = ['button', 'submit', 'reset', 'image', 'checkbox', 'radio', 'range', 'color']

/**
 * Turns fields black, and leaves out pages embedded in the page: a pop-up of one can lie over
 * all of it, so what's behind stays in sight and in reach. As the browser's own style with
 * `!important` it wins over any of the site's, reaches into closed shadow roots, and is there
 * before a new field is ever drawn. The filter takes in whatever is drawn in the box, a picture
 * too; the rest is for text that isn't in a box (`display: contents`) or is drawn a second time.
 * A shadow root already on the page only takes it with a change it inherits, hence the variable.
 */
const RULE = `
input:not(${CONTROLS.map((type) => `[type="${type}" i]`).join(', ')}), ${FIELDS}, ::picker(select) {
  background: #000 !important;
  filter: brightness(0) !important;
  clip-path: inset(0) !important;
  transition: none !important;
  view-transition-name: none !important;
  -webkit-box-reflect: none !important;
  -webkit-text-fill-color: transparent !important;
  text-shadow: none !important;
}
iframe, frame, object, embed, fencedframe {
  opacity: 0 !important;
  pointer-events: none !important;
  transition: none !important;
  view-transition-name: none !important;
}
:root { --gui-covered: 1 !important; }`

/**
 * Covers the fields of an opened website while it's recorded, on each page it goes to. The
 * capture takes what the website draws, so they're covered for the user too.
 */
export class WebsiteCover {
  /** The page in view, or the one on its way: an object of its own, so late work is for no one */
  private page = { number: 0, ruled: false, busy: false, covered: false }
  /** Every rule put on a page: one left for another that never came has two */
  private keys: string[] = []
  private over = false
  private webContents
  private inspector

  constructor({ view, inspector }: Pick<Website, 'view' | 'inspector'>) {
    // Kept: a view whose website closed has none any more.
    const { webContents } = view
    this.webContents = webContents
    this.inspector = inspector
    webContents.on('did-start-navigation', this.starting)
    webContents.on('did-navigate', this.arrived)
    // A page can also be replaced from within (a `javascript:` address): only this says so.
    webContents.on('dom-ready', this.arrived)
    void this.cover()
  }

  /**
   * The number of the page whose fields are covered, on screen too; null from the moment
   * another page is on its way until it is. Two equal answers mean there was no other between.
   */
  now(): number | null {
    if (this.page.covered) return this.page.number
    void this.cover()
    return null
  }

  dispose() {
    this.over = true
    this.turn()
    const { webContents } = this
    if (webContents.isDestroyed()) return
    webContents.off('did-start-navigation', this.starting)
    webContents.off('did-navigate', this.arrived)
    webContents.off('dom-ready', this.arrived)
    this.uncover()
  }

  private readonly starting = (event: { isMainFrame: boolean; isSameDocument: boolean }) => {
    if (event.isMainFrame && !event.isSameDocument) this.turn()
  }

  private readonly arrived = () => {
    this.turn()
    void this.cover()
  }

  private turn() {
    this.page = { number: this.page.number + 1, ruled: false, busy: false, covered: false }
  }

  private async cover() {
    const { page, webContents, inspector } = this
    // While another page is on its way the rule would go to the one it replaces.
    if (page.busy || this.over || webContents.isDestroyed()) return
    if (webContents.isWaitingForResponse()) return
    page.busy = true
    try {
      if (!page.ruled) this.keys.push(await webContents.insertCSS(RULE, { cssOrigin: 'user' }))
      page.ruled = true
      if (this.over) return this.uncover()
      // A view transition under way as the recording begins shows a picture from before the rule.
      if (this.keys.length === 1)
        await inspector.command('Runtime.evaluate', {
          expression: 'document.activeViewTransition?.skipTransition()',
        })
      page.covered = await drawnAgain(inspector)
    } catch {
      // The page went away: the next one is covered as it arrives.
    } finally {
      page.busy = false
    }
  }

  private uncover() {
    for (const key of this.keys.splice(0))
      this.webContents.removeInsertedCSS(key).catch(() => undefined)
  }
}
