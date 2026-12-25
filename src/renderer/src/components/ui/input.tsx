import { Input as InputPrimitive } from '@ui-sdk/react/input'
import type { ComponentProps } from 'react'
import { cn } from '../../lib/cn'
import { FIELD, useField } from '../../lib/field'

/** brijr/ui Input built on `@ui-sdk/react/input`, in lib/field.tsx's one field look, 28px tall. */
function Input({
  className,
  mono,
  ...props
}: Omit<ComponentProps<typeof InputPrimitive>, 'className' | 'children'> & {
  className?: string
  mono?: boolean
}) {
  // Inside a lib `Field`: its id, its hint or error, and the red edge when it's wrong.
  const field = useField()
  return (
    <InputPrimitive
      {...field}
      className={cn(
        FIELD,
        'h-7 w-full min-w-0 text-body',
        mono && 'font-mono text-small',
        className,
      )}
      {...props}
    />
  )
}

export { Input }
