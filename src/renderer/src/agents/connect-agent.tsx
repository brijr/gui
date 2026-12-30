import { useLayoutEffect, useRef, useState } from 'react'
import type { AgentHealth, AgentId } from '../../../shared/types'
import { gui } from '../lib/api'
import { readableError } from '../lib/errors'
import { InlineError } from '../lib/field'
import { ChevronRight, ExternalLink } from '../lib/icons'
import { List, ListRow } from '../lib/surface'
import { Button, Spinner } from '../lib/ui'
import { AgentNextStep } from './agent-card'
import { AgentIcon } from './agent-icon'

/**
 * The agents of the plans most people already pay for. Google's is the user's to install, from
 * Google's page.
 */
const CHOICES: readonly { id: AgentId; title: string; detail: string }[] = [
  { id: 'claude', title: 'Continue with Claude', detail: 'Uses your Claude Pro or Max plan' },
  { id: 'codex', title: 'Continue with ChatGPT', detail: 'Uses your ChatGPT plan, through Codex' },
  {
    id: 'antigravity',
    title: 'Continue with Gemini',
    detail: 'Uses your Google account, through Antigravity CLI',
  },
]

/**
 * The two agents Gui sets up with no Terminal, and checks on every launch: it downloads them, and
 * they sign in in the browser.
 */
export const setsUp = (id: AgentId) => id === 'claude' || id === 'codex'

/**
 * Whether the start screen is still finding out if an agent works (Gui checks Claude Code,
 * Codex and the one in use on launch), so it shouldn't offer to connect one yet.
 */
export function checkingAgents(agents: AgentHealth[], agentId: AgentId) {
  return agents.some(
    (agent) =>
      agent.enabled &&
      (agent.status === 'checking' ||
        (agent.status === 'unknown' && (agent.id === agentId || setsUp(agent.id)))),
  )
}

/** Not here, and only the user can get it, from its own website. */
const fromWebsite = (health: AgentHealth | null) =>
  health?.status === 'not-installed' && !health.install

const BUSY = new Set<AgentHealth['status']>(['checking', 'installing', 'signing-in'])

/**
 * No agent works yet: pick Claude or ChatGPT, and Gui downloads its agent and opens the
 * browser to sign in, as one step. Its progress shows under the choice. For Gemini it opens
 * Google's page to install it, and signs in once it's there. Everyone else picks from the full
 * list ("Use another agent").
 */
export function ConnectAgent({
  agents,
  onOtherAgents,
}: {
  agents: AgentHealth[]
  onOtherAgents: () => void
}) {
  const root = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    const element = root.current
    return () => {
      if (!element?.contains(document.activeElement)) return
      queueMicrotask(() => {
        if (document.activeElement === document.body)
          document.querySelector<HTMLElement>('button:not(:disabled)')?.focus()
      })
    }
  }, [])
  const [chosen, setChosen] = useState<AgentId | null>(null)
  const [error, setError] = useState<string | null>(null)
  const healthOf = (id: AgentId) => agents.find((agent) => agent.id === id) ?? null

  const connect = async (id: AgentId) => {
    setChosen(id)
    setError(null)
    try {
      if (healthOf(id)?.enabled === false) gui.setAgentEnabled(id, true)
      gui.setAgent(id)
      await gui.connectAgent(id)
    } catch (err) {
      setError(readableError(err))
    }
  }

  return (
    <section ref={root} aria-labelledby="connect-heading" className="flex flex-col gap-3">
      <div className="flex flex-col gap-0.5">
        <h2 id="connect-heading" className="font-semibold">
          Connect your AI
        </h2>
        <p className="text-pretty text-small text-muted">
          Gui works with the AI plan you already have. Select one: Gui sets it up, then you sign in
          with your browser.
          {fromWebsite(healthOf('antigravity')) &&
            ' For Gemini, Gui opens Google’s page, where you install it.'}
        </p>
      </div>
      {/* Out by the rows' inset, so their text lines up with the words over them */}
      <List aria-labelledby="connect-heading" className="-mx-3">
        {CHOICES.map((choice) => {
          const health = healthOf(choice.id)
          const busy = chosen === choice.id && health !== null && BUSY.has(health.status)
          // Pressed again while the browser has it, the sign-in starts over.
          const off = busy && health.status !== 'signing-in'
          return (
            <li key={choice.id}>
              <ListRow
                flush
                aria-disabled={off}
                onClick={() => {
                  if (!off) void connect(choice.id)
                }}
                leading={<AgentIcon agentId={choice.id} />}
                heading={choice.title}
                detail={choice.detail}
                trailing={
                  busy ? (
                    <Spinner />
                  ) : fromWebsite(health) ? (
                    <ExternalLink className="size-3 shrink-0 text-subtle" aria-hidden="true" />
                  ) : (
                    <ChevronRight className="size-3 shrink-0 text-subtle" aria-hidden="true" />
                  )
                }
              />
              {/* Where it's up to: downloading, waiting for the browser, or what went wrong */}
              {chosen === choice.id && health && (
                <div className="px-3 pb-3 pl-13">
                  <AgentNextStep
                    name={health.name}
                    health={health}
                    onSetUp={() => gui.connectAgent(choice.id)}
                  />
                </div>
              )}
            </li>
          )
        })}
      </List>
      {error && <InlineError>{error}</InlineError>}
      <Button variant="ghost" bleed="start" className="self-start" onClick={onOtherAgents}>
        Use another agent
      </Button>
    </section>
  )
}
