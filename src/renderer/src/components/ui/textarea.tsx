import { Textarea as TextareaPrimitive } from '@ui-sdk/react/textarea'
import type { ComponentProps } from 'react'
import { cn } from '../../lib/cn'
import { FIELD, useField } from '../../lib/field'

/** brijr/ui Textarea built on `@ui-sdk/react/textarea`, in lib/field.tsx's one field look. */
function Textarea({
  className,
  mono,
  ...props
}: Omit<ComponentProps<typeof TextareaPrimitive>, 'className' | 'children'> & {
  className?: string
  mono?: boolean
}) {
  // Inside a lib `Field`: its id, its hint or error, and the red edge when it's wrong.
  const field = useField()
  return (
    <TextareaPrimitive
      {...field}
      className={cn(
        FIELD,
        'w-full min-w-0 resize-none py-1.5 text-body',
        mono && 'font-mono text-small',
        className,
      )}
      {...props}
    />
  )
}

export { Textarea }
