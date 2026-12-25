import type { VariationAction } from '../../../shared/types'

/** The parts of a key press the versions row reads. */
interface KeyPress {
  key: string
  metaKey: boolean
  ctrlKey: boolean
  altKey: boolean
  shiftKey: boolean
  isComposing?: boolean
}

/**
 * What a key does while the chat's versions row has the keyboard (docs/variations.md): ← and →
 * flip, Esc closes the row. With a modifier, or mid-composition, it's left to whoever else
 * wants it.
 */
export function variationsKey(press: KeyPress): VariationAction | null {
  if (press.metaKey || press.ctrlKey || press.altKey || press.shiftKey || press.isComposing)
    return null
  if (press.key === 'ArrowLeft') return 'previous'
  if (press.key === 'ArrowRight') return 'next'
  if (press.key === 'Escape') return 'close'
  return null
}
