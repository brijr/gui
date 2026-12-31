import type { WindowState } from '../../../shared/types'
import { displayPath } from '../lib/path-text'
import { timeAgo } from '../lib/time'

/** A project or a canvas on the start screen, as one kind of thing to go back to. */
export interface Recent {
  /** A project's folder, or a canvas's id */
  id: string
  canvas: boolean
  name: string
  /** When it was last in use, in words */
  when: string
  /** What was last said in a project's chat */
  said: string | null
  /** The folder it's in; none for a canvas Gui keeps */
  folder: string | null
  /** The app as it was left, or a canvas's first frames */
  pictures: string[]
  /** Its folder isn't there any more, which Gui knows of a canvas only */
  missing: boolean
}

type Listed = Pick<WindowState, 'recent' | 'recentBoards' | 'home'>

/**
 * Every project and canvas in one list, the last one used first: when it was left, not when it was
 * opened, so what's open now comes before everything else.
 */
export function recents({ recent, recentBoards, home }: Listed): Recent[] {
  const projects = (recent ?? []).map((project) => {
    const { root, name, open = false, usedAt = project.openedAt, chat, picture } = project
    const item: Recent = {
      id: root,
      canvas: false,
      name,
      when: open ? 'Open now' : timeAgo(usedAt),
      said: chat?.prompt.trim() || null,
      folder: displayPath(root, home),
      pictures: picture ? [picture] : [],
      missing: false,
    }
    return { item, open, usedAt }
  })
  const canvases = (recentBoards ?? []).map((board) => {
    const { id, name, open, usedAt, folder, missing, pictures } = board
    const item: Recent = {
      id,
      canvas: true,
      name: name.trim() || 'Untitled canvas',
      when: missing ? 'Moved or deleted' : open ? 'Open now' : timeAgo(usedAt),
      said: null,
      folder: folder && displayPath(folder, home),
      pictures,
      missing,
    }
    return { item, open, usedAt }
  })
  return [...projects, ...canvases]
    .sort((a, b) => Number(b.open) - Number(a.open) || b.usedAt - a.usedAt)
    .map(({ item }) => item)
}
