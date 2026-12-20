import { useEffect, useRef, useState } from 'react'
import type { ComparisonSide, ComparisonView } from '../../../shared/types'
import { gui } from '../lib/api'
import { cn } from '../lib/cn'
import { Dialog } from '../lib/dialog'
import { motionMs, usePresence } from '../lib/motion'
import { PreviewShot } from '../lib/preview-shot'
import { GroupLabel } from '../lib/surface'
import { SegmentedControl } from '../lib/ui'

const LABELS: Record<ComparisonSide, string> = { before: 'Before', after: 'After' }

/**
 * A change's before and after, opened from its turn in the chat: over the whole window, as
 * large as it leaves room for, rather than in the chat's narrow column. Open with main's state
 * (`WindowState.comparison`), which hides the preview and the chat while it shows, as for the
 * shortcuts sheet. Esc, the close button or a click outside it closes it, through main.
 */
export function ComparisonSheet({ view }: { view: ComparisonView | null }) {
  // The last one shown, kept through the Dialog's fade out (it closes in --motion-pop).
  const last = useRef(view)
  if (view) last.current = view
  const shown = usePresence(view !== null, motionMs('--motion-pop'))
  if (!shown || !last.current) return null
  return <Sheet key={last.current.id} view={last.current} open={view !== null} />
}

/**
 * One image at a time in one frame, so flipping between them shows what moved: the arrow
 * keys, the switch under it or a click on the image flip.
 */
function Sheet({ view, open }: { view: ComparisonView; open: boolean }) {
  const sides: ComparisonSide[] = view.before ? ['before', 'after'] : ['after']
  const [side, setSide] = useState<ComparisonSide>(sides.includes(view.show) ? view.show : 'after')
  const src = side === 'before' ? view.before : view.after
  const other = sides.find((item) => item !== side) ?? null
  // Frames take the shot's shape, as in the chat.
  const shape = view.frame ?? view.size
  const ratio = shape ? shape.width / shape.height : null

  useEffect(() => {
    if (!open || sides.length < 2) return
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return
      if (event.key === 'ArrowLeft') setSide('before')
      else if (event.key === 'ArrowRight') setSide('after')
      else return
      event.preventDefault()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, sides.length])

  if (!src) return null
  return (
    <Dialog
      open={open}
      onClose={() => gui.closeComparison()}
      size="xl"
      heading="Before and after"
      // Only looked at: the sheet has the keyboard, for the arrow keys, rather than its close
      // button showing a focus ring from the start.
      focusSelf
      className="flex flex-col items-center gap-3 px-3 py-3"
    >
      <button
        type="button"
        disabled={!other}
        aria-label={other ? `Show ${LABELS[other]}` : LABELS[side]}
        title={other ? `Show ${LABELS[other]} (${other === 'before' ? '←' : '→'})` : undefined}
        onClick={() => other && setSide(other)}
        // The page's own color around the element, so the frame reads as a window onto it.
        style={{ backgroundColor: view.fill ?? undefined, aspectRatio: ratio ?? undefined }}
        // As tall as the window leaves under the header and the switch; a frame taller than
        // that keeps its width and the image fits inside it, centered, the same for both.
        className={cn(
          'flex max-h-[calc(100dvh-11rem)] min-h-12 w-full items-center justify-center overflow-hidden rounded-md border border-line bg-canvas',
          other && 'cursor-pointer',
          !ratio && 'h-[60dvh]',
        )}
      >
        {/* Keyed by side, so the other image replaces it at once rather than over it. */}
        <PreviewShot
          key={side}
          src={src}
          label={LABELS[side]}
          frame={view.frame}
          before={side === 'before'}
          strip={null}
        />
      </button>
      {other ? (
        <SegmentedControl
          label="Show"
          segments={sides.map((item) => ({ value: item, label: LABELS[item] }))}
          value={side}
          onChange={setSide}
        />
      ) : (
        <GroupLabel>{LABELS[side]}</GroupLabel>
      )}
    </Dialog>
  )
}
