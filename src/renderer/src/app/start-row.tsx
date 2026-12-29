import type { ComponentProps, ReactNode, Ref } from 'react'
import { cn } from '../lib/cn'
import { PRESS, Spinner } from '../lib/ui'

/**
 * A list of StartRows, pulled out by the rows' inset: their text starts and ends on the column's
 * edges, and only the pointer's fill reaches past them.
 */
export function StartRows({ className, ...props }: ComponentProps<'ul'>) {
  return <ul className={cn('-mx-2 flex flex-col', className)} {...props} />
}

/**
 * A detail in two parts, "shapefile · 18 minutes ago": short of room, the first is cut off and
 * the second stays whole.
 */
export function DetailPair({ first, second }: { first: string; second: string }) {
  if (!second) return first
  return (
    <span className="flex min-w-0 justify-end">
      <span className="min-w-0 truncate">{first}</span>
      <span className="shrink-0 whitespace-pre"> · {second}</span>
    </span>
  )
}

interface StartRowProps {
  /** What it is, at the start: a string is cut off with "…" */
  name: ReactNode
  /** What tells it apart (when, where, Private), at the end: small, quiet, tabular */
  detail?: ReactNode
  /**
   * What gives way first in a narrow column. name (default): the name is cut off, and a short
   * detail stays whole. detail: a path (PathText, given `justify-end`), which shortens in the
   * middle before the name is cut.
   */
  yields?: 'name' | 'detail'
  /** Quieter at rest: something that's gone (Moved or deleted) */
  quiet?: boolean
  /** The full name and path, which the row may cut */
  title?: string
  onClick: () => void
  disabled?: boolean
  /** Working on it (cloning): a spinner in the detail's place, and it takes no presses */
  busy?: boolean
  /**
   * The row's own button (archive, remove, more), an sm IconButton: it takes the detail's place
   * under the pointer or the keyboard.
   */
  action?: ReactNode
  /** What pressing the row does ("Clone…"), in the detail's place under the pointer or keyboard */
  pointed?: ReactNode
  /** Under the row: what went wrong with it */
  children?: ReactNode
  ref?: Ref<HTMLLIElement>
}

/**
 * Under the pointer the end swaps with the short fade, and swaps back at once; the keyboard's
 * place swaps it at once both ways (LANGUAGE.md: nothing animates for the keyboard).
 */
const SWAP = 'group-hover/row:transition-opacity group-hover/row:duration-(--motion-pop)'
const SHOWN = 'group-hover/row:opacity-100 group-has-[:focus-visible]/row:opacity-100'
const HIDDEN = 'group-hover/row:opacity-0 group-has-[:focus-visible]/row:opacity-0'

/**
 * A recent chat, canvas or project on the start screen, or a repository to clone: one line,
 * 32px, with no box, icon or chevron. The name in `fg` at the start and, at the end in `subtle`,
 * what tells it apart. Under the pointer the row fills, 8px past the column's edges (StartRows),
 * and under the pointer or the keyboard the end gives its place to the row's own button
 * (`action`) or to what pressing the row does (`pointed`). With no pointer that hovers, the
 * button stays.
 */
export function StartRow({
  name,
  detail,
  yields = 'name',
  quiet = false,
  title,
  onClick,
  disabled = false,
  busy = false,
  action,
  pointed,
  children,
  ref,
}: StartRowProps) {
  const live = !disabled && !busy
  const swapped = !!action || (!!pointed && live)
  return (
    <li ref={ref} className="group/row relative">
      <button
        type="button"
        title={title}
        disabled={disabled}
        aria-disabled={busy || undefined}
        aria-busy={busy || undefined}
        onClick={() => {
          if (live) onClick()
        }}
        className={cn(
          'flex h-8 w-full min-w-0 items-center gap-4 rounded-md px-2 text-left transition-opacity focus-visible:-outline-offset-2 disabled:opacity-50',
          live && cn('group-hover/row:bg-hover', PRESS),
          !!action && '[@media(hover:none)]:pr-8',
        )}
      >
        <span
          className={cn(
            'own-direction truncate',
            quiet ? 'text-muted' : 'text-fg',
            live && 'group-hover/row:text-fg',
            yields === 'name' ? 'min-w-0 flex-1' : 'max-w-2/3 shrink-0',
          )}
        >
          {name}
        </span>
        {/* The detail and what stands in for it share one cell, at the end. */}
        <span
          className={cn(
            'grid min-w-0 justify-items-end text-caption tabular-nums',
            yields === 'name' ? 'max-w-1/2 shrink-0' : 'flex-1',
          )}
        >
          {busy ? (
            <Spinner className="col-start-1 row-start-1 text-muted" />
          ) : (
            <>
              <span
                className={cn(
                  'col-start-1 row-start-1 block min-w-0 max-w-full truncate text-right text-subtle',
                  // A step up on the fill while it fades: subtle falls under 4.5:1 there.
                  swapped && cn(HIDDEN, SWAP, 'group-hover/row:text-muted'),
                )}
              >
                {detail}
              </span>
              {pointed && live && (
                <span
                  className={cn(
                    'col-start-1 row-start-1 text-small font-medium text-fg opacity-0',
                    SHOWN,
                    SWAP,
                  )}
                >
                  {pointed}
                </span>
              )}
            </>
          )}
        </span>
      </button>
      {action && (
        <div
          className={cn(
            'absolute top-1 right-1 flex opacity-0 [@media(hover:none)]:opacity-100',
            SHOWN,
            SWAP,
          )}
        >
          {action}
        </div>
      )}
      {children}
    </li>
  )
}
