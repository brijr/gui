import { useRef, useState } from 'react'
import { gui } from '../lib/api'
import { readableError } from '../lib/errors'
import { InlineError } from '../lib/field'
import { GuiMark } from '../lib/gui-mark'
import { Button, Link, Spinner, TextButton } from '../lib/ui'

const CANCELLED = 'Sign-in was cancelled.'

/** A usegui.com help page that a sign-in error ends with (secure-storage.ts `KEYRING_HELP`). */
const HELP = /(https:\/\/usegui\.com\/\S*[^\s.,])/

/** Main's words, with the help page they name as a link. */
function WithHelp({ message }: { message: string }) {
  const [before, help, after] = message.split(HELP)
  return (
    <>
      {before}
      {help && <Link href={help}>{help.replace('https://', '')}</Link>}
      {after}
    </>
  )
}

/** Why sign-in didn't start or finish, with the help page it names as a link. */
export function SignInError({ message }: { message: string }) {
  return (
    <InlineError>
      <WithHelp message={message} />
    </InlineError>
  )
}

/**
 * The start screen until there's a Gui account, or the user continues without one. Signing in
 * happens in the browser, on WorkOS AuthKit (Google, GitHub, or email); once it's done, or the
 * last line is chosen, main tells every window and this goes away. `note`: why the sign-in
 * won't be kept, once main knows (`AccountState`).
 *
 * It keeps the height of its tallest state (an error of two lines, with the note), its content
 * from the top, so the logo, heading, first line and Sign in stay where they are as the rest
 * changes. The note too: it can come only once a sign-in has started (Linux with no keyring).
 */
export function SignIn({ note }: { note: string | null }) {
  const [waiting, setWaiting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Sign in, then Open browser again: one button, so the keyboard stays on it.
  const first = useRef<HTMLButtonElement>(null)

  const signIn = () => {
    setError(null)
    setWaiting(true)
    gui.accountSignIn().catch((err: unknown) => {
      const message = readableError(err)
      if (message !== CANCELLED) setError(message)
      setWaiting(false)
    })
  }

  const cancel = () => {
    setError(null)
    setWaiting(false)
    void gui.cancelAccountSignIn().catch(() => undefined)
    // Cancel goes as it's pressed: the keyboard goes back to Sign in.
    requestAnimationFrame(() => first.current?.focus())
  }

  return (
    <div className="flex min-h-80 w-full max-w-sm flex-col gap-6">
      <div className="flex flex-col gap-1">
        <GuiMark className="mb-4" />
        <h1 className="text-title font-semibold">Sign in to Gui</h1>
        <p className="text-pretty text-muted">Sign in with Google, GitHub, or your email.</p>
      </div>

      <div className="flex flex-col gap-3">
        {/* While waiting, the same size as Sign in, so nothing jumps */}
        <div className="flex flex-wrap gap-2">
          <Button
            ref={first}
            variant={waiting ? 'secondary' : 'primary'}
            size="lg"
            onClick={signIn}
          >
            {waiting ? 'Open browser again' : 'Sign in'}
          </Button>
          {waiting && (
            <Button variant="ghost" size="lg" onClick={cancel}>
              Cancel
            </Button>
          )}
        </div>
        {waiting && (
          <p role="status" className="flex items-center gap-2 text-small text-muted">
            <Spinner />
            Continue in your browser to sign in…
          </p>
        )}
        {error && <SignInError message={error} />}
        {note && (
          <p className="text-pretty text-small text-muted">
            <WithHelp message={note} />
          </p>
        )}
      </div>

      <p className="text-pretty text-small text-subtle">
        By continuing, you agree to Gui’s <Link href="https://usegui.com/terms">Terms</Link> and{' '}
        <Link href="https://usegui.com/privacy">Privacy policy</Link>.
      </p>

      <TextButton
        tone="muted"
        className="self-start"
        onClick={() => void gui.continueWithoutAccount().catch(() => undefined)}
      >
        Continue without signing in
      </TextButton>
    </div>
  )
}
