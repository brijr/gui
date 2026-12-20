import type { PreviewFrame } from '../../../shared/types'
import { cn } from './cn'

/**
 * One of a change's images (`Turn.preview`): the picked element before the turn or after hot
 * reload. With a `frame`, both draw in the after image's area, the before image where the
 * element was, so they line up; without one, the image fits its box.
 */
export function PreviewShot({
  src,
  label,
  frame,
  before,
  strip,
  onRatio,
}: {
  src: string
  label: string
  frame: PreviewFrame | null
  before: boolean
  /** A long strip, cropped to fill rather than shrunk to fit (see the chat's Comparison) */
  strip: 'wide' | 'tall' | null
  /** Reports the image's width over its height once it loads */
  onRatio?: (ratio: number) => void
}) {
  if (!frame) {
    return (
      <img
        src={src}
        alt={label}
        onLoad={(event) => {
          const { naturalWidth, naturalHeight } = event.currentTarget
          if (naturalHeight > 0) onRatio?.(naturalWidth / naturalHeight)
        }}
        className={cn(
          'size-full',
          strip === 'wide'
            ? 'object-cover object-left'
            : strip === 'tall'
              ? 'object-cover object-top'
              : 'object-contain',
        )}
      />
    )
  }
  const area = before ? frame.before : { x: 0, y: 0, width: frame.width, height: frame.height }
  return (
    <svg
      viewBox={`0 0 ${frame.width} ${frame.height}`}
      role="img"
      aria-label={label}
      className="size-full"
      preserveAspectRatio={
        strip === 'wide' ? 'xMinYMid slice' : strip === 'tall' ? 'xMidYMin slice' : undefined
      }
    >
      <image
        href={src}
        x={area.x}
        y={area.y}
        width={area.width}
        height={area.height}
        preserveAspectRatio="none"
      />
    </svg>
  )
}
