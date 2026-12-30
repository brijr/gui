import { useEffect, useRef, useState } from 'react'
import { THIS_COMPUTER } from '../../../shared/platform'
import { isAttachStartCommand, type SettingsState, type StartCommand } from '../../../shared/types'
import { Button } from '../components/ui/button'
import { gui } from '../lib/api'
import { InlineError } from '../lib/field'
import { PathText } from '../lib/path-text'
import { List, ListItem } from '../lib/surface'
import { SettingsGroup } from './settings-group'
import { useAction } from './use-action'

function recentLabel(count: number) {
  if (count === 0) return 'No recent projects'
  if (count === 1) return '1 recent project'
  return `${count.toLocaleString()} recent projects`
}

function folderName(root: string) {
  return root.split(/[/\\]/).filter(Boolean).at(-1) ?? root
}

export function ProjectsSection({ settings }: { settings: SettingsState }) {
  const { trustedProjects, ownNames, trustedRemoteOrigins, startCommands, recentProjects, home } =
    settings
  const count = recentProjects.length

  return (
    <>
      <SettingsGroup
        heading="Trusted projects"
        description="Gui runs these projects and lets agents work in them without asking."
      >
        <List>
          {trustedProjects.length > 0 ? (
            trustedProjects.map((root) => <TrustedRow key={root} root={root} home={home} />)
          ) : (
            <ListItem quiet heading="Projects you start in Gui show here." />
          )}
        </List>
      </SettingsGroup>

      {/* Names on this computer such as myapp.test, which Gui asked about (main/own-names.ts). */}
      {ownNames.length > 0 && (
        <SettingsGroup
          heading="App addresses"
          description={`Addresses on ${THIS_COMPUTER}, or in a virtual machine on it, that Gui asked you about.`}
        >
          <List>
            {ownNames.map((said) => (
              <OwnNameRow key={`${said.root} ${said.name}`} said={said} home={home} />
            ))}
          </List>
        </SettingsGroup>
      )}

      {/* Addresses of apps running elsewhere that other agents opened here (gui_open_url). */}
      {trustedRemoteOrigins.length > 0 && (
        <SettingsGroup
          heading="Trusted addresses"
          description="Other agents can open these in Gui without asking."
        >
          <List>
            {trustedRemoteOrigins.map((origin) => (
              <TrustedRemoteOriginRow key={origin} origin={origin} />
            ))}
          </List>
        </SettingsGroup>
      )}

      {startCommands.length > 0 && (
        <SettingsGroup
          heading="Dev server commands"
          description="Reset to use the command Gui finds in the project."
        >
          <List>
            {startCommands.map(({ root, start }) => (
              <StartCommandRow key={root} root={root} start={start} home={home} />
            ))}
          </List>
        </SettingsGroup>
      )}

      <SettingsGroup heading="Recent projects">
        <List>
          <RecentRow count={count} />
        </List>
      </SettingsGroup>
    </>
  )
}

/**
 * How many recent projects, and clearing the list. Clear… asks in the row itself: the question
 * where the count was, Cancel and Clear where its button was, on the same one line.
 */
function RecentRow({ count }: { count: number }) {
  const clear = useAction()
  const [confirming, setConfirming] = useState(false)
  const asking = confirming && count > 0
  const cancel = useRef<HTMLButtonElement>(null)
  const opener = useRef<HTMLButtonElement>(null)
  // Focus follows the question in and back out, for someone on the keyboard.
  useEffect(() => {
    if (asking) cancel.current?.focus()
  }, [asking])
  const stopAsking = () => {
    setConfirming(false)
    requestAnimationFrame(() => opener.current?.focus())
  }
  const confirmClear = () =>
    void clear.run(async () => {
      await gui.clearRecent()
      setConfirming(false)
    })
  return (
    <ListItem
      heading={
        asking ? (
          <span className="text-pretty">Clear the list? The projects stay on {THIS_COMPUTER}.</span>
        ) : (
          <span className="tabular-nums">{recentLabel(count)}</span>
        )
      }
      trailing={
        asking ? (
          <>
            <Button ref={cancel} variant="ghost" disabled={clear.pending} onClick={stopAsking}>
              Cancel
            </Button>
            <Button variant="destructive" loading={clear.pending} onClick={confirmClear}>
              Clear
            </Button>
          </>
        ) : (
          <Button
            ref={opener}
            aria-label="Clear recent projects…"
            disabled={count === 0}
            onClick={() => setConfirming(true)}
          >
            Clear…
          </Button>
        )
      }
    >
      {clear.error && <InlineError>{clear.error}</InlineError>}
    </ListItem>
  )
}

function StartCommandRow({
  root,
  start,
  home,
}: {
  root: string
  start: StartCommand
  home: string
}) {
  const reset = useAction()
  const name = folderName(root)
  const attached = isAttachStartCommand(start)
  const where = attached
    ? start.logFile
      ? `Log: ${start.logFile}`
      : null
    : [start.dir, start.url].filter(Boolean).join(' · ')
  const label = attached ? `Connects to ${start.url}` : start.command
  const commandTitle = where ? `${label} (${where})` : label
  return (
    <ListItem
      heading={
        <span className="truncate" title={name}>
          {name}
        </span>
      }
      detail={
        <span className="flex min-w-0 flex-col">
          <span
            className={
              attached
                ? 'truncate select-text text-caption'
                : 'truncate select-text font-mono text-caption'
            }
            title={commandTitle}
          >
            {label}
            {where && <span className="text-subtle"> ({where})</span>}
          </span>
          <PathText path={root} home={home} className="select-text text-caption text-subtle" />
        </span>
      }
      trailing={
        <Button
          variant="ghost"
          bleed="end"
          aria-label={`Reset the dev server command for ${root}`}
          disabled={reset.pending}
          onClick={() => void reset.run(() => gui.resetStartCommand(root))}
        >
          Reset
        </Button>
      }
    >
      {reset.error && <InlineError>{reset.error}</InlineError>}
    </ListItem>
  )
}

function TrustedRow({ root, home }: { root: string; home: string }) {
  const revoke = useAction()
  const name = folderName(root)
  return (
    <ListItem
      // The folder name leads, since the path below it truncates in the middle.
      heading={
        <span className="truncate" title={name}>
          {name}
        </span>
      }
      detail={<PathText path={root} home={home} className="select-text text-caption text-subtle" />}
      trailing={
        <Button
          variant="ghost"
          bleed="end"
          aria-label={`Revoke trust for ${root}`}
          disabled={revoke.pending}
          onClick={() => void revoke.run(() => gui.untrustProject(root))}
        >
          Revoke
        </Button>
      }
    >
      {revoke.error && <InlineError>{revoke.error}</InlineError>}
    </ListItem>
  )
}

function OwnNameRow({ said, home }: { said: SettingsState['ownNames'][number]; home: string }) {
  const { root, name, own } = said
  const forget = useAction()
  const project = folderName(root)
  return (
    <ListItem
      heading={
        <span className="truncate select-text font-mono text-small" title={name}>
          {name}
        </span>
      }
      detail={
        <span className="flex min-w-0 flex-col">
          <span className="truncate text-caption">
            {own ? `The app of ${project}` : `A website, not the app of ${project}`}
          </span>
          <PathText path={root} home={home} className="select-text text-caption text-subtle" />
        </span>
      }
      trailing={
        <Button
          variant="ghost"
          bleed="end"
          aria-label={
            own
              ? `Revoke ${name} as the app of ${project}`
              : `Ask again whether ${name} is the app of ${project}`
          }
          disabled={forget.pending}
          onClick={() => void forget.run(() => gui.forgetName(root, name))}
        >
          {own ? 'Revoke' : 'Ask again'}
        </Button>
      }
    >
      {forget.error && <InlineError>{forget.error}</InlineError>}
    </ListItem>
  )
}

function TrustedRemoteOriginRow({ origin }: { origin: string }) {
  const revoke = useAction()
  return (
    <ListItem
      heading={
        <span className="truncate select-text font-mono text-small" title={origin}>
          {origin}
        </span>
      }
      trailing={
        <Button
          variant="ghost"
          bleed="end"
          aria-label={`Revoke remote preview trust for ${origin}`}
          disabled={revoke.pending}
          onClick={() => void revoke.run(() => gui.untrustRemoteOrigin(origin))}
        >
          Revoke
        </Button>
      }
    >
      {revoke.error && <InlineError>{revoke.error}</InlineError>}
    </ListItem>
  )
}
