import { Button as ButtonPrimitive } from '@ui-sdk/react/button'
import type { ComponentProps, ReactNode } from 'react'
import { cn } from '../../lib/cn'
import type { IconComponent } from '../../lib/icons'
import {
  BusyLabel,
  type ButtonVariant,
  buttonClass,
  type ControlSize,
  SwapIcon,
} from '../../lib/ui'
import { useDelayedLoading } from '../../lib/use-delayed-loading'

/**
 * brijr/ui Button primitive built on `@ui-sdk/react/button`, in lib/ui.tsx's button looks
 * (buttonClass), so a Settings button and one anywhere else are the same: 28px default height,
 * 12px control type, `no-drag`, `PRESS`, the global focus outline.
 */
const VARIANT = {
  default: 'primary',
  secondary: 'secondary',
  ghost: 'ghost',
  destructive: 'danger',
} as const satisfies Record<string, ButtonVariant>

/** Labelled sizes are lib's; icon and icon-sm are square, for an icon alone. */
const SIZE = { default: 'md', sm: 'sm', lg: 'lg' } as const satisfies Record<string, ControlSize>
const ICON_SIZE = { icon: 'size-7 justify-center px-0', 'icon-sm': 'size-6 justify-center px-0' }

type Size = keyof typeof SIZE | keyof typeof ICON_SIZE

type ButtonProps = Omit<ComponentProps<typeof ButtonPrimitive>, 'className' | 'children'> & {
  className?: string
  children?: ReactNode
  /** default: the primary action; secondary (the default): a soft fill; ghost; destructive */
  variant?: keyof typeof VARIANT
  size?: Size
  /** At the start or end of a line: pulled out by its own padding (lib's `bleed`) */
  bleed?: 'start' | 'end'
  /** Leading icon, 14px */
  icon?: IconComponent
  /** Trailing glyph, 12px */
  trailingIcon?: IconComponent
  /** Working: disables clicks and shows a spinner after a brief delay */
  loading?: boolean
}

function Button({
  className,
  variant = 'secondary',
  size = 'default',
  bleed,
  icon: Icon,
  trailingIcon: Trailing,
  loading = false,
  disabled,
  children,
  ...props
}: ButtonProps) {
  const spinning = useDelayedLoading(loading)
  const square = size === 'icon' || size === 'icon-sm'
  return (
    <ButtonPrimitive
      data-variant={variant}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      className={cn(
        buttonClass({
          variant: VARIANT[variant],
          size: square ? 'md' : SIZE[size],
          icon: Boolean(Icon) && !square,
          trailing: Boolean(Trailing) && !square,
          bleed,
        }),
        square && ICON_SIZE[size],
        'group/button relative shrink-0 select-none data-pending:cursor-progress data-disabled:cursor-not-allowed [&_svg]:pointer-events-none [&_svg]:shrink-0',
        className,
      )}
      {...props}
    >
      {Icon && <SwapIcon icon={Icon} loading={spinning} className="size-3.5" />}
      {children !== undefined && children !== null && children !== false && (
        <BusyLabel loading={spinning && !Icon} className="inline-flex min-w-0 items-center">
          {children}
        </BusyLabel>
      )}
      {Trailing && <Trailing className="size-3 shrink-0" aria-hidden="true" />}
    </ButtonPrimitive>
  )
}

export { Button }
