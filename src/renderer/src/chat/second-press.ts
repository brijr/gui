import type { MouseEvent } from 'react'

/*
 * A double-click on Send: the first press sends, Stop comes to stand there, and the second would
 * stop the reply they just asked for. On a waiting message's Remove, the next message comes to
 * stand there and would go too. So on those buttons the second press of a double-click does
 * nothing, if its first was on another button. The system says which press is the second: the
 * same place, within its double-click time (500 ms as a rule).
 */

/** The button of the last press, and of the one before: null where there was none. */
export class Presses<Control> {
  private last: Control | null = null
  private before: Control | null = null

  press(control: Control | null) {
    this.before = this.last
    this.last = control
  }

  /**
   * Whether a click on `control` belongs to a double-click on another. `count` is the click's
   * `detail`: 0 from the keyboard, 1 for a single click, 3 for one they go on making.
   */
  isSecondOfAnother(control: Control, count: number) {
    return count === 2 && this.before !== null && this.before !== control
  }
}

const presses = new Presses<Element>()

/** Keeps which buttons were pressed; for the page's whole life. */
export function watchPresses() {
  window.addEventListener(
    'pointerdown',
    ({ target }) => presses.press(target instanceof Element ? target.closest('button') : null),
    true,
  )
}

/** Handlers for a button that comes to stand where another was: `onClick`, for clicks meant for it. */
export function onceDoubleClicked(onClick: (event: MouseEvent<HTMLButtonElement>) => void) {
  const another = ({ currentTarget, detail }: MouseEvent<HTMLButtonElement>) =>
    presses.isSecondOfAnother(currentTarget, detail)
  return {
    // Or it would take the keyboard, and the next Space would press it.
    onMouseDown: (event: MouseEvent<HTMLButtonElement>) => {
      if (another(event)) event.preventDefault()
    },
    onClick: (event: MouseEvent<HTMLButtonElement>) => {
      if (!another(event)) onClick(event)
    },
  }
}
