import { type ReactNode, useId, useState } from 'react'
import type { AgentHealth, AgentId } from '../../../shared/types'
import { UpdateButton } from '../agents/agent-card'
import { AgentIcon } from '../agents/agent-icon'
import { AlsoKnown } from '../agents/also-known'
import { Button } from '../components/ui/button'
import { Switch } from '../components/ui/switch'
import { gui } from '../lib/api'
import { TechnicalDetails } from '../lib/disclosure'
import { readableError } from '../lib/errors'
import { InlineError } from '../lib/field'
import { ExternalLink } from '../lib/icons'
import { ListItem } from '../lib/surface'
import { Code } from '../lib/ui'
import { AgentOffLabel, AgentStatusLabel } from './agent-status'
import { useAction } from './use-action'

interface AgentRowProps {
  agentId: AgentId
  name: string
  /** Null until main reports this agent */
  health: AgentHealth | null
  /** On the status's line, after it: a custom agent's command */
  detail?: ReactNode
  /** Buttons before the switch: a custom agent's Edit and Remove */
  actions?: ReactNode
  /** A failed action on this row, shown in the danger color */
  error?: string | null
}

/**
 * One agent in a settings list: its own icon, its name with its status under it, then Sign in,
 * Update or Try again and the on/off switch, the switches in one column. The status word carries
 * the color; what the agent said and its Details come under those two lines in the text's own
 * colors, and only a failed action here is red.
 */
export function AgentRow({ agentId, name, health, detail, actions, error }: AgentRowProps) {
  const switchId = useId()
  const [signInError, setSignInError] = useState<string | null>(null)
  const retry = useAction()
  // A disabled agent isn't checked, so whatever status it last had would mislead.
  const live = health?.enabled ? health : null
  const enabled = live !== null
  // What the agent said, unless it only says its status again ("Amp is not signed in.").
  const message =
    live && live.status !== 'ready' && live.message !== `${name} is not signed in.`
      ? live.message
      : null

  const signIn = async (id: AgentId) => {
    setSignInError(null)
    try {
      await gui.signIn(id)
    } catch (err) {
      setSignInError(readableError(err))
    }
  }

  // A failed Claude Code or Codex download downloads again; anything else checks again.
  const tryAgain = (agent: AgentHealth) =>
    void retry.run(async () => {
      if (agent.install) await gui.installAgent(agent.id)
      else gui.checkAgents(agent.id)
    })

  const toggle = (next: boolean) => {
    if (health) gui.setAgentEnabled(health.id, next)
  }

  return (
    <ListItem
      leading={<AgentIcon agentId={agentId} small />}
      quiet={!enabled}
      heading={
        <>
          <label htmlFor={switchId} className="truncate" title={name}>
            {name}
          </label>
          <AlsoKnown agentId={agentId} />
        </>
      }
      detail={
        <span className="flex min-w-0 items-center gap-2">
          {live ? <AgentStatusLabel health={live} /> : health && <AgentOffLabel />}
          {detail}
        </span>
      }
      trailing={
        <>
          {live?.signIn && live.status !== 'ready' && (
            <Button
              // Not while signing in: the browser's page may be closed, and this opens it again.
              disabled={live.status === 'checking'}
              onClick={() => void signIn(live.id)}
            >
              {live.signIn.label}
            </Button>
          )}
          {live?.status === 'too-old' && <UpdateButton health={live} action={retry} />}
          {live?.status === 'error' && live.inWsl && live.installUrl && (
            <Button
              variant="ghost"
              trailingIcon={ExternalLink}
              aria-label={`Install ${name} from its website`}
              onClick={() => void retry.run(() => gui.installAgent(live.id))}
            >
              Install
            </Button>
          )}
          {live?.status === 'error' && (
            <Button loading={retry.pending} onClick={() => tryAgain(live)}>
              Try again
            </Button>
          )}
          {actions}
          {/* The switch's name is the agent's; its track says whether it's on. */}
          <Switch
            id={switchId}
            checked={enabled}
            onCheckedChange={toggle}
            aria-label={name}
            disabled={!health}
          />
        </>
      }
    >
      {message && <p className="select-text text-pretty text-small text-muted">{message}</p>}
      {live?.status === 'too-old' && live.update && (
        <p className="select-text text-caption text-subtle">
          <Code>{live.update.command}</Code>
        </p>
      )}
      {live?.status === 'error' && live.detail && <TechnicalDetails text={live.detail} />}
      {signInError && <InlineError>{signInError}</InlineError>}
      {retry.error && <InlineError>{retry.error}</InlineError>}
      {error && <InlineError>{error}</InlineError>}
    </ListItem>
  )
}
