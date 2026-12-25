import { useEffect, useState } from 'react'
import type { AccountProfile } from '../../../shared/account'
import { SYSTEM_NAME } from '../../../shared/platform'
import type { SettingsState } from '../../../shared/types'
import { SignInError } from '../app/sign-in'
import { Button } from '../components/ui/button'
import { Switch } from '../components/ui/switch'
import { gui } from '../lib/api'
import { readableError } from '../lib/errors'
import { InlineError } from '../lib/field'
import { List, ListItem } from '../lib/surface'
import { Link, Spinner } from '../lib/ui'
import { useAccount } from '../lib/use-account'
import { SettingsGroup, withoutTryAgain } from './settings-group'

/** Said when the user closes the browser sign-in themselves: not an error. */
const SIGN_IN_CANCELLED = 'Sign-in was cancelled.'

/**
 * Settings → Account: the Gui account (who's signed in and the product-update emails, one
 * block), the crash reports and usage data Gui sends (signed in or not), and a closing note
 * about cost with the terms and privacy policy.
 */
export function AccountSection({ settings }: { settings: SettingsState }) {
  return (
    <>
      <AccountDetails />
      <Privacy crashReports={settings.crashReports} shareUsage={settings.shareUsage} />
      <p className="text-pretty text-small text-muted">
        Gui is free. You pay your agent’s provider directly.{' '}
        <Link href="https://usegui.com/terms">Terms</Link>
        {' · '}
        <Link href="https://usegui.com/privacy">Privacy policy</Link>
      </p>
    </>
  )
}

function Privacy({ crashReports, shareUsage }: { crashReports: boolean; shareUsage: boolean }) {
  return (
    <SettingsGroup heading="Privacy">
      <List>
        <ListItem
          heading={<label htmlFor="crash-reports">Send crash reports</label>}
          detail={`When Gui has an error, it sends the error and the Gui and ${SYSTEM_NAME} versions to the Gui team. Never your code, files, or chats.`}
          trailing={
            <Switch
              checked={crashReports}
              onCheckedChange={(value) => gui.setCrashReports(value)}
              id="crash-reports"
              aria-label="Send crash reports"
            />
          }
        />
        <ListItem
          heading={<label htmlFor="share-usage">Share usage data</label>}
          detail="Gui counts a few things, like opening a project or finishing a message, under a random ID that isn’t your account. Never your code, files, or chats."
          trailing={
            <Switch
              checked={shareUsage}
              onCheckedChange={(value) => gui.setShareUsage(value)}
              id="share-usage"
              aria-label="Share usage data"
            />
          }
        />
      </List>
    </SettingsGroup>
  )
}

type Profile =
  | { kind: 'loading' }
  /** `signedIn`: the sign-in state it was loaded for; another one's result isn't this one's */
  | { kind: 'loaded'; profile: AccountProfile | null; signedIn: boolean }
  | { kind: 'failed'; message: string }

/**
 * Who's signed in, the product-update emails, and signing out, after which the start screen
 * asks again (unless the user continued without an account): one block of rows without a
 * heading, the account's row naming it. Loading, signed out, waiting for the browser and a
 * failure are that row with other words. Signed out, it signs in from here too.
 */
function AccountDetails() {
  const state = useAccount()
  const [profile, setProfile] = useState<Profile>({ kind: 'loading' })
  // Bumped by Try again, to load the profile once more.
  const [attempt, setAttempt] = useState(0)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [signingOut, setSigningOut] = useState(false)
  const [signOutError, setSignOutError] = useState<string | null>(null)

  const signedIn = state?.signedIn ?? false
  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` is how Try again reloads
  useEffect(() => {
    if (!signedIn) {
      setProfile({ kind: 'loaded', profile: null, signedIn: false })
      return
    }
    let live = true
    setProfile({ kind: 'loading' })
    gui
      .getAccountProfile()
      .then((value) => live && setProfile({ kind: 'loaded', profile: value, signedIn: true }))
      .catch((err: unknown) => live && setProfile({ kind: 'failed', message: readableError(err) }))
    return () => {
      live = false
    }
  }, [signedIn, attempt])

  // Until the profile is the one for this sign-in state: just signed in, the signed-out result
  // from a moment ago would otherwise say the sign-in expired.
  const stale = profile.kind === 'loaded' && profile.signedIn !== signedIn
  if (!state || profile.kind === 'loading' || stale)
    return (
      <List>
        <ListItem
          // As tall as the two-line row that replaces it.
          heading={
            <span role="status" className="flex min-h-9 items-center">
              Checking your Gui account…
            </span>
          }
          trailing={<Spinner className="text-muted" />}
        />
      </List>
    )

  if (!state.configured)
    return (
      <List>
        <ListItem quiet heading="Gui accounts aren’t available in this build." />
      </List>
    )

  // Signed in, but the account didn't load (offline, the service down): not signed out.
  if (profile.kind === 'failed')
    return (
      <List>
        <ListItem
          heading="Your account didn’t load"
          detail={<InlineError>{withoutTryAgain(profile.message)}</InlineError>}
          trailing={<Button onClick={() => setAttempt((n) => n + 1)}>Try again</Button>}
        />
      </List>
    )

  if (!profile.profile)
    return (
      <SignedOut
        // A saved session the account service no longer accepts.
        expired={signedIn}
      />
    )

  const account = profile.profile

  const setUpdates = (updates: boolean) => {
    const previous = account
    setProfile({ kind: 'loaded', profile: { ...account, updates }, signedIn: true })
    setSaving(true)
    setSaveError(null)
    gui
      .setAccountUpdates(updates)
      .catch((err: unknown) => {
        // Only while still signed in: signing out meanwhile already cleared it.
        setProfile((now) =>
          now.kind === 'loaded' && now.signedIn ? { ...now, profile: previous } : now,
        )
        setSaveError(readableError(err))
      })
      .finally(() => setSaving(false))
  }

  const signOut = () => {
    setSigningOut(true)
    setSignOutError(null)
    gui
      .signOutAccount()
      .catch((err: unknown) => setSignOutError(readableError(err)))
      .finally(() => setSigningOut(false))
  }

  const name = account.name ?? account.email ?? 'Gui account'
  return (
    <List>
      <ListItem
        heading={
          <span className="truncate" title={name}>
            {name}
          </span>
        }
        detail={account.name && account.email ? account.email : undefined}
        trailing={
          <Button variant="ghost" bleed="end" loading={signingOut} onClick={signOut}>
            Sign out
          </Button>
        }
      >
        {signOutError && <InlineError>{signOutError}</InlineError>}
      </ListItem>
      {/* Applies at once, so a switch, like every other setting */}
      <ListItem
        heading={<label htmlFor="email-updates">Email me about new Gui features</label>}
        detail={account.email ? undefined : 'Your account has no email.'}
        trailing={
          <Switch
            checked={account.updates}
            disabled={saving || signingOut || !account.email}
            onCheckedChange={setUpdates}
            id="email-updates"
            aria-label="Email me about new Gui features"
          />
        }
      >
        {saveError && <InlineError>{saveError}</InlineError>}
      </ListItem>
    </List>
  )
}

/** Signed out: sign in here, in the browser, as the start screen does. */
function SignedOut({ expired }: { expired: boolean }) {
  const [waiting, setWaiting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // Once it's done, main tells every window, and this section shows the account.
  const signIn = () => {
    setError(null)
    setWaiting(true)
    gui.accountSignIn().catch((err: unknown) => {
      const message = readableError(err)
      if (message !== SIGN_IN_CANCELLED) setError(message)
      setWaiting(false)
    })
  }

  const cancel = () => {
    setError(null)
    setWaiting(false)
    void gui.cancelAccountSignIn().catch(() => undefined)
  }

  return (
    <List>
      {waiting ? (
        <ListItem
          heading={<span role="status">Finish signing in with your browser</span>}
          detail="Sign in there with Google, GitHub, or your email."
          trailing={
            <>
              <Button onClick={signIn}>Open browser again</Button>
              <Button variant="ghost" bleed="end" onClick={cancel}>
                Cancel
              </Button>
            </>
          }
        />
      ) : (
        <ListItem
          heading={expired ? 'Sign in again' : 'You’re signed out'}
          detail={
            expired
              ? 'Your Gui sign-in has expired.'
              : 'Sign in with Google, GitHub, or your email.'
          }
          trailing={
            <Button variant="default" onClick={signIn}>
              Sign in
            </Button>
          }
        >
          {error && <SignInError message={error} />}
        </ListItem>
      )}
    </List>
  )
}
