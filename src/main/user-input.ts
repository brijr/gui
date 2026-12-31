/** When the user last pressed, typed, scrolled or moved the pointer in Gui's own pages. */
let last = Number.NEGATIVE_INFINITY

export function userActed() {
  last = performance.now()
}

/** How long until the user has done nothing for `ms`: 0 when they already have. */
export const untilQuiet = (ms: number) => Math.max(0, last + ms - performance.now())
