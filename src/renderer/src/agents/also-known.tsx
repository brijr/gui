import { type AgentId, alsoKnownAs } from '../../../shared/types'

/** The name people know an agent by, quiet, beside its own: "Antigravity CLI  Gemini". */
export function AlsoKnown({ agentId }: { agentId: AgentId }) {
  const name = alsoKnownAs(agentId)
  return name && <span className="shrink-0 text-small text-subtle">{name}</span>
}
