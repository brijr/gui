import { useEffect, useId, useRef, useState } from 'react'
import {
  type AgentHealth,
  type AgentId,
  alsoKnownAs,
  CUSTOM_AGENT_PREFIX,
  type CustomAgentEntry,
  type SettingsState,
} from '../../../shared/types'
import { InstallProgress } from '../agents/agent-card'
import { AgentIcon } from '../agents/agent-icon'
import { AlsoKnown } from '../agents/also-known'
import { Button } from '../components/ui/button'
import { gui } from '../lib/api'
import { cn } from '../lib/cn'
import { Disclosure, TechnicalDetails, useReveal } from '../lib/disclosure'
import { InlineError, Select } from '../lib/field'
import { ExternalLink, Plus, TriangleAlert } from '../lib/icons'
import { PathText } from '../lib/path-text'
import { List, ListItem, ListRow } from '../lib/surface'
import { withCode } from '../lib/ui'
import { AgentRow } from './agent-row'
import { AgentStatusLabel } from './agent-status'
import { CustomAgentForm } from './custom-agent-form'
import { GroupAction, SettingsGroup } from './settings-group'
import { useAction } from './use-action'

/** While an agent installs from "Not installed", it stays there until it settles. */
const INSTALL_STEPS: readonly AgentHealth['status'][] = [
  'not-installed',
  'installing',
  'checking',
  'error',
]

export function AgentsSection({ settings }: { settings: SettingsState }) {
  const builtIn = settings.agents.filter((agent) => !agent.id.startsWith(CUSTOM_AGENT_PREFIX))
  // Agents installed from the "Not installed" list, kept in it while they install.
  const [installing, setInstalling] = useState<ReadonlySet<AgentId>>(new Set())
  const isMissing = (agent: AgentHealth) =>
    agent.status === 'not-installed' ||
    (installing.has(agent.id) && INSTALL_STEPS.includes(agent.status))
  const found = builtIn.filter((agent) => !isMissing(agent))
  const missing = builtIn.filter(isMissing)
  const checking = found.some((agent) => agent.enabled && agent.status === 'checking')

  // Once an install settles (ready, or signing in next), the agent moves to "Installed".
  const settled = builtIn
    .filter((agent) => installing.has(agent.id) && !INSTALL_STEPS.includes(agent.status))
    .map((agent) => agent.id)
    .join(' ')
  useEffect(() => {
    if (!settled) return
    const done = settled.split(' ')
    setInstalling((current) => new Set([...current].filter((id) => !done.includes(id))))
  }, [settled])

  const startedInstall = (id: AgentId) => setInstalling((current) => new Set(current).add(id))

  // Agents found but not checked yet are checked as the section opens, once each: a check
  // starts a session, which some agents keep in their own history.
  const unchecked = settings.agents
    .filter((agent) => agent.enabled && agent.status === 'unknown')
    .map((agent) => agent.id)
  const asked = useRef(new Set<AgentId>())
  useEffect(() => {
    for (const id of unchecked) {
      if (asked.current.has(id)) continue
      asked.current.add(id)
      gui.checkAgents(id)
    }
  })

  return (
    <>
      <DefaultAgent settings={settings} />

      <SettingsGroup
        heading="Installed"
        action={
          <GroupAction loading={checking} onClick={() => gui.checkAgents()}>
            Check again
          </GroupAction>
        }
      >
        <List>
          {found.length > 0 ? (
            found.map((agent) => (
              <AgentRow key={agent.id} agentId={agent.id} name={agent.name} health={agent} />
            ))
          ) : (
            <ListItem quiet heading="None of Gui’s agents are installed yet." />
          )}
        </List>
      </SettingsGroup>

      {missing.length > 0 && (
        <NotInstalledSection
          missing={missing}
          defaultOpen={found.length === 0 || installing.size > 0}
          onInstall={startedInstall}
        />
      )}

      <CustomAgents settings={settings} />
    </>
  )
}

/** With the name people know it by, where there's only text: "Antigravity CLI (Gemini)". */
function fullName({ id, name }: AgentHealth) {
  const also = alsoKnownAs(id)
  return also ? `${name} (${also})` : name
}

/**
 * The agent new windows start with, chosen from the ones switched on, and the current one
 * whatever its state. A block of its own, named by its row.
 */
function DefaultAgent({ settings }: { settings: SettingsState }) {
  const id = useId()
  const current = settings.defaultAgentId
  // Shown at once; main's answer follows (it ignores an agent it doesn't know).
  const [picked, setPicked] = useState(current)
  useEffect(() => setPicked(current), [current])
  const choices = settings.agents.filter(
    (agent) => (agent.enabled && agent.status !== 'not-installed') || agent.id === current,
  )
  return (
    <List>
      <ListItem
        heading={<label htmlFor={id}>Default agent</label>}
        detail="New windows start with this agent."
        trailing={
          <Select
            id={id}
            value={picked}
            onChange={(event) => {
              const next = event.target.value as AgentId
              setPicked(next)
              gui.setDefaultAgent(next)
            }}
          >
            {choices.map((agent) => (
              <option key={agent.id} value={agent.id}>
                {fullName(agent)}
              </option>
            ))}
          </Select>
        }
      />
    </List>
  )
}

/**
 * The agents Gui can't find, folded while others are installed: a line each, and Install at
 * its end. Open while none are, and while one installs from here.
 */
function NotInstalledSection({
  missing,
  defaultOpen,
  onInstall,
}: {
  missing: AgentHealth[]
  defaultOpen: boolean
  onInstall: (id: AgentId) => void
}) {
  const [open, setOpen] = useState(defaultOpen)
  useEffect(() => {
    if (defaultOpen) setOpen(true)
  }, [defaultOpen])
  const reveal = useReveal(open)

  return (
    <SettingsGroup
      heading={
        <Disclosure tone="label" open={open} onOpenChange={setOpen}>
          Not installed
        </Disclosure>
      }
    >
      {open && (
        <List className={reveal}>
          {missing.map((agent) => (
            <NotInstalledRow key={agent.id} agent={agent} onInstall={() => onInstall(agent.id)} />
          ))}
        </List>
      )}
    </SettingsGroup>
  )
}

/**
 * An agent Gui can't find. Claude Code and Codex: Gui downloads them here, the download's
 * progress where Install was, and a failure stays on this row. Other agents: Install opens
 * their install page in the browser, and the row says what happens next.
 */
function NotInstalledRow({ agent, onInstall }: { agent: AgentHealth; onInstall: () => void }) {
  const install = useAction()
  const [openedSite, setOpenedSite] = useState(false)
  const command = agent.command ?? agent.id
  const linkOut = !agent.install && agent.installUrl !== null
  const failed = agent.status === 'error'

  const start = () => {
    if (linkOut) setOpenedSite(true)
    else onInstall()
    void install.run(() => gui.installAgent(agent.id))
  }

  const trailing =
    agent.status === 'installing' ? (
      <div className="w-40">
        <InstallProgress name={agent.name} progress={agent.progress} />
      </div>
    ) : agent.status === 'checking' ? (
      <AgentStatusLabel health={agent} />
    ) : linkOut ? (
      <Button
        variant="ghost"
        bleed="end"
        trailingIcon={ExternalLink}
        aria-label={`Install ${agent.name} from its website`}
        onClick={start}
      >
        Install
      </Button>
    ) : agent.install ? (
      <Button
        loading={install.pending}
        aria-label={
          failed
            ? undefined
            : agent.install === 'update'
              ? `Install ${agent.name} for Gui`
              : `Install ${agent.name}`
        }
        onClick={start}
      >
        {failed ? 'Try again' : agent.install === 'update' ? 'Install for Gui' : 'Install'}
      </Button>
    ) : null

  return (
    <ListItem
      leading={<AgentIcon agentId={agent.id} small />}
      heading={
        <>
          <span className="truncate" title={agent.name}>
            {agent.name}
          </span>
          <AlsoKnown agentId={agent.id} />
        </>
      }
      trailing={trailing}
    >
      {/* Their own copy is one Gui can't use: the message says why, and what else to do. */}
      {agent.install === 'update' && agent.status === 'not-installed' && agent.message && (
        <p className="select-text text-pretty text-small text-muted">{withCode(agent.message)}</p>
      )}
      {failed && (
        <InlineError>{agent.message ?? `${agent.name} couldn’t be installed.`}</InlineError>
      )}
      {failed && agent.detail && <TechnicalDetails text={agent.detail} />}
      {openedSite && agent.status === 'not-installed' && (
        <p className="text-pretty text-small text-muted">
          {withCode(
            `Finish installing on the website. Gui looks for the \`${command}\` command and picks it up on its own.`,
          )}
        </p>
      )}
      {install.error && <InlineError>{install.error}</InlineError>}
    </ListItem>
  )
}

type Editing = { kind: 'add' } | { kind: 'edit'; name: string } | null

/**
 * Agents the user added to agents.json, folded until there's one. Each is a row like an
 * installed agent's, with Edit and Remove; adding and editing happen in the block, the form in
 * the row's place. While agents.json can't be read, its problem is the first row, and nothing
 * in it can be changed from here.
 */
function CustomAgents({ settings }: { settings: SettingsState }) {
  const { agents, customAgents, customAgentsError } = settings
  const [editing, setEditing] = useState<Editing>(null)
  const locked = customAgentsError !== null
  const adding = !locked && editing?.kind === 'add'

  const opener = useRef<HTMLElement | null>(null)
  const startAdding = () => {
    opener.current = document.activeElement as HTMLElement
    setEditing({ kind: 'add' })
  }
  const stopEditing = () => {
    setEditing(null)
    requestAnimationFrame(() => {
      const target = opener.current
      if (target?.isConnected) target.focus()
      else
        (
          document.querySelector<HTMLElement>(
            `[data-custom-agent-edit=${JSON.stringify(editing?.kind === 'edit' ? editing.name : '')}]`,
          ) ?? document.querySelector<HTMLElement>('[data-add-custom-agent]')
        )?.focus()
    })
  }

  const healthFor = (entry: CustomAgentEntry) => {
    const id = `${CUSTOM_AGENT_PREFIX}${entry.name}`
    return agents.find((agent) => agent.id === id) ?? null
  }

  const renderEntry = (entry: CustomAgentEntry) => {
    if (!locked && editing?.kind === 'edit' && editing.name === entry.name) {
      return (
        <li key={entry.name} className="p-3">
          <CustomAgentForm original={entry} onDone={stopEditing} />
        </li>
      )
    }
    return (
      <CustomAgentRow
        key={entry.name}
        entry={entry}
        health={healthFor(entry)}
        home={settings.home}
        locked={locked}
        editingOther={editing !== null}
        onEdit={() => {
          opener.current = document.activeElement as HTMLElement
          setEditing({ kind: 'edit', name: entry.name })
        }}
      />
    )
  }

  // For people bringing their own agent; open when there's something in it.
  const [open, setOpen] = useState(customAgents.length > 0 || locked)
  const reveal = useReveal(open)

  const disclosure = (
    <Disclosure tone="label" open={open} onOpenChange={setOpen}>
      Custom agents
    </Disclosure>
  )

  if (!open) return <SettingsGroup heading={disclosure} />

  return (
    <SettingsGroup
      heading={disclosure}
      // While it can't be read, the problem's own row opens it.
      action={
        !locked && (
          <GroupAction onClick={() => gui.openCustomAgentsFile()}>Edit agents.json</GroupAction>
        )
      }
      description={
        <span className={cn('block', reveal)}>For agents that use the Agent Client Protocol.</span>
      }
    >
      <List className={reveal}>
        {customAgentsError && <AgentsFileError message={customAgentsError} />}
        {customAgents.map(renderEntry)}
        {!locked &&
          (adding ? (
            <li className="p-3">
              <CustomAgentForm original={null} onDone={stopEditing} />
            </li>
          ) : (
            <li>
              <ListRow
                flush
                leading={
                  <span className="flex size-5 shrink-0 items-center justify-center">
                    <Plus className="size-3.5" aria-hidden="true" />
                  </span>
                }
                heading="Add agent"
                className="text-muted hover:text-fg disabled:opacity-50"
                disabled={editing !== null}
                data-add-custom-agent=""
                onClick={startAdding}
              />
            </li>
          ))}
      </List>
    </SettingsGroup>
  )
}

/** agents.json didn't parse: the first row of the block, its icon carrying the color. */
function AgentsFileError({ message }: { message: string }) {
  return (
    <ListItem
      leading={
        <span className="flex size-5 shrink-0 items-center justify-center">
          <TriangleAlert className="size-3.5 text-danger" aria-hidden="true" />
        </span>
      }
      heading="agents.json can’t be read"
      detail={<span className="select-text wrap-anywhere">{message}</span>}
      trailing={<Button onClick={() => gui.openCustomAgentsFile()}>Open agents.json</Button>}
    />
  )
}

interface CustomAgentRowProps {
  entry: CustomAgentEntry
  health: AgentHealth | null
  home: string
  /** agents.json can't be read: no Edit or Remove */
  locked: boolean
  /** Another row's form is open */
  editingOther: boolean
  onEdit: () => void
}

/**
 * A custom agent: an installed agent's row with its command, and Edit and Remove before the
 * switch. Remove asks in the row itself: the question where the name was, Cancel and Remove
 * where its controls were.
 */
function CustomAgentRow({
  entry,
  health,
  home,
  locked,
  editingOther,
  onEdit,
}: CustomAgentRowProps) {
  const [confirming, setConfirming] = useState(false)
  const remove = useAction()
  const cancel = useRef<HTMLButtonElement>(null)
  const id: AgentId = `${CUSTOM_AGENT_PREFIX}${entry.name}`
  const command = (
    <PathText
      path={[entry.command, ...entry.args].join(' ')}
      home={home}
      // A 16px line, as the status beside it, so the row keeps its height while it asks.
      className="select-text text-caption leading-4 text-subtle"
    />
  )

  // Focus follows the question in and back out, for someone on the keyboard.
  useEffect(() => {
    if (confirming) cancel.current?.focus()
  }, [confirming])
  const stopConfirming = () => {
    setConfirming(false)
    requestAnimationFrame(() =>
      document
        .querySelector<HTMLElement>(`[data-custom-agent-remove=${JSON.stringify(entry.name)}]`)
        ?.focus(),
    )
  }

  if (confirming) {
    return (
      <ListItem
        leading={<AgentIcon agentId={id} small />}
        heading={<span className="text-pretty">Remove {entry.name} from agents.json?</span>}
        detail={command}
        trailing={
          <>
            <Button ref={cancel} variant="ghost" disabled={remove.pending} onClick={stopConfirming}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              disabled={locked}
              loading={remove.pending}
              onClick={() => void remove.run(() => gui.deleteCustomAgent(entry.name))}
            >
              Remove
            </Button>
          </>
        }
      >
        {remove.error && <InlineError>{remove.error}</InlineError>}
      </ListItem>
    )
  }

  return (
    <AgentRow
      agentId={id}
      name={entry.name}
      health={health}
      detail={command}
      actions={
        !locked && (
          <>
            <Button
              data-custom-agent-edit={entry.name}
              variant="ghost"
              disabled={editingOther}
              onClick={onEdit}
            >
              Edit
            </Button>
            <Button
              data-custom-agent-remove={entry.name}
              variant="ghost"
              disabled={editingOther}
              onClick={() => setConfirming(true)}
            >
              Remove
            </Button>
          </>
        )
      }
    />
  )
}
