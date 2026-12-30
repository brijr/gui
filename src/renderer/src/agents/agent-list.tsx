import type { AgentHealth, AgentId } from '../../../shared/types'
import { gui } from '../lib/api'
import { cn } from '../lib/cn'
import { GroupLabel } from '../lib/surface'
import { Button } from '../lib/ui'
import { AgentOffLabel, AgentStatusLabel } from '../settings/agent-status'
import { AgentNextStep, binaryLabel } from './agent-card'
import { AgentIcon } from './agent-icon'
import { AlsoKnown } from './also-known'

/**
 * The agent in use, last on the start screen, as one row like the recents': its icon, name and
 * status, and Change, which opens Settings → Agents, where the rest are. Which copy Gui runs is
 * the row's tooltip (Settings says it too). Its one next step (install, sign in, try again)
 * shows under it, except while it's ready or being checked, which its status already says.
 */
export function AgentList({ agents, agentId }: { agents: AgentHealth[]; agentId: AgentId }) {
  const health = agents.find((agent) => agent.id === agentId)
  if (!health) return null
  const ready = health.enabled && health.status === 'ready'
  const quiet = ready || (health.enabled && health.status === 'checking')
  return (
    <section aria-labelledby="agents-heading" className="flex flex-col gap-2">
      <GroupLabel id="agents-heading" as="h2">
        Agent
      </GroupLabel>
      <div className="flex flex-col gap-2">
        <div
          className="flex h-8 min-w-0 items-center gap-2"
          title={ready && health.binary ? binaryLabel(health.binary) : undefined}
        >
          <AgentIcon agentId={health.id} small />
          <span className="min-w-0 truncate">{health.name}</span>
          <AlsoKnown agentId={health.id} />
          {health.enabled ? <AgentStatusLabel health={health} /> : <AgentOffLabel />}
          <Button
            variant="ghost"
            size="sm"
            bleed="end"
            className="ml-auto shrink-0"
            onClick={() => gui.openSettings('agents')}
          >
            Change
          </Button>
        </div>
        {/* Kept mounted while hidden, so focus moves to its next control once a check ends. */}
        <div className={cn(quiet && 'hidden')}>
          <AgentNextStep name={health.name} health={health} />
        </div>
      </div>
    </section>
  )
}
