import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type AgentId, CUSTOM_AGENT_PREFIX } from '../../src/shared/types'
import { waitFor } from './env'
import type { GuiSession } from './session'

const AGENT: AgentId = `${CUSTOM_AGENT_PREFIX}Starting`

/**
 * Puts the chat on a stand-in that never answers, for a message that's cancelled while its agent
 * is still starting: it needs no login, and no prompt can reach a real agent.
 */
export async function useStartingAgent(session: GuiSession) {
  writeFileSync(
    join(session.fixture.userData, 'agents.json'),
    JSON.stringify({ Starting: { command: '/bin/sleep', args: ['600'] } }),
  )
  await session.chrome.evaluate((id) => window.gui.checkAgents(id), AGENT)
  const listed = async () => (await session.state()).agents.some((agent) => agent.id === AGENT)
  await waitFor(listed, 'the starting agent to be listed')
  await session.chrome.evaluate((id) => window.gui.setAgent(id), AGENT)
  const selected = async () => (await session.chatSnapshot()).meta.agentId === AGENT
  await waitFor(selected, 'the starting agent to be selected')
}
