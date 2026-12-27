/** Events that count as somebody using a page: a click, a key, a scroll; never a mere move. */
const USED: ReadonlySet<string> = new Set([
  'mouseDown',
  'rawKeyDown',
  'keyDown',
  'mouseWheel',
  'gestureScrollBegin',
  'touchStart',
])

export const isUse = (type: string) => USED.has(type)
export const isKey = (type: string) => type === 'rawKeyDown' || type === 'keyDown'

/**
 * Whether an answer shows that the address has no page of its own: JSON or text (an API's), or an
 * HTML 404 (Vite's own, behind Rails). Not an app that asks for a password, one that's broken, or
 * one that doesn't say what it sends, which Chromium may well show as a page.
 */
export function isNoPage(status: number, type: string) {
  if (!type) return false
  if (/text\/html|application\/xhtml/i.test(type)) return status === 404
  return status < 500 && status !== 401 && status !== 403
}

/**
 * What Gui opened when none of the app's addresses had a page: an API's answer, shown while the
 * front end may still be starting. The preview goes on to the app's page once that's up
 * (`DevServer.leave`), but only from something that is no page, and never once anyone, an agent
 * included, has done something with it.
 */
export class StandInPage {
  private url: string | null = null
  private answer: { url: string; status: number; type: string } | null = null

  /** Gui opened `url` by itself, not knowing of a page there. */
  opened(url: string) {
    this.url = url
  }

  /** The preview's request for the page at `url` was answered. */
  answered(url: string, status: number, type: string) {
    this.answer = { url, status, type }
  }

  /** Somebody uses the preview, or is writing: it stays where it is, for this start. */
  used() {
    this.url = null
  }

  /** Whether the app's page may take its place; `shown` is the page on screen, if one is. */
  mayGo(shown: string | null) {
    if (this.url === null) return false
    // Still on its way, or its address showed nothing at all.
    if (shown === null) return true
    const { answer } = this
    return shown === this.url && answer?.url === shown && isNoPage(answer.status, answer.type)
  }
}
