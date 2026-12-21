import { useRef } from 'react'
import { gui } from './api'
import { cn } from './cn'
import { Menu, Settings } from './icons'
import { HIT_AREA, IconButton, PRESS } from './ui'

export type WindowControlSize = 'xs' | 'sm' | 'md'

const BUTTON_SIZE: Record<WindowControlSize, string> = {
  xs: 'size-5 rounded-sm',
  sm: 'size-6 rounded-md',
  md: 'size-7 rounded-md',
}

const MENU_GAP = 4

/**
 * Application menu and Settings buttons for Linux frameless windows, where the native menu bar
 * is hidden. Menu pops up Electron's application menu below the button; Settings opens Preferences.
 */
export function AppMenuButton({
  size = 'md',
  className,
}: {
  size?: WindowControlSize
  className?: string
}) {
  const button = useRef<HTMLButtonElement>(null)
  const hit = size !== 'xs' && HIT_AREA
  return (
    <div className={cn('no-drag flex shrink-0 items-center gap-0.5', className)}>
      <IconButton
        ref={button}
        size={size}
        label="Menu"
        aria-haspopup="menu"
        icon={Menu}
        className={cn('no-drag', hit)}
        onClick={() => {
          const box = button.current?.getBoundingClientRect()
          gui.showAppMenu(box ? { x: box.left, y: box.bottom + MENU_GAP } : undefined)
        }}
      />
      <IconButton
        size={size}
        label="Settings"
        shortcut="settings"
        icon={Settings}
        className={cn('no-drag', hit)}
        onClick={() => gui.openSettings()}
      />
    </div>
  )
}

/**
 * Minimize, Maximize / Restore, and Close controls for Linux frameless title bars.
 * Styled with Gui's own surface tokens and crisp 1px glyphs so they align cleanly across the
 * toolbar (44px), tab strip (36px), focus bar (28px), chat sidebar/popout, and Settings.
 */
export function WindowControls({
  maximized,
  size = 'md',
  divider = false,
  className,
}: {
  maximized: boolean
  size?: WindowControlSize
  /** Subtle hairline before the group when sitting beside toolbar or panel actions */
  divider?: boolean
  className?: string
}) {
  const base = cn(
    'no-drag inline-flex shrink-0 cursor-pointer items-center justify-center text-muted transition-[color,background-color,opacity,transform]',
    PRESS,
    BUTTON_SIZE[size],
  )
  const glyph = size === 'xs' ? 'size-2.5' : 'size-3'

  return (
    <div
      data-window-controls=""
      className={cn('no-drag flex shrink-0 items-center gap-0.5', className)}
    >
      {divider && (
        <span aria-hidden="true" className="mx-1 h-3.5 w-(--hairline) shrink-0 bg-line" />
      )}
      <button
        type="button"
        aria-label="Minimize"
        title="Minimize"
        onClick={() => gui.windowMinimize()}
        className={cn(base, 'hover:bg-hover hover:text-fg')}
      >
        <svg viewBox="0 0 12 12" fill="none" className={glyph} aria-hidden="true">
          <path d="M2.5 6.5H9.5" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
        </svg>
      </button>
      <button
        type="button"
        aria-label={maximized ? 'Restore' : 'Maximize'}
        title={maximized ? 'Restore' : 'Maximize'}
        onClick={() => gui.windowToggleMaximize()}
        className={cn(base, 'hover:bg-hover hover:text-fg')}
      >
        {maximized ? (
          <svg viewBox="0 0 12 12" fill="none" className={glyph} aria-hidden="true">
            <rect
              x="2.25"
              y="3.75"
              width="6"
              height="6"
              rx="1"
              stroke="currentColor"
              strokeWidth="1.2"
            />
            <path
              d="M4.25 3.75V2.75C4.25 2.47386 4.47386 2.25 4.75 2.25H9.25C9.52614 2.25 9.75 2.47386 9.75 2.75V7.25C9.75 7.52614 9.52614 7.75 9.25 7.75H8.25"
              stroke="currentColor"
              strokeWidth="1.2"
              strokeLinecap="round"
            />
          </svg>
        ) : (
          <svg viewBox="0 0 12 12" fill="none" className={glyph} aria-hidden="true">
            <rect
              x="2.25"
              y="2.25"
              width="7.5"
              height="7.5"
              rx="1.25"
              stroke="currentColor"
              strokeWidth="1.25"
            />
          </svg>
        )}
      </button>
      <button
        type="button"
        aria-label="Close"
        title="Close"
        onClick={() => gui.windowClose()}
        className={cn(base, 'hover:bg-danger-soft hover:text-danger')}
      >
        <svg viewBox="0 0 12 12" fill="none" className={glyph} aria-hidden="true">
          <path
            d="M3 3L9 9M9 3L3 9"
            stroke="currentColor"
            strokeWidth="1.25"
            strokeLinecap="round"
          />
        </svg>
      </button>
    </div>
  )
}
