import { useEffect, useState } from 'react'

/** Stacks idle and active button labels in one grid cell so toggling Copy → Copied never shifts layout. */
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
    <span className="inline-grid place-items-center">
      <span
        aria-hidden={active || undefined}
        className={active ? 'invisible col-start-1 row-start-1' : 'col-start-1 row-start-1'}
      >
        {idle}
      </span>
      <span
        aria-hidden={!active || undefined}
        className={active ? 'col-start-1 row-start-1' : 'invisible col-start-1 row-start-1'}
      >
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
