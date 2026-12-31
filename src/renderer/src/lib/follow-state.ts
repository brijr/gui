import { boardAfter, standsAlone } from '../../../shared/board-feed'
import type { GuiApi } from '../../../shared/ipc'
import type { WindowNews, WindowState } from '../../../shared/types'

/**
 * Follows the window's state for the page that draws it: whole at first, then each change put
 * into what the page has. What a message leaves out is the same object as before. After one it
 * missed, or hasn't enough to place, the page asks for the whole state again.
 */
export function followState(
  from: Pick<GuiApi, 'getState' | 'onState'>,
  show: (state: WindowState) => void,
) {
  let held: WindowState | null = null
  /** The last message that couldn't be placed, until the whole state it needs is here */
  let waiting: WindowNews | null = null
  let asking = false
  let over = false

  const take = (state: WindowState) => {
    held = state
    show(state)
  }
  const hear = (news: WindowNews) => {
    if (held && news.seq <= held.seq) return
    if (standsAlone(news.board) || held?.seq === news.seq - 1)
      take({ ...news, board: boardAfter(held?.board ?? null, news.board) })
    else {
      waiting = news
      void ask()
    }
  }
  const ask = async () => {
    if (asking) return
    asking = true
    const whole = await from.getState().finally(() => {
      asking = false
    })
    if (over) return
    if (!held || whole.seq > held.seq) take(whole)
    const news = waiting
    waiting = null
    if (news) hear(news)
  }

  const off = from.onState(hear)
  void ask()
  return () => {
    over = true
    off()
  }
}
