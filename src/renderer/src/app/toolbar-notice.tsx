import { type ReactNode, type RefObject, useEffect, useRef } from 'react'
import { X } from '../lib/icons'
import { IconButton, TIGHT_HIT_AREA } from '../lib/ui'

/** How long a notice stays by itself. */
const NOTICE_MS = 8000

/**
 * What came of a tool, in words beside it, until dismissed: for a while, or with Esc or a click
 * anywhere outside `tool`. `text` is what it says; another text stays as long again.
 *
 * In the toolbar itself: anything hanging below it would sit under the preview, a native view
 * drawn over this page. A long text is cut short; its tooltip should have it all.
 */
export function ToolbarNotice({
  text,
  tool,
  onDismiss,
  children,
}: {
  text: string
  tool: RefObject<HTMLElement | null>
  onDismiss: () => void
  children: ReactNode
}) {
  const dismiss = useRef(onDismiss)
  dismiss.current = onDismiss
  // biome-ignore lint/correctness/useExhaustiveDependencies: another `text` starts over.
  useEffect(() => {
    const timer = setTimeout(() => dismiss.current(), NOTICE_MS)
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.isComposing) dismiss.current()
    }
    const onPointerDown = (event: PointerEvent) => {
      if (!tool.current?.contains(event.target as Node)) dismiss.current()
    }
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('pointerdown', onPointerDown)
    return () => {
      clearTimeout(timer)
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('pointerdown', onPointerDown)
    }
  }, [text, tool])

  return (
    <div className="ml-1.5 flex min-w-0 max-w-80 items-center gap-0.5 transition-opacity duration-(--motion-fade) starting:opacity-0">
      {children}
      <IconButton
        className={TIGHT_HIT_AREA}
        size="sm"
        icon={X}
        label="Dismiss"
        onClick={onDismiss}
      />
    </div>
  )
}

/** What a notice says when nothing failed; an error is an InlineError. */
export function NoticeText({ title, children }: { title: string; children: ReactNode }) {
  return (
    <p role="status" title={title} className="select-text truncate text-small text-warning">
      {children}
    </p>
  )
}
