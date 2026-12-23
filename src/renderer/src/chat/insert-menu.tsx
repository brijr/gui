import { type KeyboardEvent as ReactKeyboardEvent, useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { MAX_PATH_ATTACHMENTS } from '../../../shared/bounded'
import { gui } from '../lib/api'
import { cn } from '../lib/cn'
import {
  AtSign,
  FolderOpen,
  type IconComponent,
  Paperclip,
  Plus,
  SquareTerminal,
} from '../lib/icons'
import { motionMs, usePresence } from '../lib/motion'
import { MenuRow, POPOVER_LIST, Popover, type PopoverPlacement } from '../lib/surface'
import { HIT_AREA, IconButton, Kbd, OPEN } from '../lib/ui'
import { whenPanelShown } from './store'

const MENU_WIDTH = 224
const MENU_EDGE = 8
const MENU_GAP = 6

/** Compact popover placement directly above (or below) the + icon itself, clamped inside the chat panel. */
function placeInsertMenu(button: HTMLElement): PopoverPlacement {
  const panel = (button.closest('[data-chat-panel]') ?? document.body).getBoundingClientRect()
  const box = button.getBoundingClientRect()
  const width = Math.min(MENU_WIDTH, panel.width - MENU_EDGE * 2)
  const left = Math.max(panel.left + MENU_EDGE, Math.min(box.left, panel.right - MENU_EDGE - width))
  const above = box.top - MENU_GAP - panel.top - MENU_EDGE
  const below = panel.bottom - MENU_EDGE - box.bottom - MENU_GAP
  const x = Math.round(Math.min(Math.max(box.left + box.width / 2 - left, 0), width))
  return above >= below
    ? {
        left,
        width,
        maxHeight: Math.max(120, above),
        bottom: window.innerHeight - box.top + MENU_GAP,
        top: null,
        origin: `${x}px 100%`,
      }
    : {
        left,
        width,
        maxHeight: Math.max(120, below),
        bottom: null,
        top: box.bottom + MENU_GAP,
        origin: `${x}px 0`,
      }
}

interface Action {
  id: string
  label: string
  icon: IconComponent
  shortcut?: string
  disabled?: boolean
  title?: string
  separatorBefore?: boolean
  run: () => void
}

export function InsertMenuButton({
  filesFull,
  foldersFull,
  onAttachFiles,
  onAttachFolders,
  onOpenCommands,
  onOpenMentions,
}: {
  filesFull: boolean
  foldersFull: boolean
  onAttachFiles: () => void
  onAttachFolders: () => void
  onOpenCommands: () => void
  onOpenMentions: () => void
}) {
  const id = useId()
  const button = useRef<HTMLButtonElement>(null)
  const popover = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const [placement, setPlacement] = useState<PopoverPlacement | null>(null)
  const [active, setActive] = useState<number | null>(null)
  const present = usePresence(open, motionMs('--motion-exit'))

  const actions: Action[] = [
    {
      id: 'files',
      label: 'Attach files…',
      icon: Paperclip,
      disabled: filesFull,
      title: filesFull ? 'Attachment limit reached for this message' : undefined,
      run: onAttachFiles,
    },
    {
      id: 'folders',
      label: 'Attach folder…',
      icon: FolderOpen,
      disabled: foldersFull,
      title: foldersFull ? `Up to ${MAX_PATH_ATTACHMENTS} files or folders per message` : undefined,
      run: onAttachFolders,
    },
    {
      id: 'commands',
      label: 'Commands',
      icon: SquareTerminal,
      shortcut: '/',
      separatorBefore: true,
      run: onOpenCommands,
    },
    {
      id: 'mention',
      label: 'Mention attachment',
      icon: AtSign,
      shortcut: '@',
      run: onOpenMentions,
    },
  ]

  const firstEnabled = () => {
    const index = actions.findIndex((action) => !action.disabled)
    return index === -1 ? null : index
  }

  const lastEnabled = () => {
    for (let i = actions.length - 1; i >= 0; i--) {
      if (!actions[i]?.disabled) return i
    }
    return null
  }

  const close = (refocusButton = false) => {
    setOpen(false)
    if (refocusButton) button.current?.focus({ preventScroll: true })
  }

  const toggle = () => {
    if (open) {
      close()
      return
    }
    // The message box alone has no room for the menu: the floating panel grows first.
    whenPanelShown(() => {
      if (!button.current) return
      setPlacement(placeInsertMenu(button.current))
      setActive(null)
      setOpen(true)
    })
  }

  const choose = (action: Action) => {
    if (action.disabled) return
    close()
    action.run()
  }

  // Keep the floating chat panel open while the menu is up.
  useEffect(() => {
    if (!open) return
    gui.holdChat(true)
    return () => gui.holdChat(false)
  }, [open])

  // Focus the menu when it opens so arrow keys and Escape work right away.
  useEffect(() => {
    if (!open) return
    const frame = requestAnimationFrame(() => popover.current?.focus({ preventScroll: true }))
    return () => cancelAnimationFrame(frame)
  }, [open])

  // Close on outside click or viewport resize.
  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (target && (popover.current?.contains(target) || button.current?.contains(target))) return
      setOpen(false)
    }
    const onResize = () => setOpen(false)
    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('resize', onResize)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('resize', onResize)
    }
  }, [open])

  const move = (step: 1 | -1) => {
    if (active === null) {
      setActive(step === 1 ? firstEnabled() : lastEnabled())
      return
    }
    for (let offset = 1; offset <= actions.length; offset++) {
      const next = (active + step * offset + actions.length) % actions.length
      if (!actions[next]?.disabled) {
        setActive(next)
        return
      }
    }
  }

  const onMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      close(true)
    } else if (event.key === 'ArrowDown') {
      event.preventDefault()
      move(1)
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      move(-1)
    } else if (event.key === 'Home') {
      event.preventDefault()
      setActive(firstEnabled())
    } else if (event.key === 'End') {
      event.preventDefault()
      setActive(lastEnabled())
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      const current = active !== null ? actions[active] : undefined
      if (current) choose(current)
    } else if (event.key === 'Tab') {
      close()
    }
  }

  return (
    <>
      <IconButton
        ref={button}
        className={cn(HIT_AREA, OPEN)}
        label="Add to message"
        icon={Plus}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? `${id}-menu` : undefined}
        onClick={toggle}
      />
      {present &&
        placement &&
        createPortal(
          <Popover
            ref={popover}
            id={`${id}-menu`}
            role="menu"
            aria-label="Add to message"
            tabIndex={-1}
            open={open}
            placement={placement}
            onKeyDown={onMenuKeyDown}
            className="outline-none"
          >
            <div className={POPOVER_LIST} onPointerLeave={() => setActive(null)}>
              {actions.map((action, index) => {
                const Icon = action.icon
                return (
                  <div key={action.id}>
                    {action.separatorBefore && (
                      <hr className="my-1 mr-1.5 border-0 border-t border-line" />
                    )}
                    <MenuRow
                      role="menuitem"
                      aria-disabled={action.disabled || undefined}
                      title={action.title}
                      highlighted={!action.disabled && index === active}
                      selected={false}
                      className={cn(action.disabled && 'pointer-events-none opacity-45')}
                      onPointerMove={() => {
                        if (!action.disabled && index !== active) setActive(index)
                      }}
                      onClick={() => choose(action)}
                    >
                      <span className="flex items-center gap-2">
                        <Icon className="size-3.5 shrink-0 text-subtle" aria-hidden="true" />
                        <span className="min-w-0 flex-1 truncate">{action.label}</span>
                        {action.shortcut && <Kbd className="shrink-0">{action.shortcut}</Kbd>}
                      </span>
                    </MenuRow>
                  </div>
                )
              })}
            </div>
          </Popover>,
          document.body,
        )}
    </>
  )
}
