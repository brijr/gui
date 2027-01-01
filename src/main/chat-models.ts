import { listedRecents } from '../shared/recent-models'
import {
  type AgentChoice,
  type AgentId,
  type AgentModelList,
  type AgentSetting,
  type ChatMeta,
  FAST_MODE,
  type ModelSettings,
  type UnlistedAgent,
} from '../shared/types'
import { reportedFastMode, reportedModels } from './agent'
import { agentHealth } from './agent-status'
import { agentChoices } from './agents'
import { listOf } from './model-cache'
import { getPrefs, savedAgentSettings } from './prefs'

/** The agent's models before a session starts: its last check's list, with the user's choices. */
export function availableModels(agentId: AgentId): ModelSettings | null {
  const models = agentHealth.list().find((agent) => agent.id === agentId)?.models ?? null
  return models && withChoices(models, agentId, null)
}

/**
 * Another agent's models for the picker: its list (its check's, or the last one remembered)
 * with the user's saved provider and model applied. Null while it can't be listed.
 */
export function listedModels(agentId: AgentId): AgentModelList | null {
  const models = agentHealth.listedModels(agentId)
  if (!models) return null
  const { model, provider } = withChoices({ effort: null, fast: null, ...models }, agentId, null)
  return listOf({ model, provider })
}

/**
 * The models `agentId` lists under `provider` (null for an agent without providers): the
 * chat's own list for its agent, else the agent's listed one, or a provider's list a session
 * reported this launch. Null when not known.
 */
export function modelsUnder(
  agentId: AgentId,
  provider: string | null,
  own: { agentId: AgentId; models: ModelSettings | null } | null = null,
): AgentSetting | null {
  const lists = [own?.agentId === agentId ? own.models : null, agentHealth.listedModels(agentId)]
  for (const list of lists) {
    if (!list) continue
    if ((list.provider?.value ?? null) === provider) return list.model
  }
  if (provider === null) return null
  return reportedModels(agentId, provider)?.model ?? null
}

/**
 * What the chat's picker lists besides its own agent's models: the agents with theirs, and the
 * recent models still on offer.
 */
export function pickerFields(
  agentId: AgentId,
  models: ModelSettings | null,
): Pick<ChatMeta, 'agents' | 'unlistedAgents' | 'recentModels'> {
  const health = agentHealth.offered(agentId)
  const agents: AgentChoice[] = agentChoices(health, agentId).map((choice) =>
    choice.id === agentId ? choice : { ...choice, models: listedModels(choice.id) },
  )
  const unlistedAgents = health
    .filter(({ id }) => !agents.some((agent) => agent.id === id))
    .map(
      ({ id, name, enabled }): UnlistedAgent => ({
        id,
        name,
        note: enabled ? 'Not installed' : 'Off',
      }),
    )
  const enabled = (id: AgentId) =>
    agents.some((agent) => agent.id === id) &&
    (health.find((agent) => agent.id === id)?.enabled ?? false)
  const own = { agentId, models }
  const recentModels = listedRecents(getPrefs().recentModels, enabled, (id, provider) =>
    modelsUnder(id, provider, own),
  )
  return { agents, unlistedAgents, recentModels }
}

/** Whether `value` is one of the choices `models` lists for its setting `settingId`. */
export function offersChoice(models: ModelSettings | null, settingId: string, value: string) {
  const setting = [models?.model, models?.effort, models?.provider, models?.fast].find(
    (s) => s?.id === settingId,
  )
  return setting?.options.some((option) => option.value === value) ?? false
}

/**
 * `models` with the user's saved choices for `agentId` applied, where they still apply. A
 * saved provider other than the one `models` is on brings that provider's model list, once a
 * session of the agent has reported it; until then the provider stays as it is, with its list.
 */
export function withChoices(
  models: ModelSettings,
  agentId: AgentId,
  refused: Map<string, string> | null,
): ModelSettings {
  const saved = savedAgentSettings(agentId)
  const provider = models.provider && chosenValue(models.provider, saved, refused)
  const listed =
    (provider && provider !== models.provider?.value && reportedModels(agentId, provider)) || models
  const apply = (setting: AgentSetting) => ({
    ...setting,
    value: chosenValue(setting, saved, refused) ?? setting.value,
  })
  const model = apply(listed.model)
  return {
    model,
    effort: listed.effort && apply(listed.effort),
    provider: listed.provider,
    fast: fastModeFor(
      listed,
      model.value === listed.model.value ? listed.fast : reportedFastMode(agentId, model.value),
      saved,
      refused,
    ),
  }
}

const FAST_MODE_OFF: AgentSetting = {
  id: FAST_MODE.id,
  value: FAST_MODE.off,
  options: [
    { value: FAST_MODE.off, name: 'Off', group: null },
    { value: FAST_MODE.on, name: 'On', group: null },
  ],
}

/**
 * Fast mode on the chosen model, which the session behind `models` may not be on yet: `offered`
 * is what that model is known to have, undefined when no session has been on it. Then it's
 * shown only if it would be on, so a message never costs more without the chat saying so.
 */
export function fastModeFor(
  models: ModelSettings,
  offered: AgentSetting | null | undefined,
  saved: Record<string, string>,
  refused: Map<string, string> | null,
): AgentSetting | null {
  if (offered === null) return null
  // On or off is the session's, whichever model it's on; Gui's own guess is always off.
  const setting = models.fast ?? { ...(offered ?? FAST_MODE_OFF), value: FAST_MODE.off }
  const value = chosenValue(setting, saved, refused) ?? setting.value
  return offered || value === FAST_MODE.on ? { ...setting, value } : null
}

/** The user's saved choice for `setting`, when it's still on offer and wasn't refused. */
export function chosenValue(
  setting: AgentSetting,
  saved: Record<string, string>,
  refused: Map<string, string> | null,
) {
  const value = Object.hasOwn(saved, setting.id) ? saved[setting.id] : undefined
  if (value === undefined || refused?.get(setting.id) === value) return null
  return setting.options.some((option) => option.value === value) ? value : null
}
