import type { AgentHealth } from '../../../shared/types'
import { cn } from '../lib/cn'
import { Check } from '../lib/icons'
import { Spinner } from '../lib/ui'

const LABEL = 'flex shrink-0 items-center text-small'

/**
 * An agent's status in a word or two, beside or under its name, the same on the start screen
 * and in Settings: regular weight whatever the state. Ready isn't news, so it's muted with its
 * check; only Not signed in, Update needed and Unavailable, which need the user, carry a color,
 * on the words alone. The words are the glossary's (docs/glossary.md): Ready, Not checked, Not
 * installed, Off, Unavailable. An agent Gui found but hasn't checked yet reads "Not checked"
 * (Settings checks it as it opens). An error's message is the tooltip here, and said in full where the
 * agent is shown on its own (its next step, its Settings row).
 */
export function AgentStatusLabel({ health }: { health: AgentHealth }) {
  switch (health.status) {
    case 'ready':
      return (
        <span className={cn(LABEL, 'gap-1 text-muted')}>
          <Check className="size-3" aria-hidden="true" />
          Ready
        </span>
      )
    case 'checking':
    case 'installing':
    case 'signing-in':
    case 'updating':
      return (
        <span className={cn(LABEL, 'gap-1.5 text-subtle')}>
          <Spinner />
          {health.status === 'checking'
            ? 'Checking'
            : health.status === 'installing'
              ? 'Installing'
              : health.status === 'updating'
                ? 'Updating'
                : 'Signing in'}
        </span>
      )
    case 'signed-out':
      return <span className={cn(LABEL, 'text-warning')}>Not signed in</span>
    case 'too-old':
      return <span className={cn(LABEL, 'text-warning')}>Update needed</span>
    case 'error':
      return (
        <span className={cn(LABEL, 'text-danger')} title={health.message ?? undefined}>
          Unavailable
        </span>
      )
    case 'not-installed':
      return <span className={cn(LABEL, 'text-subtle')}>Not installed</span>
    case 'unknown':
      return <span className={cn(LABEL, 'text-subtle')}>Not checked</span>
    default:
      return null
  }
}

/** An agent switched off in Settings: it isn't checked, so it has no other status. */
export function AgentOffLabel() {
  return <span className={cn(LABEL, 'text-subtle')}>Off</span>
}
