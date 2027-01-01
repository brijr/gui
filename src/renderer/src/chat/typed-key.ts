import { IS_MAC } from '../../../shared/platform'

/**
 * The character a key press writes, as a text field would take it; null for one that writes
 * none (Return, an arrow) and for a shortcut. A dead key or an input method's writes none yet.
 */
export function typedCharacter(
  event: Pick<
    KeyboardEvent,
    'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'isComposing' | 'getModifierState'
  >,
): string | null {
  if (event.isComposing || event.metaKey || [...event.key].length !== 1) return null
  // AltGr writes characters (€, ł), as Option does on a Mac; Ctrl and Alt otherwise don't.
  const writes = event.getModifierState('AltGraph') || (IS_MAC && event.altKey && !event.ctrlKey)
  return (event.ctrlKey || event.altKey) && !writes ? null : event.key
}
