import { mkdirSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'

/** The variable each agent takes its settings folder from. Its login goes with the folder. */
const HOMES = { claude: 'CLAUDE_CONFIG_DIR', codex: 'CODEX_HOME' }

/**
 * Empty settings folders under `base` for the agents every launch starts for real, to check
 * them: with the developer's own, each start would connect to their MCP servers with their
 * logins. The agents read as signed out, as in CI. A run that sends real messages
 * (GUI_E2E_AGENT) keeps the real folders.
 */
export function agentHomes(base: string): { GUI_E2E_AGENT_ENV: string } {
  // Set even then, so a value in the caller's shell can't leak in.
  if (process.env.GUI_E2E_AGENT) return { GUI_E2E_AGENT_ENV: '' }
  const env: Record<string, string> = {}
  for (const [agent, variable] of Object.entries(HOMES)) {
    const home = join(base, 'agent-homes', agent)
    // Codex refuses a CODEX_HOME that isn't there.
    mkdirSync(home, { recursive: true })
    env[variable] = home
  }
  return { GUI_E2E_AGENT_ENV: JSON.stringify(env) }
}

/** Agents that tests give a stand-in to, by the command that says one is installed */
const INSTALLED = ['agy', 'grok', 'muse', 'opencode', 'pi']

/**
 * The PATH, with those agents found on it, as on a developer's computer. Without one, Gui holds
 * messages until it's installed, whatever its stand-in. These come last and do nothing: Gui
 * starts only an agent's stand-in, never the agent.
 */
export function agentPath(base: string) {
  const bin = join(base, 'agent-bin')
  mkdirSync(bin, { recursive: true })
  for (const command of INSTALLED)
    writeFileSync(join(bin, command), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  return [process.env.PATH, bin].filter(Boolean).join(delimiter)
}
