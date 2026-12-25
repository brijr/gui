import { useEffect, useRef, useState } from 'react'
import type { GitHubState } from '../../../shared/github'
import { Button } from '../components/ui/button'
import { gui } from '../lib/api'
import { readableError } from '../lib/errors'
import { InlineError } from '../lib/field'
import { GitHubMark } from '../lib/github-mark'
import { ExternalLink } from '../lib/icons'
import { List, ListItem } from '../lib/surface'
import { Spinner } from '../lib/ui'
import { SettingsGroup, withoutTryAgain } from './settings-group'
import { useAction } from './use-action'

/** Said when the user closes the browser sign-in themselves: not an error. */
const SIGN_IN_CANCELLED = 'Sign-in was cancelled.'

/** GitHub's own black tile, the size of an agent's small icon beside its name. */
function GitHubTile() {
  return (
    <span
      aria-hidden="true"
      className="flex size-5 shrink-0 items-center justify-center rounded-sm bg-tile text-tile-fg ring-1 ring-tile-edge ring-inset"
    >
      <GitHubMark className="size-3" />
    </span>
  )
}

/**
 * Settings → Connect → GitHub: connect GitHub to the Gui account (in the browser) and choose
 * which repositories Gui can see. Cloning is the start screen's Clone…, which lists them; local
 * projects never need it. One block: who's connected and the repositories, or a single row
 * that says where things stand (loading, not connected, waiting for the browser, an error),
 * each action's progress and error on its own row.
 */
export function GitHubSection() {
  const [state, setState] = useState<GitHubState | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [connecting, setConnecting] = useState(false)
  const [connectError, setConnectError] = useState<string | null>(null)
  const reload = useAction()
  const disconnect = useAction()
  const manage = useAction()
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    void gui
      .getGitHub()
      .then(setState)
      .catch((err: unknown) => setLoadError(readableError(err)))
    return () => {
      mounted.current = false
    }
  }, [])

  const refresh = async () => {
    const next = await gui.getGitHub(true)
    if (mounted.current) setState(next)
  }
  // Choosing Connect again while it waits opens the browser again on the same sign-in.
  const connect = () => {
    setConnecting(true)
    setConnectError(null)
    gui
      .connectGitHub()
      .then(refresh)
      .catch((err: unknown) => {
        const message = readableError(err)
        if (mounted.current && message !== SIGN_IN_CANCELLED) setConnectError(message)
      })
      .finally(() => mounted.current && setConnecting(false))
  }
  const cancel = () => void gui.cancelAccountSignIn().catch(() => undefined)

  const profile = state?.profile ?? null

  const rows = !state ? (
    loadError ? (
      <ListItem
        leading={<GitHubTile />}
        heading="GitHub didn’t load"
        detail={<InlineError>{withoutTryAgain(reload.error ?? loadError)}</InlineError>}
        trailing={
          <Button loading={reload.pending} onClick={() => void reload.run(refresh)}>
            Try again
          </Button>
        }
      />
    ) : (
      <ListItem
        leading={<GitHubTile />}
        // As tall as the two-line row that replaces it.
        heading={
          <span role="status" className="flex min-h-9 items-center">
            Checking your GitHub connection…
          </span>
        }
        trailing={<Spinner className="text-muted" />}
      />
    )
  ) : !state.configured ? (
    <ListItem
      leading={<GitHubTile />}
      heading="GitHub isn’t available in this build"
      detail="You can still clone a repository by its address with Clone… on the start screen, using your own git credentials."
    />
  ) : connecting ? (
    <ListItem
      leading={<GitHubTile />}
      heading={<span role="status">Finish connecting in your browser</span>}
      detail="Sign in to GitHub there and allow Gui."
      trailing={
        <>
          <Button onClick={connect}>Open GitHub again</Button>
          <Button variant="ghost" bleed="end" onClick={cancel}>
            Cancel
          </Button>
        </>
      }
    />
  ) : !profile ? (
    <ListItem
      leading={<GitHubTile />}
      heading="Not connected"
      detail="Clone your repositories, private ones included."
      trailing={<Button onClick={connect}>Connect GitHub</Button>}
    >
      {connectError && <InlineError>{connectError}</InlineError>}
    </ListItem>
  ) : (
    <>
      <ListItem
        leading={<GitHubTile />}
        heading={
          <span className="truncate" title={profile.name ?? profile.login}>
            {profile.name ?? profile.login}
          </span>
        }
        detail={`@${profile.login}`}
        trailing={
          <Button
            variant="ghost"
            bleed="end"
            loading={disconnect.pending}
            onClick={() =>
              void disconnect.run(async () => {
                await gui.disconnectGitHub()
                if (mounted.current) setState({ configured: true, profile: null, repositories: [] })
              })
            }
          >
            Disconnect
          </Button>
        }
      >
        {disconnect.error && <InlineError>{disconnect.error}</InlineError>}
      </ListItem>
      <ListItem
        // An empty slot the tile's width, so this row's text starts where the name's does
        leading={<span className="size-5" />}
        heading="Repositories"
        detail="Choose which ones Gui can see."
        trailing={
          // Opens GitHub in the browser
          <Button
            trailingIcon={ExternalLink}
            loading={manage.pending}
            onClick={() => void manage.run(() => gui.manageGitHub())}
          >
            Choose on GitHub
          </Button>
        }
      >
        {manage.error && <InlineError>{manage.error}</InlineError>}
      </ListItem>
    </>
  )

  return (
    <SettingsGroup heading="GitHub">
      <List>{rows}</List>
    </SettingsGroup>
  )
}
