import { type ComponentProps, createContext, type ReactNode, useContext } from 'react'
import { cn } from './cn'
import { ChevronsUpDown } from './icons'
import { CONTROL, FADE } from './ui'

/**
 * The one field look, for inputs, textareas and an input with controls beside it, in both kits
 * and in the chrome (the toolbar's address): a soft fill with no outline at rest (a border only
 * when the system asks for more contrast, --control-line), and while it's being edited raised,
 * with a neutral border and a soft neutral ring in place of the outline buttons get. No color:
 * an invalid one keeps its danger border under the same ring. Focus shows at once, border and
 * ring together (the ring is a shadow, which doesn't fade with them).
 */
const REST = 'rounded-md border border-control-line bg-fill text-fg'
const EDITING = 'focus:border-muted focus:bg-raised focus:ring-3 focus:ring-line-strong'
export const FIELD = `${REST} px-2.5 outline-none placeholder:text-subtle ${EDITING} focus-visible:outline-none aria-invalid:border-danger aria-invalid:focus:border-danger disabled:pointer-events-none disabled:opacity-50`
/**
 * For a field sized to what it edits in place (a frame's or section's name on the canvas): it
 * stays raised on the canvas, with the same neutral border and ring while it's edited.
 */
export const FIELD_LOOK =
  'rounded-md border border-edge bg-raised text-fg outline-none focus:border-muted focus:ring-3 focus:ring-line-strong focus-visible:outline-none'
/** The same look around an input and a control beside it; it takes the editing look from the input. */
const GROUP = `${REST} flex items-center has-[input:focus]:border-muted has-[input:focus]:bg-raised has-[input:focus]:ring-3 has-[input:focus]:ring-line-strong`

/** Body text, or monospace at small for code-like values (commands, a repository to clone) */
const text = (mono: boolean) => (mono ? 'font-mono text-small' : 'text-body')

const FieldContext = createContext<{ id: string; describedBy?: string; invalid?: true } | null>(
  null,
)

/**
 * What a control inside a `Field` takes from it: its id, the line under it that describes it,
 * and whether its value is wrong (which draws its edge in red). Every field here uses it, and
 * so do the kit's (components/ui).
 */
export function useField() {
  const field = useContext(FieldContext)
  return field
    ? { id: field.id, 'aria-describedby': field.describedBy, 'aria-invalid': field.invalid }
    : {}
}

interface FieldStyleProps {
  /** For code-like values: monospace at the small size */
  mono?: boolean
}

interface InputProps extends ComponentProps<'input'>, FieldStyleProps {
  /**
   * A small control inside the field, before the text: the address bar's dev-server status.
   * It sits flush with the field's left edge; give it its own padding.
   */
  leading?: ReactNode
  /** The same after the text, flush with the right edge: the address bar's zoom */
  trailing?: ReactNode
}

/** A single-line text field, 28px tall. */
export function Input({ mono = false, leading, trailing, className, ...props }: InputProps) {
  const field = useField()
  if (!leading && !trailing) {
    return (
      <input {...field} className={cn(FIELD, 'h-7 w-full', text(mono), className)} {...props} />
    )
  }
  return (
    <div className={cn(GROUP, 'h-7 w-full', className)}>
      {leading}
      <input
        {...field}
        className={cn(
          'h-full min-w-0 flex-1 bg-transparent outline-none placeholder:text-subtle',
          !leading && 'pl-2.5',
          !trailing && 'pr-2.5',
          text(mono),
        )}
        {...props}
      />
      {trailing}
    </div>
  )
}

/** A multi-line text field. Grows with its text up to a max height when given one. */
export function Textarea({
  mono = false,
  className,
  ...props
}: ComponentProps<'textarea'> & FieldStyleProps) {
  const field = useField()
  return (
    <textarea
      {...field}
      className={cn(FIELD, 'w-full resize-none py-1.5', text(mono), className)}
      {...props}
    />
  )
}

/**
 * A choice from a short list, opening the system's menu: a soft button (the secondary look)
 * with a small up-down chevron at its end, as wide as its choices (or what the caller sets).
 */
export function Select({ className, ...props }: ComponentProps<'select'>) {
  const field = useField()
  return (
    <span className={cn('relative inline-flex min-w-0', className)}>
      <select
        {...field}
        className={cn(
          CONTROL,
          'h-7 w-full min-w-0 appearance-none border border-control-line bg-fill pr-7 pl-2.5 text-small text-fg enabled:hover:tint aria-invalid:border-danger',
          FADE,
        )}
        {...props}
      />
      <ChevronsUpDown
        className="pointer-events-none absolute top-1/2 right-2.5 size-3 -translate-y-1/2 text-muted"
        aria-hidden="true"
      />
    </span>
  )
}

interface FieldProps {
  label: string
  /** The control's id */
  htmlFor: string
  /** A line of help under the control; the control should point at `${htmlFor}-hint` */
  hint?: string
  /** What's wrong with the value, in place of the hint; point the control at `${htmlFor}-error` */
  error?: ReactNode
  children: ReactNode
}

/** A labelled control with an optional hint or error: label above, the line below. */
export function Field({ label, htmlFor, hint, error, children }: FieldProps) {
  return (
    <FieldContext.Provider
      value={{
        id: htmlFor,
        describedBy: error ? `${htmlFor}-error` : hint ? `${htmlFor}-hint` : undefined,
        invalid: error ? true : undefined,
      }}
    >
      <div className="flex flex-col gap-1">
        <label htmlFor={htmlFor} className="text-small font-medium text-muted">
          {label}
        </label>
        {children}
        {error ? (
          <InlineError id={`${htmlFor}-error`}>{error}</InlineError>
        ) : (
          hint && (
            // A line as tall as an error's, which can take its place.
            <p id={`${htmlFor}-hint`} className="text-caption leading-4 text-subtle">
              {hint}
            </p>
          )
        )}
      </div>
    </FieldContext.Provider>
  )
}

interface InlineErrorProps {
  id?: string
  className?: string
  children: ReactNode
}

/**
 * Something that went wrong, said where it happened: under a field, a row, a form. Small,
 * danger, selectable so it can be copied, and announced as it appears. A long path breaks
 * anywhere rather than running off the edge.
 */
export function InlineError({ id, className, children }: InlineErrorProps) {
  return (
    <p
      id={id}
      role="alert"
      className={cn('select-text text-pretty text-small wrap-anywhere text-danger', className)}
    >
      {children}
    </p>
  )
}
