import { type ReactNode, useEffect, useLayoutEffect, useRef } from 'react'
import { THIS_COMPUTER } from '../../../shared/platform'
import type { AgentBinarySource, AgentHealth } from '../../../shared/types'
import { gui } from '../lib/api'
import { SwapLabel, useCopied } from '../lib/copied'
import { TechnicalDetails } from '../lib/disclosure'
import { InlineError } from '../lib/field'
import { Check, ExternalLink, TriangleAlert } from '../lib/icons'
import { Button, Code, Progress, Spinner } from '../lib/ui'
import { useAction } from '../settings/use-action'

interface AgentNextStepProps {
  name: string
  health: AgentHealth | null
  /**
   * Does whatever the agent needs next in place of each button's own action: the chat sets
   * up only its own agent, through `setUpChatAgent`
   */
  onSetUp?: () => Promise<void>
}

export function AgentNextStep(props: AgentNextStepProps) {
  const root = useRef<HTMLDivElement>(null)
  const hadFocus = useRef(false)
  useLayoutEffect(() => {
    const element = root.current
    return () => {
      if (!hadFocus.current) return
      queueMicrotask(() => {
        if (element?.isConnected || document.activeElement !== document.body) return
        ;(
          document.querySelector<HTMLElement>('[data-composer]') ??
          document.querySelector<HTMLElement>('button:not(:disabled)')
        )?.focus({ preventScroll: true })
      })
    }
  }, [])
  // biome-ignore lint/correctness/useExhaustiveDependencies: each next step can replace the focused control.
  useLayoutEffect(() => {
    const element = root.current
    if (!element || !hadFocus.current) return
    if (document.activeElement === document.body || document.activeElement === element) {
      ;(element.querySelector<HTMLElement>('button:not(:disabled)') ?? element).focus()
    }
  }, [props.health?.status, props.health?.enabled])
  return (
    <div
      ref={root}
      role="status"
      tabIndex={-1}
      onFocusCapture={() => {
        hadFocus.current = true
      }}
      onBlurCapture={(event) => {
        if (
          event.relatedTarget instanceof Node &&
          !event.currentTarget.contains(event.relatedTarget)
        )
          hadFocus.current = false
      }}
    >
      <AgentNextStepContent {...props} />
    </div>
  )
}

function AgentNextStepContent({ name, health, onSetUp }: AgentNextStepProps) {
  // Install and sign-in report their own failures through `health`; this catches the rest: IPC,
  // and a terminal that didn't open.
  const action = useAction()
  const { error } = action

  if (!health) {
    return (
      <Step tone="danger" text={`Gui can’t find ${name}. Pick another agent or add it back.`}>
        <Button onClick={() => gui.openSettings('agents')}>Agent settings</Button>
      </Step>
    )
  }

  if (!health.enabled) {
    return (
      <Step text={`${name} is off.`}>
        <Button onClick={() => gui.setAgentEnabled(health.id, true)}>Turn on</Button>
      </Step>
    )
  }

  const setUp = onSetUp && (() => void action.run(onSetUp))
  // Claude Code and Codex: Gui downloads the CLI. Other agents: opens their install page.
  const install = setUp ?? (() => void action.run(() => gui.installAgent(health.id)))
  // The chat may only set its own agent up, not call for a sign-in: there it has to be `setUp`.
  const signIn = setUp ?? (() => void action.run(() => gui.signIn(health.id)))
  const check = setUp ?? (() => gui.checkAgents())
  // Looks for the CLI again and checks it, never downloads: setting up would install Gui's copy
  // over a Claude Code the user just updated.
  const lookAgain = () => gui.checkAgents(health.id)
  const checkAgain = (
    <Button variant="ghost" onClick={lookAgain}>
      Check again
    </Button>
  )

  switch (health.status) {
    case 'ready':
      return <Ready binary={health.binary} />
    case 'checking':
      return <Waiting text={`Checking ${name}…`} />
    case 'signing-in':
      return (
        <div className="flex flex-col items-start gap-2">
          <Waiting text={health.message ?? 'Waiting for you to sign in…'} />
          {/* The browser's page may be closed by now: this opens it again */}
          {health.signIn && (
            <Button variant="ghost" bleed="start" onClick={signIn}>
              {health.signIn.label}
            </Button>
          )}
        </div>
      )
    case 'installing':
      return <InstallProgress name={name} progress={health.progress} />
    case 'not-installed':
      if (health.install) {
        return (
          <Step text={health.message ?? `${name} isn’t installed yet.`} error={error}>
            <Button variant="primary" onClick={install}>
              {/* They have their own: this installs a copy for Gui, and leaves theirs alone */}
              {health.install === 'update' ? `Install ${name} for Gui` : `Install ${name}`}
            </Button>
            {/* Their own CLI is too old: after they update it, this reads its version again */}
            {health.install === 'update' && checkAgain}
          </Step>
        )
      }
      return (
        <Step
          text={`${name} isn’t installed yet. Install it, then come back. Gui picks it up on its own.`}
          details={
            health.command
              ? `Gui can’t find the ${health.command} command on ${THIS_COMPUTER}.`
              : undefined
          }
          error={error}
        >
          {health.installUrl ? (
            // Opens the agent's own install page in the browser.
            <Button variant="primary" trailingIcon={ExternalLink} onClick={install}>
              Install from website
            </Button>
          ) : (
            checkAgain
          )}
        </Step>
      )
    case 'signed-out':
      return (
        <Step
          tone="warning"
          text={`Sign in to ${name} to start.`}
          note={health.message ?? undefined}
          error={error}
        >
          {health.signIn ? (
            <Button variant="primary" onClick={signIn}>
              {health.signIn.label}
            </Button>
          ) : (
            checkAgain
          )}
        </Step>
      )
    case 'too-old':
      return (
        <Step
          tone="warning"
          text={health.message ?? `${name} is too old for Gui.`}
          note={health.update && <Code>{health.update.command}</Code>}
          error={error}
        >
          <UpdateButton variant="primary" health={health} action={action} onUpdate={onSetUp} />
          {checkAgain}
        </Step>
      )
    case 'updating':
      return (
        <div className="flex flex-col items-start gap-2">
          <Waiting text={health.message ?? `Updating ${name}…`} />
          <Button variant="ghost" bleed="start" onClick={lookAgain}>
            Check again
          </Button>
        </div>
      )
    case 'error':
      if (health.inWsl && health.installUrl) {
        return (
          <Step tone="warning" text={health.message ?? ''} error={error}>
            <Button variant="primary" trailingIcon={ExternalLink} onClick={install}>
              Install from website
            </Button>
            {checkAgain}
          </Step>
        )
      }
      return (
        <Step
          tone="danger"
          text={health.message ?? `${name} isn’t working right now.`}
          error={error}
        >
          {/* `install` stays set after a failed download, so the same button retries it */}
          <Button variant="primary" onClick={health.install ? install : check}>
            Try again
          </Button>
          {health.detail && <TechnicalDetails text={health.detail} className="w-full" />}
        </Step>
      )
    default:
      return (
        <Step text={`${name} hasn’t been checked yet.`}>
          <Button onClick={check}>Check now</Button>
        </Step>
      )
  }
}

/**
 * Updates the user's own CLI, which is too old for Gui: runs its update in their terminal, or
 * copies the command where Gui can't open one (Windows). `action` shows what went wrong.
 */
export function UpdateButton({
  health,
  action,
  variant,
  onUpdate = () => gui.connectAgent(health.id),
}: {
  health: AgentHealth
  action: ReturnType<typeof useAction>
  variant?: 'primary'
  onUpdate?: () => Promise<void>
}) {
  const [copied, setCopied] = useCopied()
  const copies = health.update?.inTerminal === false
  // A terminal that didn't open is the button's failure: gone with it, as the agent is checked.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only as the button goes.
  useEffect(() => action.clear, [])
  const update = async () => {
    await onUpdate()
    if (copies) setCopied(true)
  }
  return (
    <Button variant={variant} loading={action.pending} onClick={() => void action.run(update)}>
      {copies ? (
        <SwapLabel active={copied} idle="Copy command" activeText="Copied" />
      ) : (
        `Update ${health.name}`
      )}
    </Button>
  )
}

const BINARY_SOURCES: Record<AgentBinarySource, string> = {
  yours: 'Your install',
  gui: 'Installed by Gui',
  bundled: 'Bundled (dev)',
}

/** Which CLI Gui runs for an agent: "Your install · 2.1.314" */
export function binaryLabel(binary: NonNullable<AgentHealth['binary']>) {
  return BINARY_SOURCES[binary.source] + (binary.version ? ` · ${binary.version}` : '')
}

/** Ready, and which CLI Gui runs for it when it knows (Claude Code and Codex). */
function Ready({ binary }: { binary: AgentHealth['binary'] }) {
  return (
    <div className="flex items-center gap-2">
      <p className="flex shrink-0 items-center gap-1 text-small font-medium text-success">
        <Check className="size-3" aria-hidden="true" />
        Ready
      </p>
      {binary && (
        <p className="min-w-0 select-text truncate text-caption text-subtle tabular-nums">
          {binaryLabel(binary)}
        </p>
      )}
    </div>
  )
}

const megabytes = (bytes: number) => Math.round(bytes / 1e6)

function progressText(received: number, total: number | null) {
  if (received === 0) return 'Starting download…'
  if (total === null) return `Downloading ${megabytes(received)} MB`
  // The download is done; Gui is unpacking and checking it.
  if (received >= total) return 'Finishing up…'
  return `Downloading ${megabytes(received)} of ${megabytes(total)} MB`
}

/** A download's bar and "Downloading 12 of 30 MB": an agent's, or Gui's Node.js. */
export function InstallProgress({
  name,
  progress,
}: {
  name: string
  progress: AgentHealth['progress']
}) {
  const received = progress?.received ?? 0
  const total = progress?.total ?? null
  // Indeterminate until bytes arrive, and throughout when the server didn't send a size.
  const fraction = received > 0 && total ? Math.min(received / total, 1) : null
  const text = progressText(received, total)

  return (
    <div className="flex flex-col gap-1">
      <Progress label={`Installing ${name}`} value={fraction ?? undefined} />
      <p className="text-caption text-subtle tabular-nums">{text}</p>
    </div>
  )
}

function Waiting({ text }: { text: string }) {
  return (
    <p className="flex gap-2 text-pretty text-small text-muted">
      <Spinner className="mt-0.5" />
      {text}
    </p>
  )
}

interface StepProps {
  text: string
  /** Under the text: more about why (the agent's own sign-in message), or the command to run */
  note?: ReactNode
  /** Specifics only some people want (commands, paths), behind a Details toggle */
  details?: string
  tone?: 'warning' | 'danger'
  /** A failed action, shown under its button */
  error?: string | null
  children: ReactNode
}

function Step({ text, note, details, tone, error, children }: StepProps) {
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-col gap-0.5">
        <p className="flex gap-1.5 text-pretty text-small">
          {tone && (
            <TriangleAlert
              className={
                tone === 'danger'
                  ? 'mt-px size-3.5 shrink-0 text-danger'
                  : 'mt-px size-3.5 shrink-0 text-warning'
              }
              aria-hidden="true"
            />
          )}
          <span>{text}</span>
        </p>
        {note && <p className="select-text text-pretty text-caption text-subtle">{note}</p>}
      </div>
      <div className="flex flex-wrap items-center gap-1.5">{children}</div>
      {details && <TechnicalDetails text={details} className="w-full" />}
      {error && <InlineError>{error}</InlineError>}
    </div>
  )
}
