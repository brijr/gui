/** Between a control and the native menu under it, in px */
const MENU_GAP = 4

/**
 * Where `control`'s native menu opens: under it, from its left edge. Just clicked, the control
 * is still easing back from its press (CONTROL in ui.tsx), shrunk about its middle; the menu
 * lines up with it as it will be at rest.
 */
export function menuPoint(control: Element) {
  const { left, bottom, width, height } = control.getBoundingClientRect()
  const pressed = Number.parseFloat(getComputedStyle(control).scale) || 1
  const hidden = (1 / pressed - 1) / 2
  return {
    x: Math.round(left - width * hidden),
    y: Math.round(bottom + height * hidden + MENU_GAP),
  }
}
