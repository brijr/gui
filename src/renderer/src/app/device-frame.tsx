import type { ReactNode } from 'react'
import { FRAME_LABEL_HEIGHT } from '../../../shared/layout'
import type { Rect } from '../../../shared/types'
import { cn } from '../lib/cn'

/**
 * The edge and shadow around a device's screen on the canvas, at `rect`, and its name above,
 * with a control at the name's end when it has one. `label`: where the name goes, when the
 * frame is zoomed in past the canvas and the label stays in sight.
 */
export function DeviceFrame({
  rect,
  label,
  name,
  detail,
  trailing,
  radius,
  agentActive = false,
  agentViewport = false,
}: {
  rect: Rect
  /** The label's place, in the same coordinates as `rect`; above the frame when absent */
  label?: Rect
  name: string
  detail?: string
  trailing?: ReactNode
  /** Corner radius of the screen inside this frame, in view pixels. */
  radius?: number
  agentActive?: boolean
  agentViewport?: boolean
}) {
  const box = {
    left: rect.x - 1,
    top: rect.y - 1,
    width: rect.width + 2,
    height: rect.height + 2,
    borderRadius: radius ? radius + 1 : undefined,
  }
  const caption = label ?? {
    x: rect.x,
    y: rect.y - FRAME_LABEL_HEIGHT,
    width: rect.width,
    height: FRAME_LABEL_HEIGHT,
  }
  return (
    <>
      {/* The device sits on the canvas like a card rather than floating over it, so it takes
          the raised shadow; its strong edge is what sets the screen apart. */}
      <div
        aria-hidden="true"
        data-device-frame=""
        className="pointer-events-none absolute border border-line-strong shadow-raised"
        style={box}
      />
      {/* Soft ambient gradient around the frame while an agent uses it; opacity-only transition. */}
      <div
        aria-hidden="true"
        data-agent-active={agentActive ? '' : undefined}
        className={cn(
          'pointer-events-none absolute border preview-agent-aura transition-opacity duration-(--motion-pop) motion-reduce:transition-none',
          agentActive ? 'opacity-100' : 'opacity-0',
        )}
        style={box}
      />
      <p
        className="absolute flex items-center justify-between gap-2 text-caption whitespace-nowrap text-subtle tabular-nums"
        style={{
          left: caption.x,
          top: caption.y,
          height: caption.height,
          // Keep `minWidth` when unclipped so a trailing control (e.g. phone Home) never clips.
          ...(label ? { width: caption.width } : { minWidth: trailing ? rect.width : undefined }),
        }}
      >
        <span>
          <span className="font-medium text-muted">{name}</span>
          {detail}
          {agentViewport && <span className="text-accent-text"> · Checking</span>}
        </span>
        {trailing}
      </p>
    </>
  )
}
