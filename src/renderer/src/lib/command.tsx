import { Button } from '../components/ui/button'
import { useAction } from '../settings/use-action'
import { cn } from './cn'
import { SwapLabel, useCopied } from './copied'
import { InlineError } from './field'

/**
 * Where a line of setup may break: between these pieces, at a space, and never inside one. A
 * hostname has no space to break at; a `--flag` keeps its value, and a quoted value, `=` and a
 * closing brace stay with what's before them. The line's indent stays with its first piece.
 */
export function setupPieces(line: string): string[] {
  const indent = /^\s*/.exec(line)?.[0] ?? ''
  // A quoted value is one token, with whatever is stuck to its end (a comma, a colon).
  const tokens = line.slice(indent.length).match(/"[^"]*"\S*|\S+/g) ?? []
  const pieces: string[] = []
  let previous = ''
  for (const token of tokens) {
    const glued =
      pieces.length > 0 &&
      ((previous.startsWith('--') && !previous.includes('=') && !token.startsWith('-')) ||
        token.startsWith('"') ||
        token === '=' ||
        previous === '=' ||
        /^[}\]]/.test(token))
    if (glued) pieces[pieces.length - 1] += ` ${token}`
    else pieces.push(token)
    previous = token
  }
  if (pieces.length > 0) pieces[0] = indent + pieces[0]
  return pieces
}

/**
 * A command or a config to paste, in a box: it wraps only between setupPieces, and a piece too
 * long for the box scrolls sideways.
 */
export function CodeBox({ text, className }: { text: string; className?: string }) {
  const lines = text.split('\n')
  return (
    <pre
      className={cn(
        'min-w-0 select-text overflow-x-auto scrollbar-slim whitespace-pre-wrap rounded-md bg-fill px-2 py-1.5 font-mono text-small text-fg',
        className,
      )}
    >
      {lines.map((line, row) => (
        // Lines and pieces never reorder.
        // biome-ignore lint/suspicious/noArrayIndexKey: see above
        <span key={row}>
          {setupPieces(line).map((piece, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: see above
            <span key={index}>
              {index > 0 && ' '}
              <span className="whitespace-pre">{piece}</span>
            </span>
          ))}
          {row < lines.length - 1 && '\n'}
        </span>
      ))}
    </pre>
  )
}

/** A command with its Copy button beside it; the button's name says which command. */
export function CommandToCopy({
  command,
  label,
  onCopy,
}: {
  command: string
  label: string
  onCopy: () => Promise<void>
}) {
  const [copied, setCopied] = useCopied()
  const copy = useAction()
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-start gap-2">
        <CodeBox text={command} className="flex-1" />
        <Button
          aria-label={label}
          loading={copy.pending}
          onClick={() =>
            void copy.run(async () => {
              await onCopy()
              setCopied(true)
            })
          }
        >
          <SwapLabel active={copied} idle="Copy" activeText="Copied" />
        </Button>
      </div>
      {copy.error && <InlineError>{copy.error}</InlineError>}
    </div>
  )
}
