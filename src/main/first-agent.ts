import type { AgentId, FirstAgent } from '../shared/types'
import { agentHealth } from './agent-status'
import { getPrefs, setPrefs } from './prefs'

/**
 * Which agent to use, on Gui's first start. With one agent installed that's the one, whichever it
 * is, and nobody is asked. With several, the start screen asks, one of them already picked, so
 * opening a project without answering works too. It's the same setting as Settings' Default agent.
 *
 * `installed` is null until that's known. `pick`: the agent to start on instead of `current`,
 * which isn't there while another is; until it's picked nothing is said of it.
 */
export function firstAgentOf(
  installed: AgentId[] | null,
  current: AgentId,
): { state: FirstAgent; pick: AgentId | null } {
  if (!installed) return { state: 'finding', pick: null }
  const [first] = installed
  if (first === undefined) return { state: null, pick: null }
  if (!installed.includes(current)) return { state: 'finding', pick: first }
  return { state: installed.length === 1 ? 'one' : 'ask', pick: null }
}

const now = () => {
  const { agentChosen, agentId } = getPrefs()
  return agentChosen ? { state: null, pick: null } : firstAgentOf(agentHealth.installed(), agentId)
}

/** What the start screen goes by (WindowState.firstAgent). */
export const firstAgent = (): FirstAgent => now().state

/** As what's installed becomes known. The user has picked nothing yet: `agentChosen` stays. */
export function pickInstalledAgent() {
  const { pick } = now()
  if (!pick) return
  setPrefs({ agentId: pick })
  agentHealth.ensureChecked(pick)
}

/** The user picked `agentId`, on the start screen or in Settings: Gui doesn't ask again. */
export const chooseAgent = (agentId: AgentId) => setPrefs({ agentId, agentChosen: true })

/** A chat started, on the agent there was: that answers the question too. */
export function settleAgent() {
  if (!getPrefs().agentChosen) setPrefs({ agentChosen: true })
}
