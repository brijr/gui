import {
  createSegmentedControlController,
  SegmentedControlIndicator as SegmentedControlIndicatorPrimitive,
  SegmentedControlItem as SegmentedControlItemPrimitive,
  SegmentedControl as SegmentedControlPrimitive,
} from '@ui-sdk/react/segmented-control'
import type { ComponentProps, ReactElement, ReactNode } from 'react'
import { cn } from '../../lib/cn'
import { PRESS, THUMB, THUMB_MOTION } from '../../lib/ui'

/**
 * brijr/ui SegmentedControl built on `@ui-sdk/react/segmented-control` with a sliding indicator
 * and roving radio-group keyboard navigation, tuned to Gui's compact 28px Mac control height.
 * Its indicator is lib/ui.tsx's thumb, so both kits' segmented controls look and move alike.
 */
function SegmentedControl<T extends string = string>({
  className,
  size = 'default',
  children,
  indicator = <SegmentedControlIndicator />,
  ...props
}: Omit<ComponentProps<typeof SegmentedControlPrimitive<T>>, 'className' | 'children'> & {
  className?: string
  children?: ReactNode
  size?: 'sm' | 'default'
  indicator?: ReactElement | null
}) {
  return (
    <SegmentedControlPrimitive<T>
      data-size={size}
      className={cn(
        'group/segmented-control no-drag relative isolate inline-flex w-fit items-center rounded-md bg-fill p-0.5 text-muted',
        'data-[orientation=horizontal]:data-[size=default]:h-7 data-[orientation=horizontal]:data-[size=sm]:h-6',
        'data-[orientation=vertical]:h-auto data-[orientation=vertical]:flex-col data-[orientation=vertical]:items-stretch',
        className,
      )}
      {...props}
    >
      {indicator}
      {children}
    </SegmentedControlPrimitive>
  )
}

function SegmentedControlIndicator({
  className,
  ...props
}: Omit<ComponentProps<typeof SegmentedControlIndicatorPrimitive>, 'className'> & {
  className?: string
}) {
  return (
    <SegmentedControlIndicatorPrimitive
      className={cn(
        // Moved by transform from the track's start, and sized by width (THUMB_MOTION). From the
        // keyboard (an item focused with it) and on first placement, simply there.
        'absolute top-(--segmented-control-indicator-top) left-0 -z-1 translate-x-(--segmented-control-indicator-left)',
        'h-(--segmented-control-indicator-height) w-(--segmented-control-indicator-width)',
        THUMB,
        THUMB_MOTION,
        'not-data-visible:hidden group-has-focus-visible/segmented-control:transition-none',
        'data-[activation-direction=none]:transition-none',
        className,
      )}
      {...props}
    />
  )
}

function SegmentedControlItem({
  className,
  ...props
}: Omit<ComponentProps<typeof SegmentedControlItemPrimitive>, 'className'> & {
  className?: string
}) {
  return (
    <SegmentedControlItemPrimitive
      className={cn(
        'relative inline-flex h-full flex-1 items-center justify-center gap-1.5 rounded-sm px-2.5 text-small font-medium whitespace-nowrap text-muted transition-[color,opacity] select-none',
        'not-data-disabled:hover:text-fg',
        'data-checked:text-fg data-disabled:cursor-not-allowed data-disabled:opacity-50',
        '[&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*="size-"])]:size-3.5',
        PRESS,
        className,
      )}
      {...props}
    />
  )
}

export {
  createSegmentedControlController,
  SegmentedControl,
  SegmentedControlIndicator,
  SegmentedControlItem,
}
