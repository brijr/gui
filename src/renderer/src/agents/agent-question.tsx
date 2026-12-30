import { useId, useState } from 'react'
import type { AgentHealth, AgentId } from '../../../shared/types'
import { gui } from '../lib/api'
import { cn } from '../lib/cn'
import { Check } from '../lib/icons'
import { List, ListRow } from '../lib/surface'
import { Button } from '../lib/ui'
import { AgentOffLabel, AgentStatusLabel } from '../settings/agent-status'
import { AgentNextStep } from './agent-card'
import { AgentIcon } from './agent-icon'
import { AlsoKnown } from './also-known'

/** Always there to pick, installed or not: the agents of the plans most people already pay for. */
const KNOWN: readonly AgentId[] = ['claude', 'codex', 'antigravity']
export const alwaysAsked = ({ id }: AgentHealth) => KNOWN.includes(id)
/** Nothing to say of an agent that's there: it works, or nothing's known to be wrong yet. */
const QUIET: readonly AgentHealth['status'][] = ['ready', 'unknown', 'checking']

/**
 * Asked once, on Gui's first start with several agents installed (WindowState.firstAgent): which
 * one to use. One is picked already, so opening a project without answering works. Pressing an
 * agent picks it, and what it needs next (install, sign in) shows under it. Until then only a
 * word says it needs something: the checks still running open nothing under the pointer.
 */
export function AgentQuestion({ agents, agentId }: { agents: AgentHealth[]; agentId: AgentId }) {
  const [pressed, setPressed] = useState<AgentId | null>(null)
  const headingId = useId()
  const listed = agents.filter(
    (agent) =>
      agent.id === agentId ||
      alwaysAsked(agent) ||
      (agent.enabled && agent.status !== 'not-installed'),
  )
  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-3">
      <h2 id={headingId} className="font-semibold">
        Which agent do you use?
      </h2>
      {/* Out by the rows' inset, so their icons line up with the words over them */}
      <List aria-labelledby={headingId} className="-mx-3">
        {listed.map((agent) => {
          const chosen = agent.id === agentId
          const answered = chosen && pressed === agent.id
          const quiet = agent.enabled && QUIET.includes(agent.status)
          // Once it's pressed, its check is worth waiting for.
          const says = quiet ? answered && agent.status === 'checking' : !answered
          return (
            <li key={agent.id}>
              <ListRow
                flush
                aria-current={chosen || undefined}
                leading={<AgentIcon agentId={agent.id} small />}
                heading={
                  <>
                    <span className="truncate">{agent.name}</span>
                    <AlsoKnown agentId={agent.id} />
                  </>
                }
                trailing={
                  <>
                    {says &&
                      (agent.enabled ? <AgentStatusLabel health={agent} /> : <AgentOffLabel />)}
                    {chosen && <Check className="size-3.5 shrink-0" aria-label="Your agent" />}
                  </>
                }
                onClick={() => {
                  setPressed(agent.id)
                  gui.setAgent(agent.id)
                }}
              />
              {/* Kept while it's checked, so focus moves to its next control once that ends */}
              {answered && (
                <div className={cn('px-3 pt-2 pb-3 pl-11', quiet && 'hidden')}>
                  <AgentNextStep name={agent.name} health={agent} />
                </div>
              )}
            </li>
          )
        })}
      </List>
      <Button
        variant="ghost"
        bleed="start"
        className="self-start"
        onClick={() => gui.openSettings('agents')}
      >
        Use another agent
      </Button>
    </section>
  )
}
