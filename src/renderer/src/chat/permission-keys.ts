import { IS_MAC } from '../../../shared/platform'
import { commandKeyPressed } from '../../../shared/shortcuts'

/** Fields ⌘⌫ deletes typing in. */
const TEXT_INPUT = /^(text|search|url|email|password|tel|number)$/

/** A field with text in it, which ⌘⌫ deletes back to the start of the line. */
function typing(target: EventTarget | null) {
  if (target instanceof HTMLTextAreaElement) return target.value !== ''
  if (target instanceof HTMLInputElement) return TEXT_INPUT.test(target.type) && target.value !== ''
  return target instanceof HTMLElement && target.isContentEditable && !!target.textContent
}

/**
 * ⌘↩ and ⌘⌫ answer the oldest waiting permission card from anywhere in the panel, with its
 * Allow or Don't Allow, as Agent → Allow and Don't Allow do from elsewhere; otherwise the
 * composer would send on ⌘↩ and a text field take ⌘⌫. Not ⌘⌫ in a field with text in it,
 * which it deletes. Ahead of the panel's own handlers: a key answered here goes no further, the
 * menu included. `answer` says whether a card was waiting.
 *
 * Only a press meant for the card answers it. A key held down did what it was pressed for: sent
 * a message, answered the card before, or emptied the box. And while ⌘ stays down after ⌘⌫
 * deleted text (Ctrl+Backspace on Windows, a word at a time), one press too many is still that.
 */
export function listenForAnswers(answer: (allow: boolean) => boolean) {
  let deleting = false
  const onKeyDown = (event: KeyboardEvent) => {
    const modifiers = (IS_MAC ? event.ctrlKey : event.metaKey) || event.altKey || event.shiftKey
    if (!commandKeyPressed(event) || modifiers || event.isComposing) return
    const allow = event.key === 'Enter'
    if (!allow && event.key !== 'Backspace') return
    if (!allow && typing(event.target)) {
      deleting = true
      return
    }
    // Kept from the menu too, whose Allow and Don't Allow are on the same keys.
    const leftover = event.repeat || (!allow && deleting)
    if (!leftover && !answer(allow)) return
    event.preventDefault()
    event.stopPropagation()
  }
  // Not ⌫ let go of: a Mac doesn't tell of that while ⌘ is down.
  const onKeyUp = (event: KeyboardEvent) => {
    if (!commandKeyPressed(event)) deleting = false
  }
  const onBlur = () => {
    deleting = false
  }
  window.addEventListener('keydown', onKeyDown, true)
  window.addEventListener('keyup', onKeyUp, true)
  window.addEventListener('blur', onBlur)
  return () => {
    window.removeEventListener('keydown', onKeyDown, true)
    window.removeEventListener('keyup', onKeyUp, true)
    window.removeEventListener('blur', onBlur)
  }
}
