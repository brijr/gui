import { inGuiWorld } from './page-script'

/** How a page that scrolls inside a panel, not as a whole, is in sight: CSS pixels. */
export interface InnerScroll {
  /** Of what the panel holds, how much is in view */
  shown: number
  /** All it holds */
  height: number
}

/**
 * The panel an app scrolls in while the page itself stays put (a sidebar and a bar around it):
 * a full-page picture then has only what's in view, and there's no more page to picture. It
 * covers at least half the view, so it's under the view's center, and holds at least a tenth of
 * the view more than it shows; smaller lists beside the page's own content don't count, nor a
 * panel in a page that is itself longer than the view.
 */
const FIND = `(() => {
  const page = document.scrollingElement ?? document.documentElement
  if (page.scrollHeight > innerHeight * 1.1) return null
  const seen = new Set()
  const under = (root) => {
    for (const element of root.elementsFromPoint(innerWidth / 2, innerHeight / 2)) {
      if (seen.has(element)) continue
      seen.add(element)
      if (element.shadowRoot) under(element.shadowRoot)
    }
  }
  under(document)
  let found = null
  for (const element of seen) {
    const { clientHeight: shown, scrollHeight: height } = element
    if (element === page || height - shown < innerHeight / 10) continue
    if (!/auto|scroll/.test(getComputedStyle(element).overflowY)) continue
    const box = element.getBoundingClientRect()
    const width = Math.min(box.right, innerWidth) - Math.max(box.left, 0)
    const tall = Math.min(box.bottom, innerHeight) - Math.max(box.top, 0)
    if (width * tall < (innerWidth * innerHeight) / 2) continue
    if (!found || height > found.height) found = { shown, height }
  }
  return found
})()`

/** Null when the page scrolls as a whole, or not at all; and when it can't be told. */
export async function innerScroll(
  inspector: Parameters<typeof inGuiWorld>[0],
): Promise<InnerScroll | null> {
  try {
    return (await inGuiWorld(inspector, FIND)) as InnerScroll | null
  } catch {
    return null
  }
}
