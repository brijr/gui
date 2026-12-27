import type { WebContents } from 'electron'

/**
 * Loads `html`, a little page of Gui's own (a tooltip, a menu), in `wc`. Its process can end by
 * itself, when memory runs out say, and from then on no script in it ever answers: `gone` is told,
 * and what this returns, called before each use, loads the page again.
 */
export function smallPage(wc: WebContents, html: string, gone: () => void) {
  let there = true
  const load = () => {
    there = true
    wc.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`).catch(() => undefined)
  }
  // Not loaded again at once: one that can't start would try for ever.
  wc.on('render-process-gone', () => {
    there = false
    gone()
  })
  load()
  return () => {
    if (!there) load()
  }
}
