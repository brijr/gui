import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from 'react'
import { filterMentions, type MentionQuery, mentionQuery } from '../../../shared/mentions'
import type { Picked } from '../../../shared/types'
import { FileText, Folder, Volume2 } from '../lib/icons'
import { motionMs, usePresence } from '../lib/motion'
import { MenuRow, POPOVER_LIST, Popover, PopoverNote } from '../lib/surface'
import type { PieceKind } from './draft'
import { type DraftImage, shortName } from './images'
import type { DraftPathAttachment } from './path-attachment'
import { pickName } from './picks'
import { PICK_NUMBER } from './prompt-editor'

export interface MentionItem {
  key: string
  kind: PieceKind
  id: string
  name: string
  detail?: string
  thumbnail?: string
  pathKind?: DraftPathAttachment['kind']
  pickIndex?: number
}

interface MentionMenu {
  /** The popover menu to draw above the message box when `@` matches current attachments */
  element: ReactNode
  /** Attributes for the message box, which keeps focus and points at the highlighted option */
  inputAttributes: Record<string, string>
  /** Handles ↑/↓, Enter, Tab and Esc while the menu is open; true when it took the key */
  onKeyDown(event: KeyboardEvent): boolean
}

/**
 * Lists the draft's current attachments (files, folders, audio, images, and Design-mode picks)
 * whenever `@` is typed at the start of the message or after whitespace, so a deleted inline
 * tag can be re-inserted cleanly without re-attaching anything. Stays silent when nothing is
 * attached or nothing matches.
 */
export function useMentionMenu({
  text,
  caret,
  attachments,
  pathAttachments,
  picks,
  onChoose,
}: {
  text: string
  caret: number
  attachments: readonly DraftImage[]
  pathAttachments: readonly DraftPathAttachment[]
  picks: readonly Picked[]
  onChoose(at: MentionQuery, kind: PieceKind, id: string): void
}): MentionMenu {
  const id = useId()
  const listId = `${id}-mentions`
  const at = caret === -1 ? null : mentionQuery(text, caret)
  const query = at?.query ?? null

  const items = useMemo<MentionItem[]>(() => {
    const list: MentionItem[] = []
    for (const item of pathAttachments) {
      list.push({
        key: `path:${item.id}`,
        kind: 'path',
        id: item.id,
        name: item.name,
        detail: item.path,
        pathKind: item.kind,
      })
    }
    for (const image of attachments) {
      list.push({
        key: `image:${image.id}`,
        kind: 'image',
        id: image.id,
        name: image.name,
        thumbnail: image.thumbnail,
      })
    }
    picks.forEach((pick, index) => {
      list.push({
        key: `pick:${pick.id}`,
        kind: 'pick',
        id: pick.id,
        name: pickName(pick),
        pickIndex: index + 1,
      })
    })
    return list
  }, [attachments, pathAttachments, picks])

  const shown = query === null ? [] : filterMentions(items, query)
  const emptyHint = query === '' && items.length === 0
  const [dismissed, setDismissed] = useState<string | null>(null)
  const [active, setActive] = useState(0)
  const open = (shown.length > 0 || emptyHint) && dismissed !== text
  const activeIndex = Math.min(active, Math.max(0, shown.length - 1))
  const optionId = (index: number) => `${id}-mention-${index}`
  const activeId = open && shown.length > 0 ? optionId(activeIndex) : undefined

  const last = useRef({ shown, activeIndex })
  if (open) last.current = { shown, activeIndex }
  const present = usePresence(open, motionMs('--motion-exit'))

  // Reset highlight whenever the filter query changes.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset on a new query only
  useEffect(() => setActive(0), [query])

  useEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView({ block: 'nearest' })
  }, [activeId])

  const choose = (item: MentionItem) => {
    if (!at) return
    onChoose(at, item.kind, item.id)
  }

  const onKeyDown = (event: KeyboardEvent) => {
    if (!open || event.isComposing) return false
    const item = shown[activeIndex]
    if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && shown.length > 0) {
      const step = event.key === 'ArrowDown' ? 1 : -1
      setActive((activeIndex + step + shown.length) % shown.length)
    } else if ((event.key === 'Tab' || event.key === 'Enter') && !event.shiftKey && item) {
      choose(item)
    } else if (event.key === 'Escape') {
      setDismissed(text)
    } else {
      return false
    }
    event.preventDefault()
    return true
  }

  const rows = open ? shown : last.current.shown
  const highlighted = open ? activeIndex : last.current.activeIndex
  const element = present ? (
    <Popover
      instant
      open={open}
      // Keep keyboard focus in the message box on click.
      onMouseDown={(event) => event.preventDefault()}
      style={{ transformOrigin: '0 100%' }}
      className="max-h-56 shrink-0"
    >
      {rows.length > 0 ? (
        <div id={listId} role="listbox" aria-label="Attached items" className={POPOVER_LIST}>
          {rows.map((item, index) => (
            <MenuRow
              key={item.key}
              id={optionId(index)}
              role="option"
              aria-selected={index === highlighted}
              title={item.detail ?? item.name}
              highlighted={index === highlighted}
              selected={false}
              onPointerMove={() => {
                if (index !== activeIndex) setActive(index)
              }}
              onClick={() => choose(item)}
            >
              <span className="flex items-center gap-2">
                {item.kind === 'image' && item.thumbnail ? (
                  <img
                    src={item.thumbnail}
                    alt=""
                    className="size-4 shrink-0 rounded-sm object-cover"
                  />
                ) : item.kind === 'pick' && item.pickIndex !== undefined ? (
                  <span className={PICK_NUMBER}>{item.pickIndex}</span>
                ) : item.pathKind === 'folder' ? (
                  <Folder className="size-3.5 shrink-0 text-subtle" aria-hidden="true" />
                ) : item.pathKind === 'audio' ? (
                  <Volume2 className="size-3.5 shrink-0 text-subtle" aria-hidden="true" />
                ) : (
                  <FileText className="size-3.5 shrink-0 text-subtle" aria-hidden="true" />
                )}
                <span className="min-w-0 flex-1 truncate">{shortName(item.name)}</span>
                {item.kind === 'path' && (
                  <span className="shrink-0 text-caption text-subtle">
                    {item.pathKind === 'folder'
                      ? 'Folder'
                      : item.pathKind === 'audio'
                        ? 'Audio'
                        : 'File'}
                  </span>
                )}
                {item.kind === 'image' && (
                  <span className="shrink-0 text-caption text-subtle">Image</span>
                )}
              </span>
            </MenuRow>
          ))}
        </div>
      ) : (
        <PopoverNote>Attach files or images to mention them</PopoverNote>
      )}
    </Popover>
  ) : null

  return {
    element,
    inputAttributes: activeId
      ? {
          role: 'combobox',
          'aria-expanded': 'true',
          'aria-autocomplete': 'list',
          'aria-controls': listId,
          'aria-activedescendant': activeId,
        }
      : {},
    onKeyDown,
  }
}
