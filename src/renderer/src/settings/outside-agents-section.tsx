import { useState } from 'react'
import {
  outsideMcpUrl,
  outsideSetup,
  tailscaleServeCommand,
  tailscaleServeOffCommand,
} from '../../../shared/outside-setup'
import { THIS_COMPUTER, THIS_COMPUTER_SENTENCE } from '../../../shared/platform'
import type { OutsideClient, SettingsState } from '../../../shared/types'
import { Button } from '../components/ui/button'
import { SegmentedControl, SegmentedControlItem } from '../components/ui/segmented-control'
import { Switch } from '../components/ui/switch'
import { gui } from '../lib/api'
import { cn } from '../lib/cn'
import { SwapLabel, useCopied } from '../lib/copied'
import { Disclosure, useReveal } from '../lib/disclosure'
import { InlineError } from '../lib/field'
import { Check } from '../lib/icons'
import { List, ListItem } from '../lib/surface'
import { Code, Spinner } from '../lib/ui'
import { SettingsGroup } from './settings-group'
import { useAction } from './use-action'

const CLIENTS: { value: OutsideClient; label: string; where: string }[] = [
  { value: 'claude', label: 'Claude Code', where: 'Run this in Terminal.' },
  { value: 'codex', label: 'Codex', where: 'Add this to ~/.codex/config.toml.' },
  { value: 'cursor', label: 'Cursor', where: 'Add this to ~/.cursor/mcp.json.' },
  { value: 't3', label: 'T3 Code', where: 'Add as an HTTP MCP server in T3 Code.' },
]

type SetupTarget = 'local' | 'tailscale'

const TARGETS: { value: SetupTarget; label: string }[] = [
  { value: 'local', label: THIS_COMPUTER_SENTENCE },
  { value: 'tailscale', label: 'Tailscale' },
]

/** Where the token goes in the setup shown; Copy puts the real one in. */
const HIDDEN_TOKEN = '••••••••'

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
function CodeBox({ text, className }: { text: string; className?: string }) {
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
function CommandToCopy({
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

/**
 * Settings → Connect: agents the user runs outside Gui may use its tools
 * (main/outside-agents.ts), with the setup to paste into each, all in one block. The token
 * stays in main; Copy puts it on the clipboard.
 */
export function OutsideAgentsSection({ settings }: { settings: SettingsState }) {
  const {
    on,
    port,
    error,
    tailscale,
    tailscaleHost,
    tailscaleUserLogin,
    tailscaleTrustSelf,
    tailscaleTrustSelfAvailable,
    tailscaleServeActive,
    tailscaleServeError,
  } = settings.outsideAgents
  const toggle = useAction()
  const tailscaleToggle = useAction()
  const trustSelfToggle = useAction()
  const [target, setTarget] = useState<SetupTarget>(
    tailscale && tailscaleHost ? 'tailscale' : 'local',
  )
  const trustAvailable = tailscaleTrustSelfAvailable && !!tailscaleUserLogin
  // What a switch turns on comes in under it; what it turns off is gone at once.
  const rows = useReveal(on)
  const tailscaleLines = useReveal(tailscale && !error)
  const trustRow = useReveal(trustAvailable)
  return (
    <SettingsGroup heading="Other agents">
      <List>
        <ListItem
          heading={<label htmlFor="outside-agents">Let other agents use Gui</label>}
          detail="Claude Code, Codex, Cursor, or T3 Code running outside Gui can see and edit what’s open in Gui’s front window."
          trailing={
            <Switch
              checked={on}
              disabled={toggle.pending}
              onCheckedChange={(value) =>
                void toggle.run(async () => {
                  await gui.setOutsideAgents(value)
                })
              }
              id="outside-agents"
              aria-label="Let other agents use Gui"
            />
          }
        >
          {error && <InlineError>{error}</InlineError>}
          {toggle.error && <InlineError>{toggle.error}</InlineError>}
        </ListItem>
        {on && (
          <ListItem
            className={rows}
            heading={<label htmlFor="outside-agents-tailscale">Allow over Tailscale</label>}
            detail="Use Gui from your other devices on your Tailscale network. It stops when you quit Gui or turn this off."
            trailing={
              <Switch
                checked={tailscale}
                disabled={tailscaleToggle.pending}
                onCheckedChange={(value) =>
                  void tailscaleToggle.run(async () => {
                    setTarget(value ? 'tailscale' : 'local')
                    await gui.setOutsideAgentsTailscale(value)
                  })
                }
                id="outside-agents-tailscale"
                aria-label="Allow over Tailscale"
              />
            }
          >
            {tailscale && !error && (
              <div className={cn('flex min-w-0 flex-col gap-0.5', tailscaleLines)}>
                <TailscaleState
                  port={port}
                  tailscaleHost={tailscaleHost}
                  tailscaleServeActive={tailscaleServeActive}
                  tailscaleServeError={tailscaleServeError}
                />
              </div>
            )}
            {tailscaleToggle.error && <InlineError>{tailscaleToggle.error}</InlineError>}
          </ListItem>
        )}
        {trustAvailable && (
          <ListItem
            className={trustRow}
            heading={
              <label className="wrap-anywhere" htmlFor="outside-agents-tailscale-trust-self">
                Trust my Tailscale account ({tailscaleUserLogin})
              </label>
            }
            detail={`Devices signed in as ${tailscaleUserLogin}, and any app or user on ${THIS_COMPUTER}, can use Gui without a token. Turn on only if you trust everything running here.`}
            trailing={
              <Switch
                checked={tailscaleTrustSelf}
                disabled={trustSelfToggle.pending}
                onCheckedChange={(value) =>
                  void trustSelfToggle.run(() => gui.setOutsideAgentsTailscaleTrustSelf(value))
                }
                id="outside-agents-tailscale-trust-self"
                aria-label={`Trust my Tailscale account (${tailscaleUserLogin})`}
              />
            }
          >
            {trustSelfToggle.error && <InlineError>{trustSelfToggle.error}</InlineError>}
          </ListItem>
        )}
        {(!on || !tailscale || error) && tailscaleServeError && (
          <TailscaleTeardownRow port={port} error={tailscaleServeError} />
        )}
        {on && (
          <Setup
            className={rows}
            port={port}
            tailscale={tailscale}
            tailscaleHost={tailscaleHost}
            tailscaleUserLogin={tailscaleUserLogin}
            tailscaleTrustSelf={tailscaleTrustSelfAvailable && tailscaleTrustSelf}
            target={target}
            onTargetChange={setTarget}
          />
        )}
      </List>
    </SettingsGroup>
  )
}

/** A route Gui started and couldn't stop: what went wrong, and the command that removes it. */
function TailscaleTeardownRow({ port, error }: { port: number; error: string }) {
  return (
    <ListItem
      heading="Gui couldn’t stop the Tailscale route"
      detail={<InlineError>{error}</InlineError>}
    >
      <div className="pt-1">
        <CommandToCopy
          command={tailscaleServeOffCommand(port)}
          label="Copy remove route command"
          onCopy={() => gui.copyOutsideTailscaleCommand('off')}
        />
      </div>
    </ListItem>
  )
}

/**
 * Allow over Tailscale's state, one line under it: the address it's live at, starting, or
 * what's wrong. Then the commands to run by hand, folded.
 */
function TailscaleState({
  port,
  tailscaleHost,
  tailscaleServeActive,
  tailscaleServeError,
}: {
  port: number
  tailscaleHost: string | null
  tailscaleServeActive: boolean
  tailscaleServeError: string | null
}) {
  const [open, setOpen] = useState(false)
  const reveal = useReveal(open)

  if (!tailscaleHost) {
    return (
      <InlineError>
        Tailscale isn’t running on {THIS_COMPUTER}. Install it and sign in, then turn this off and
        on again.
      </InlineError>
    )
  }

  return (
    <>
      {tailscaleServeError ? (
        <InlineError>{tailscaleServeError}</InlineError>
      ) : tailscaleServeActive ? (
        <p className="select-text text-pretty text-small text-muted">
          <Check className="mr-1 size-3 align-[-1px]" aria-hidden="true" />
          Live at <Code>{outsideMcpUrl(port, tailscaleHost)}</Code>
        </p>
      ) : (
        <p className="flex items-center gap-1.5 text-small text-muted">
          <Spinner />
          Starting…
        </p>
      )}
      <div className="flex flex-col items-start gap-1">
        <Disclosure open={open} onOpenChange={setOpen}>
          Manual commands
        </Disclosure>
        {open && (
          <div className={cn('flex w-full flex-col gap-2 pl-4', reveal)}>
            <div className="flex flex-col gap-1">
              <p className="text-small text-muted">Start the route:</p>
              <CommandToCopy
                command={tailscaleServeCommand(port)}
                label="Copy Tailscale Serve command"
                onCopy={() => gui.copyOutsideTailscaleCommand('serve')}
              />
            </div>
            <div className="flex flex-col gap-1">
              <p className="text-small text-muted">Remove it:</p>
              <CommandToCopy
                command={tailscaleServeOffCommand(port)}
                label="Copy remove route command"
                onCopy={() => gui.copyOutsideTailscaleCommand('off')}
              />
            </div>
          </div>
        )}
      </div>
    </>
  )
}

/**
 * The block's last row: which agent, and over which connection when there are two; the one
 * line about where it goes; the setup itself; then Copy, Copy token and, at the end, New token.
 */
function Setup({
  className,
  port,
  tailscale,
  tailscaleHost,
  tailscaleUserLogin,
  tailscaleTrustSelf,
  target,
  onTargetChange,
}: {
  className?: string
  port: number
  tailscale: boolean
  tailscaleHost: string | null
  tailscaleUserLogin: string | null
  tailscaleTrustSelf: boolean
  target: SetupTarget
  onTargetChange: (next: SetupTarget) => void
}) {
  const [client, setClient] = useState<OutsideClient>('claude')
  const [copied, setCopied] = useCopied()
  const [copiedToken, setCopiedToken] = useCopied()
  const copy = useAction()
  const copyToken = useAction()
  const renew = useAction()
  // Nothing on the page shows the token, so say it changed.
  const [renewed, setRenewed] = useState(false)
  const remoteAvailable = tailscale && tailscaleHost !== null
  const remote = remoteAvailable && target === 'tailscale'
  const connection = useReveal(remoteAvailable)
  const tokenless = remote && tailscaleTrustSelf
  const { where } = CLIENTS.find((item) => item.value === client) ?? CLIENTS[0]
  const trustedAs = tailscaleUserLogin ?? 'your Tailscale account'
  const note = tokenless
    ? client === 't3'
      ? `Add as an HTTP MCP server in T3 Code (no token needed from devices signed in as ${trustedAs}).`
      : `${where} No token needed from devices signed in as ${trustedAs}.`
    : `${where} Copy includes your token; anyone with it can use Gui while it’s open.`

  return (
    <li className={cn('flex flex-col gap-2 p-3', className)}>
      <div className="flex flex-wrap items-center gap-2">
        <SegmentedControl
          aria-label="Agent"
          value={client}
          onValueChange={(value) => {
            if (!value) return
            setClient(value)
            setCopied(false)
          }}
        >
          {CLIENTS.map((item) => (
            <SegmentedControlItem key={item.value} value={item.value}>
              {item.label}
            </SegmentedControlItem>
          ))}
        </SegmentedControl>
        {remoteAvailable && (
          <SegmentedControl
            className={connection}
            aria-label="Connection"
            value={remote ? 'tailscale' : 'local'}
            onValueChange={(value) => {
              if (!value) return
              onTargetChange(value)
              setCopied(false)
            }}
          >
            {TARGETS.map((item) => (
              <SegmentedControlItem key={item.value} value={item.value}>
                {item.label}
              </SegmentedControlItem>
            ))}
          </SegmentedControl>
        )}
      </div>
      <p className="text-pretty text-small text-muted">{note}</p>
      <CodeBox
        text={outsideSetup(
          client,
          port,
          tokenless ? null : HIDDEN_TOKEN,
          remote ? tailscaleHost : null,
        )}
      />
      <div className="flex flex-wrap items-center gap-2">
        <Button
          aria-label={remote && !copied ? 'Copy Tailscale setup' : undefined}
          loading={copy.pending}
          onClick={() =>
            void copy.run(async () => {
              await gui.copyOutsideSetup(client, remote)
              setCopied(true)
            })
          }
        >
          <SwapLabel active={copied} idle="Copy" activeText="Copied" />
        </Button>
        <Button
          variant="ghost"
          loading={copyToken.pending}
          onClick={() =>
            void copyToken.run(async () => {
              await gui.copyOutsideToken()
              setCopiedToken(true)
            })
          }
        >
          <SwapLabel active={copiedToken} idle="Copy token" activeText="Token copied" />
        </Button>
        <Button
          variant="ghost"
          bleed="end"
          className="ml-auto"
          loading={renew.pending}
          onClick={() =>
            void renew.run(async () => {
              await gui.newOutsideToken()
              setRenewed(true)
            })
          }
        >
          New token
        </Button>
      </div>
      {renewed && (
        <p role="status" className="text-pretty text-small text-muted">
          Set up your agents again with the new token.
        </p>
      )}
      {copy.error && <InlineError>{copy.error}</InlineError>}
      {copyToken.error && <InlineError>{copyToken.error}</InlineError>}
      {renew.error && <InlineError>{renew.error}</InlineError>}
    </li>
  )
}
