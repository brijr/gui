import { useEffect, useState } from 'react'
import { cn } from './cn'

/** Stacks idle and active button labels in one grid cell, so Copy fades into Copied without shifting layout. */
export function SwapLabel({
  active,
  idle,
  activeText,
}: {
  active: boolean
  idle: string
  activeText: string
}) {
  return (
    <span className="inline-grid place-items-center *:col-start-1 *:row-start-1 *:transition-opacity *:duration-(--motion-pop)">
      <span aria-hidden={active || undefined} className={cn(active && 'opacity-0')}>
        {idle}
      </span>
      <span aria-hidden={!active || undefined} className={cn(!active && 'opacity-0')}>
        {activeText}
      </span>
    </span>
  )
}

/** True for a moment after `copied` is set, for a Copy button's "Copied". */
export function useCopied() {
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 1500)
    return () => clearTimeout(timer)
  }, [copied])
  return [copied, setCopied] as const
}
