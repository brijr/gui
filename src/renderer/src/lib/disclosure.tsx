import { type ComponentProps, useState } from 'react'
import { cn } from './cn'
import { ChevronRight } from './icons'
import { textPieces } from './long-text'
import { PRESS } from './ui'

interface DisclosureProps extends Omit<ComponentProps<'button'>, 'onToggle'> {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** label: a SectionHeader's 13px semibold heading, for a group that folds (Settings) */
  tone?: 'default' | 'label'
}

/**
 * What a Disclosure shows, coming in as its chevron turns: a 4px rise and fade (a transcript
 * row's), or the fade alone with reduced motion. Closing is instant.
 */
const REVEAL = 'motion-safe:animate-row-in motion-reduce:animate-row-fade'

/**
 * REVEAL, only once the user opens it: content that was already open when it mounted (a
 * transcript row scrolled back into view, its open state kept) shows as it was.
 */
export function useReveal(open: boolean) {
  const [openAtMount, setOpenAtMount] = useState(open)
  if (openAtMount && !open) setOpenAtMount(false)
  return open && !openAtMount ? REVEAL : undefined
}

/**
 * The one show/hide toggle: a chevron on the left that turns down when open, then the label.
 * Steps, changed files, technical details, the branch summary, collapsible groups. The
 * chevron hangs into the left margin so the label lines up with the text around it; only the
 * left, so it never widens a scrolling container. Put it in a wrapper to push it right.
 */
export function Disclosure({
  open,
  onOpenChange,
  tone = 'default',
  className,
  children,
  ...props
}: DisclosureProps) {
  return (
    <button
      type="button"
      aria-expanded={open}
      onClick={() => onOpenChange(!open)}
      className={cn(
        // As wide as the parent plus the margin it hangs into: just max-w-full would cut those
        // 4px off a parent sized to fit it (a SectionHeader's label) and wrap the label.
        '-ml-1 flex h-6 min-w-0 max-w-[calc(100%+0.25rem)] items-center gap-1 rounded-sm px-1 text-left transition-[color,background-color,opacity] hover:bg-hover hover:text-fg',
        PRESS,
        tone === 'default' ? 'text-small text-muted' : 'text-body font-semibold text-fg',
        className,
      )}
      {...props}
    >
      <ChevronRight
        className={cn(
          'size-3 shrink-0 transition-transform motion-reduce:transition-none',
          open && 'rotate-90',
        )}
        aria-hidden="true"
      />
      {children}
    </button>
  )
}

/** Technical detail (exit codes, output, commands) one click away from a plain message. */
export function TechnicalDetails({
  text,
  label = 'Details',
  className,
  open: controlledOpen,
  onOpenChange,
}: {
  text: string
  /** What the toggle says */
  label?: string
  className?: string
  /** A transcript can retain the disclosure while its virtual row is unmounted. */
  open?: boolean
  onOpenChange?: (open: boolean) => void
}) {
  const [localOpen, setLocalOpen] = useState(false)
  const open = controlledOpen ?? localOpen
  const setOpen = onOpenChange ?? setLocalOpen
  const reveal = useReveal(open)
  return (
    <div className={cn('flex flex-col items-start gap-1', className)}>
      <Disclosure open={open} onOpenChange={setOpen}>
        {label}
      </Disclosure>
      {open && (
        <pre
          className={cn(
            reveal,
            'max-h-48 w-full select-text overflow-y-auto scroll-stable whitespace-pre-wrap break-words pl-4 text-left font-mono text-caption text-muted',
          )}
        >
          {textPieces(text)}
        </pre>
      )}
    </div>
  )
}
