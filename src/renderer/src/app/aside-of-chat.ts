import type { ChatCover } from '../../../shared/types'

interface Size {
  width: number
  height: number
}

/**
 * How much of the canvas's side the floating chat is on (`ChatCover`) a card in the middle of
 * the canvas has to leave, in px, for the chat not to cover any of it: 0 where it doesn't, and
 * where there's no room for the card beside the chat. `column` is the width the card can have.
 */
export function asideOfChat(
  canvas: Size,
  column: number,
  card: Size,
  chat: ChatCover | null,
): number {
  if (!chat) return 0
  const beside = (canvas.width - card.width) / 2
  // Below it or above it, whichever side the chat is on. Less than none: it scrolls.
  const past = (canvas.height - card.height) / 2
  if (beside >= chat.width || past >= chat.height) return 0
  return column - chat.width >= card.width ? chat.width : 0
}
