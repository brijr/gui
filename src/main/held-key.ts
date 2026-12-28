import type { WebContents } from 'electron'

/**
 * Whether the last key pressed in any of Gui's pages came from holding it down. Letting go of it
 * changes nothing: its last repeats can still be on their way through the page to the menu.
 */
let held = false

/** Hears `wc`'s keys, each before the page and the menu do. */
export function hearKeys(wc: WebContents) {
  wc.on('before-input-event', (_event, input) => {
    if (input.type === 'keyDown') held = input.isAutoRepeat
  })
}

/**
 * Whether a menu item's click is its keys still held down. A menu item runs again for each
 * repeat, and what it did once may be about something else the next time: the next permission
 * card, or the change before the one undone.
 */
export function fromHeldKey(event: { triggeredByAccelerator?: boolean } | undefined) {
  return held && event?.triggeredByAccelerator === true
}
