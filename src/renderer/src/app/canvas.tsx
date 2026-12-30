import {
  createContext,
  Fragment,
  type MouseEvent,
  type ReactNode,
  type RefObject,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import {
  DEVICE_NAMES,
  DEVICE_NOUNS,
  type DeviceKind,
  type DeviceState,
} from '../../../shared/device'
import { fileName } from '../../../shared/file-links'
import type { StartForm } from '../../../shared/ipc'
import { IS_MAC, THIS_COMPUTER, YOUR_COMPUTER } from '../../../shared/platform'
import {
  ANSWER_AFTER_MS,
  type ConsentLine,
  type DevServerState,
  frameLabel,
  hasDevServerConfig,
  isAttachedProject,
  isAttachStartCommand,
  type NameQuestion,
  type ProjectInfo,
  type ProjectSetup,
  type ProjectTemplate,
  projectTemplates,
  type Rect,
  type SetupConsent,
  type ViewportFrame,
  type ViewportPreset,
  type WindowState,
  type WorkspaceApp,
} from '../../../shared/types'
import { InstallProgress } from '../agents/agent-card'
import { AgentList } from '../agents/agent-list'
import { ConnectAgent, checkingAgents } from '../agents/connect-agent'
import { Board } from '../board/board'
import { gui } from '../lib/api'
import { cn } from '../lib/cn'
import { CommandToCopy } from '../lib/command'
import { Disclosure, TechnicalDetails, useReveal } from '../lib/disclosure'
import { readableError } from '../lib/errors'
import { Field, InlineError, Input } from '../lib/field'
import { GitHubMark } from '../lib/github-mark'
import { GuiMark } from '../lib/gui-mark'
import {
  AppWindow,
  Archive,
  ChevronRight,
  Ellipsis,
  FolderOpen,
  FolderPlus,
  Globe,
  type IconComponent,
  Info,
  KeyRound,
  Package,
  Play,
  Shapes,
  Smartphone,
  SquareTerminal,
  TriangleAlert,
  Wrench,
  X,
} from '../lib/icons'
import { menuPoint } from '../lib/menu-point'
import { displayPath, PathText } from '../lib/path-text'
import { Banner, Card, GroupLabel, List, ListRow, Message } from '../lib/surface'
import { timeAgo } from '../lib/time'
import { Button, Code, IconButton, SegmentedControl, TIGHT_HIT_AREA } from '../lib/ui'
import { needsSignIn, useAccount } from '../lib/use-account'
import { useAction } from '../settings/use-action'
import { DeviceFrame } from './device-frame'
import { DeviceScreen } from './device-screen'
import { FixStartupButton } from './fix-startup'
import { cloneError, GitHubRepositories, matchRepository, useGitHub } from './github-repositories'
import { useMorphDrawsFrame } from './layout-morph'
import { Rulers } from './rulers'
import { appUp, crashed, stoppedOutside, turnRunning } from './server-status'
import { useStillsShown } from './sheet-stills'
import { SignIn } from './sign-in'
import { DetailPair, StartRow, StartRows } from './start-row'
import { focusAddressBar } from './toolbar'

/**
 * The preview is a native view layered over this element; we report our bounds so
 * main can position it. What we render here only shows around it, or while it's hidden.
 */
export function Canvas({ state }: { state: WindowState }) {
  const { preview } = state
  const ref = useRef<HTMLElement>(null)
  // Mid-morph the frame moves with the preview's snapshot, which draws it (layout-morph.ts).
  const morphing = useMorphDrawsFrame()
  // Under a sheet, the preview's frame stays around the preview's picture (sheet-stills.tsx).
  const pictured = useStillsShown()
  const [typing, setTyping] = useState(false)

  // biome-ignore lint/correctness/useExhaustiveDependencies: switching sides moves the canvas without resizing it.
  useEffect(() => {
    const el = ref.current
    if (!el) return
    let frame = 0
    const send = () => {
      cancelAnimationFrame(frame)
      // Gone, which the observer sees as 0 × 0. With another tab's canvas in its place that isn't
      // news: it took the next tab's page off screen until its own canvas reported. With none
      // (Gui couldn't draw this window), the page has to go, or it would cover the way out.
      if (!el.isConnected && document.querySelector('main')) return
      const rect = el.getBoundingClientRect()
      gui.setCanvasRect({ x: rect.x, y: rect.y, width: rect.width, height: rect.height })
    }
    const report = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(send)
    }
    // Laid out anew (the drawer's edge dragged, a banner): sent in the frame that draws it, so
    // the preview over it moves with the chrome around it rather than a frame behind.
    const observer = new ResizeObserver(send)
    observer.observe(el)
    window.addEventListener('resize', report)
    report()
    return () => {
      // The observer may not live to see it go.
      if (!el.isConnected) send()
      cancelAnimationFrame(frame)
      observer.disconnect()
      window.removeEventListener('resize', report)
    }
  }, [state.sidebarSide])

  // A canvas: its board, or with a frame open, the frame live in the preview over this.
  if (state.board)
    return (
      <main ref={ref} className="relative min-h-0 flex-1 overflow-hidden bg-canvas">
        {preview.frame && preview.visible && !(sheetOver(state) && !pictured) && !morphing && (
          <ViewportEdge
            frame={preview.frame}
            presets={state.viewportPresets}
            agentActive={preview.agent !== null}
            agentViewport={preview.agentViewport}
          />
        )}
        {state.board.open ? (
          preview.error && (
            <MessageColumn>
              <SetupCard
                icon={TriangleAlert}
                tone="danger"
                heading="This frame didn’t load"
                detail={<span className="select-text">{preview.error.message}</span>}
                note={preview.error.detail}
              />
            </MessageColumn>
          )
        ) : (
          <Board key={state.board.id} board={state.board} working={turnRunning(state)} />
        )}
      </main>
    )

  // Gui's question about an address has the canvas to itself: main hides the page meanwhile.
  const asking = state.nameQuestion !== null
  const still = asking ? null : preview.still

  return (
    <main ref={ref} className="relative min-h-0 flex-1 overflow-hidden bg-canvas">
      {/* Main hides the preview under a sheet: its frame stays around its picture there, and
          goes with the preview when it has none. */}
      {preview.frame &&
        preview.visible &&
        !asking &&
        !(sheetOver(state) && !pictured) &&
        !morphing && (
          <ViewportEdge
            frame={preview.frame}
            presets={state.viewportPresets}
            agentActive={preview.agent !== null}
            agentViewport={preview.agentViewport}
          />
        )}
      {still && !preview.visible && <Still src={still} frame={preview.frame} />}
      <OverStill value={!!still && !preview.visible}>
        {/* Without a project the column has the window to itself, clear of its title bar. */}
        <MessageColumn roomy={!state.project}>
          <OnTyping value={setTyping}>
            <CanvasMessage state={state} typing={typing} />
          </OnTyping>
        </MessageColumn>
      </OverStill>
      {/* Over the message's scroller, which fills the canvas, as the rulers are. */}
      {appUp(state) && !asking && preview.device.status === 'running' && preview.deviceSession && (
        <DeviceScreen
          key={preview.deviceSession}
          device={preview.device}
          kind={preview.target === 'android' ? 'android' : 'iphone'}
          session={preview.deviceSession}
          selecting={preview.selecting}
          agentActive={preview.agent !== null}
          picks={preview.phonePicks}
          views={!!state.project?.expo}
        />
      )}
      {/* Main sends them only while the
          app's page is on screen and at rest. */}
      {!asking && <Rulers />}
    </main>
  )
}

/**
 * A fixed viewport's frame around the preview, which is the device's screen, named: "Laptop ·
 * 1440 × 900" (a canvas frame's own size: "1080 × 1080"), with the scale when it's drawn smaller.
 */
/** A sheet of the chrome is open: main hides the preview and the chat under it (pictured). */
const sheetOver = (state: WindowState) =>
  state.shortcutsOpen ||
  state.viewportSheetOpen ||
  state.speechSheet !== null ||
  state.comparison !== null

function intersectRect(a: Rect, b: Rect): Rect {
  const x = Math.max(a.x, b.x)
  const y = Math.max(a.y, b.y)
  const right = Math.min(a.x + a.width, b.x + b.width)
  const bottom = Math.min(a.y + a.height, b.y + b.height)
  return { x, y, width: Math.max(0, right - x), height: Math.max(0, bottom - y) }
}

function ViewportEdge({
  frame,
  presets,
  agentActive = false,
  agentViewport = false,
}: {
  frame: ViewportFrame
  presets: readonly ViewportPreset[]
  agentActive?: boolean
  agentViewport?: boolean
}) {
  // Follow live camera pan/zoom updates on a lightweight channel so panning a device frame
  // does not push a full WindowState or re-render the rest of the chrome.
  const [override, setOverride] = useState<{ base: ViewportFrame; live: ViewportFrame } | null>(
    null,
  )
  useEffect(() => gui.onPreviewFrame((live) => setOverride({ base: frame, live })), [frame])
  const shown = override && override.base === frame ? override.live : frame
  // Clipped to the preview's area (less the rulers): zoomed in, the frame is larger than the
  // canvas, and the chrome around it (toolbar, chat, drawer) stays clear of it.
  const { clip, rect, label } = shown
  const inset = (box: Rect): Rect => ({
    x: box.x - clip.x,
    y: box.y - clip.y,
    width: box.width,
    height: box.height,
  })
  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute overflow-hidden"
      style={{ left: clip.x, top: clip.y, width: clip.width, height: clip.height }}
    >
      <DeviceFrame
        rect={inset(rect)}
        label={inset(label)}
        {...frameLabel(shown.viewport, shown.scale, presets, shown.zoomed)}
        agentActive={agentActive}
        agentViewport={agentViewport}
      />
    </div>
  )
}

/**
 * The page of an app whose server stopped, where it was, dimmed: it no longer updates, and
 * the card over it says so (main's `stillPreview`). As wide as the page was and from its top
 * left, at the scale it was taken: in a canvas taller than it was then (the drawer closed since)
 * it fades out where it ends, and a shorter one cuts off its bottom, rather than blowing it up.
 */
function Still({ src, frame }: { src: string; frame: ViewportFrame | null }) {
  const rect = frame ? intersectRect(frame.rect, frame.clip) : undefined
  return (
    <div
      className={cn('pointer-events-none absolute [container-type:size]', !rect && 'inset-0')}
      style={rect && { left: rect.x, top: rect.y, width: rect.width, height: rect.height }}
    >
      <img
        src={src}
        alt=""
        aria-hidden="true"
        draggable={false}
        data-preview-still=""
        className="fade-short max-h-full w-full animate-fade-in select-none object-cover object-top-left opacity-30 grayscale motion-reduce:animate-row-fade"
      />
    </div>
  )
}

/** The canvas shows the stopped app's picture (Still): a message over it keeps its card. */
const OverStill = createContext(false)

/** Told while a start command is being typed (StartCommandForm). */
const OnTyping = createContext<(typing: boolean) => void>(() => undefined)

/**
 * Where a message on the canvas stands: the middle of it while it fits, its text still starting
 * at the left, and scrolling from the top in a short window, fading at the edge where there's
 * more. `roomy`: the start screen's, sign-in's and an outside agent's question, alone in the
 * window, kept clear of its title bar above and as far from the bottom. With no message (the app
 * is on screen) it has no fade, which would be painted again at every size of a window resized.
 */
function MessageColumn({ roomy = false, children }: { roomy?: boolean; children: ReactNode }) {
  return (
    <div
      className={cn(
        'absolute inset-0 flex flex-col overflow-y-auto scroll-centered scroll-fade has-[>:empty]:mask-none',
        roomy ? 'px-8 py-20' : 'p-8',
      )}
    >
      <div className="m-auto flex w-full justify-center">{children}</div>
    </div>
  )
}

const CHEVRON = <ChevronRight className="size-3 shrink-0 text-subtle" aria-hidden="true" />

/**
 * Everything between opening a project and seeing its preview: picking the app,
 * installing, starting, and what went wrong. One card, one next step.
 */
function CanvasMessage({ state, typing }: { state: WindowState; typing: boolean }) {
  const { project, devServer, preview, setup } = state
  // An app found running, or gone, would take the card away under a start command being typed.
  const [running, setRunning] = useState(devServer.alreadyRunning)
  const waits = typing && devServer.status === 'idle'
  if (!waits && running !== devServer.alreadyRunning) setRunning(devServer.alreadyRunning)
  // The drawer shows the dev server's output.
  const logsOpen = state.drawer.open && state.drawer.tab === 'server'
  // The project, by its root, whose address is being entered: AddressCard has the canvas, until the
  // app is on its way, whoever started it.
  const [entering, setEntering] = useState<string | null>(null)
  const enterButton = useRef<HTMLButtonElement>(null)
  const addressing =
    entering !== null &&
    entering === project?.root &&
    devServer.status === 'idle' &&
    !isAttachedProject(project)
  if (entering !== null && !addressing) setEntering(null)

  if (!project) return <EmptyState state={state} />

  // Ahead of all else, and in the page's place.
  const question = state.nameQuestion
  if (question) return <NameCard key={question.id} question={question} project={project} />

  // With the app up, a phone has the canvas: its screen, or the card until there is one.
  if (preview.target !== 'web' && appUp(state)) {
    return <PhoneCard kind={preview.target} device={preview.device} />
  }

  if (state.remote) {
    if (preview.error) {
      return (
        <SetupCard
          icon={TriangleAlert}
          tone="danger"
          heading="Remote preview couldn’t load"
          detail={preview.error.message}
          note={preview.error.detail}
          actions={
            <Button variant="primary" onClick={() => gui.reload()}>
              Try again
            </Button>
          }
        />
      )
    }
    if (!preview.visible) {
      return <SetupCard icon="loading" heading="Loading remote preview…" />
    }
    return null
  }

  const enter = (
    <Button ref={enterButton} onClick={() => setEntering(project.root)}>
      {ENTER_ADDRESS}
    </Button>
  )
  if (addressing) {
    return (
      <AddressCard
        project={project}
        // Nobody agreed to the folder yet, or Gui hasn't looked, as with several apps in it.
        trusting={Boolean(setup?.consent || setup?.apps)}
        onDone={() => setEntering(null)}
        onBack={() => {
          setEntering(null)
          requestAnimationFrame(() => enterButton.current?.focus())
        }}
      />
    )
  }

  if (setup?.apps) return <AppChooser apps={setup.apps} enter={enter} />

  if (setup?.node) return <NodeCard node={setup.node} />

  // Offered alongside whatever else the card says; the app may run without it.
  const env = setup?.env ?? null

  if (setup?.consent) {
    // Not for one Gui has started before, nor with a command of the user's own.
    const first = !setup.consent.changed && !project.custom
    return (
      <ConsentCard
        consent={setup.consent}
        name={project.name}
        env={env}
        enter={first ? enter : undefined}
      />
    )
  }

  if (setup?.wsl) return <WslCard wsl={setup.wsl} project={project} env={env} />

  if (setup?.dependencies === 'installing') {
    return (
      <SetupCard
        icon="loading"
        heading="Installing dependencies…"
        detail="This can take a few minutes."
        actions={<LogsToggle open={logsOpen} bleed="start" />}
        env={env}
      />
    )
  }

  if (setup?.dependencies === 'failed') {
    return (
      <SetupCard
        icon={TriangleAlert}
        tone="danger"
        heading="Couldn’t install dependencies"
        detail={<Cause line={devServer.errorLine || devServer.lastLine} />}
        actions={
          <>
            <FixStartupButton agentId={state.agentId} />
            <Button onClick={() => gui.installDependencies()}>Try again</Button>
            <LogsToggle open={logsOpen} />
          </>
        }
        env={env}
      />
    )
  }

  if (running) return <RunningCard running={running} project={project} env={env} />

  // Ahead of a load error: with its server gone the page can't load, and starting it is the fix.
  if (devServer.status === 'exited') {
    const failed = crashed(state)
    return (
      <SetupCard
        icon={failed ? TriangleAlert : Info}
        tone={failed ? 'danger' : 'neutral'}
        heading="Your app stopped"
        // Said once as it appears; with the page still on screen, the bar under it says it.
        role={preview.visible ? undefined : failed ? 'alert' : 'status'}
        detail={
          failed ? (
            <Cause
              line={devServer.errorLine}
              fallback={
                devServer.exitCode === 0
                  ? 'It quit before your app came up.'
                  : 'It quit with an error.'
              }
            />
          ) : stoppedOutside(state) ? (
            'Something outside Gui stopped it.'
          ) : (
            'It quit on its own, without an error. Restart it to see your changes.'
          )
        }
        actions={
          failed ? (
            <>
              <FixStartupButton agentId={state.agentId} />
              <Button onClick={() => gui.restartDevServer()}>Restart</Button>
              <LogsToggle open={logsOpen} />
            </>
          ) : (
            <>
              <Button variant="primary" onClick={() => gui.restartDevServer()}>
                Restart
              </Button>
              <LogsToggle open={logsOpen} />
            </>
          )
        }
        env={env}
        start={project}
      />
    )
  }

  // A server the user runs has output here only from its log file.
  const connected = isAttachedProject(project) ? project.custom : null
  const hasLogs = !connected || connected.logFile !== null

  if (preview.error) {
    return (
      <SetupCard
        icon={TriangleAlert}
        tone="danger"
        heading="Your app couldn’t load"
        detail={preview.error.message}
        note={preview.error.detail}
        actions={
          <>
            <Button variant="primary" onClick={() => gui.reload()}>
              Try again
            </Button>
            <FixStartupButton agentId={state.agentId} variant="secondary" />
            {hasLogs && <LogsToggle open={logsOpen} />}
          </>
        }
        env={env}
        start={project}
      />
    )
  }

  // The app shown from outside Gui ("Show it") went away: it may come back, or start here.
  if (!connected && devServer.attached && devServer.status === 'starting') {
    return (
      <SetupCard
        icon="loading"
        heading="Waiting for your app…"
        detail={
          // Why it doesn't count at the moment, when there's more to it than no answer.
          devServer.errorLine || (
            <span>
              Gui shows it again once it answers at <span className={ADDRESS}>{devServer.url}</span>
            </span>
          )
        }
        actions={
          <Button onClick={() => gui.restartDevServer()}>
            {hasDevServerConfig(project) ? 'Start it here' : 'Disconnect'}
          </Button>
        }
      />
    )
  }

  if (connected && devServer.status === 'starting') {
    return (
      <SetupCard
        icon="loading"
        heading="Waiting for your app…"
        detail={
          devServer.errorLine || (
            <span>
              Gui shows it once it answers at <span className={ADDRESS}>{connected.url}</span>
            </span>
          )
        }
        start={project}
        actions={(change) => (
          <>
            <Button {...change} variant="ghost" bleed="start">
              Change
            </Button>
            {hasLogs && <LogsToggle open={logsOpen} />}
          </>
        )}
      />
    )
  }

  if (connected && devServer.status === 'idle' && !preview.visible) {
    return (
      <SetupCard
        icon={Info}
        heading="Disconnected"
        detail={<span className={ADDRESS}>{connected.url}</span>}
        start={project}
        actions={(change) => (
          <>
            <Button variant="primary" onClick={() => gui.startDevServer()}>
              Connect
            </Button>
            <Button {...change} variant="ghost">
              Change
            </Button>
          </>
        )}
      />
    )
  }

  if (devServer.status === 'starting' && devServer.slow) {
    return (
      <SetupCard
        icon="loading"
        heading="Your app is taking a while to start"
        detail="Gui is waiting for your app’s address. If it’s already running, enter it."
        note={devServer.lastLine}
        actions={
          <>
            <FixStartupButton agentId={state.agentId} variant="secondary" />
            <LogsToggle open={logsOpen} />
            <Button variant="ghost" onClick={() => focusAddressBar()}>
              {ENTER_ADDRESS}
            </Button>
          </>
        }
        env={env}
        start={project}
      />
    )
  }

  if (devServer.status === 'starting' || (devServer.status === 'running' && !preview.visible)) {
    return (
      <SetupCard
        icon="loading"
        heading={devServer.status === 'starting' ? 'Starting your app…' : 'Loading your app…'}
        actions={<LogsToggle open={logsOpen} bleed="start" />}
        env={env}
      />
    )
  }

  // An unreadable package.json is why nothing runs even after an app was shown: there's no
  // command left for "Start dev server" to run.
  const unread = project.unreadablePackageJson && !preview.visible
  if (!hasDevServerConfig(project) && !project.staticSite && (!preview.url || unread)) {
    if (project.offer)
      return <OfferCard project={project} command={project.offer} env={env} enter={enter} />
    // A `start` that serves a production build (`next start`) needs a build, and doesn't
    // update as the agent edits: Gui passed it over, and says so.
    const production = project.productionScript
    return (
      <SetupCard
        icon={Info}
        heading={
          production
            ? 'Your app has no dev script'
            : project.unreadablePackageJson
              ? 'Gui couldn’t read package.json'
              : 'Start building your app'
        }
        detail={
          production
            ? `Its “${production}” script runs a production build, which doesn’t update as you edit. Ask your agent to add a “dev” script, or set a dev server command.`
            : project.unreadablePackageJson
              ? 'Look for a merge conflict or a stray comma, or ask your agent to fix it. Gui will preview your app when it’s fixed.'
              : 'Describe your app in chat. Gui will preview it when it’s ready.'
        }
        actions={
          <>
            <Button variant="primary" onClick={() => gui.expandChat()}>
              Open chat
            </Button>
            {enter}
          </>
        }
        start={project}
      />
    )
  }

  // Not installed yet and not running; a project still to agree to shows ConsentCard instead.
  if (setup?.dependencies === 'missing' && devServer.status === 'idle') {
    return (
      <SetupCard
        icon={Package}
        heading={`Install and start ${project.name}`}
        detail="This runs the project’s install and dev scripts."
        actions={
          <Button variant="primary" onClick={() => gui.installDependencies()}>
            Install and start
          </Button>
        }
        env={env}
      />
    )
  }

  if (devServer.status === 'idle' && !preview.visible) {
    return (
      <SetupCard
        icon={Play}
        heading="Your app isn’t running"
        actions={
          <Button variant="primary" onClick={() => gui.startDevServer()}>
            Start dev server
          </Button>
        }
        env={env}
        start={project}
      />
    )
  }

  return null
}

/**
 * An app that Gui doesn't start by itself, but knows the command for (main/start-offer.ts): all
 * of it is there to read, and pressing sets it as the project's start command, as if typed.
 */
function OfferCard({
  project,
  command,
  env,
  enter,
}: {
  project: ProjectInfo
  command: string
  env: EnvSetup | null
  /** The button for an app the user starts themselves */
  enter: ReactNode
}) {
  const start = useAction()
  return (
    <SetupCard
      icon={Play}
      heading="Your app isn’t running"
      detail={
        <span className={ADDRESS}>
          {/* It breaks between its words only: `--port` cut after `--` reads as another option. */}
          {command.split(' ').map((word, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: one command's words, in their order
            <Fragment key={index}>
              {index > 0 && ' '}
              <span className="whitespace-nowrap">{word}</span>
            </Fragment>
          ))}
        </span>
      }
      actions={(change) => (
        <>
          <Button
            variant="primary"
            loading={start.pending}
            onClick={() => void start.run(() => gui.setStartCommand({ command, mode: 'spawn' }))}
          >
            Start dev server
          </Button>
          {enter}
          <Button {...change} variant="ghost">
            Change
          </Button>
        </>
      )}
      env={env}
      start={{ ...project, devCommand: command }}
    >
      {start.error && <InlineError>{start.error}</InlineError>}
    </SetupCard>
  )
}

/** The phone on its way, or why it isn't there. */
function PhoneCard({ kind, device }: { kind: DeviceKind; device: DeviceState }) {
  const name = DEVICE_NAMES[kind]
  if (device.status === 'running') return null
  if (device.status !== 'needs_setup' && device.status !== 'failed') {
    const starting = device.status === 'starting' ? device : null
    const heading = starting?.doing ?? `Starting ${starting?.name ?? name}…`
    return <SetupCard icon="loading" heading={heading} role="status" />
  }
  const failed = device.status === 'failed'
  return (
    <SetupCard
      icon={failed ? TriangleAlert : Smartphone}
      tone={failed ? 'danger' : 'neutral'}
      heading={failed ? `Couldn’t show the ${DEVICE_NOUNS[kind]}` : `${name} needs setting up`}
      role={failed ? 'alert' : 'status'}
      detail={device.message}
      actions={
        <>
          <Button variant="primary" onClick={() => gui.setPreviewTarget(kind)}>
            Try again
          </Button>
          <Button variant="ghost" onClick={() => gui.setPreviewTarget('web')}>
            Show the web page
          </Button>
        </>
      }
    />
  )
}

/**
 * Nothing of the project runs until the user agrees here: its button is the agreement, to
 * running its scripts and to the agent working in it (main/tab.ts `confirmScripts`). What
 * runs is one click away, as main cleaned it up; the id sent back is what the card showed.
 */
function ConsentCard({
  consent,
  name,
  env,
  enter,
}: {
  consent: SetupConsent
  name: string
  env: EnvSetup | null
  /** The button for an app the user starts themselves, next to Gui's own Start */
  enter?: ReactNode
}) {
  const agree = () => gui.agreeToStart(consent.id)
  if (consent.action === 'trust') {
    return (
      <SetupCard
        icon={KeyRound}
        heading={`Let your agent work in ${name}`}
        detail={`Your agent loads the project’s own settings, which can run commands on ${YOUR_COMPUTER}. Only continue with projects you trust.`}
        actions={
          <Button variant="primary" onClick={agree}>
            Continue
          </Button>
        }
        env={env}
      />
    )
  }
  const install = consent.action === 'install'
  return (
    <SetupCard
      icon={consent.changed ? Info : install ? Package : Play}
      heading={
        consent.changed
          ? `${name}’s scripts changed`
          : install
            ? `Install and start ${name}`
            : `Start ${name}`
      }
      detail={
        consent.changed
          ? 'Look over what changed before you start it.'
          : install
            ? 'This runs the project’s install and dev scripts.'
            : 'This runs the project’s dev script.'
      }
      whatRuns={consent.details}
      actions={
        <>
          <Button variant="primary" onClick={agree}>
            {install ? 'Install and start' : 'Start dev server'}
          </Button>
          {enter}
        </>
      }
      env={env}
    />
  )
}

/**
 * An address on this computer, or in a virtual machine on it, by a name of its own such as
 * myapp.test (or by the machine's number): only the user knows whether it's their app, and this
 * card is the place to say so (main/project-names.ts), unless they typed it as theirs (AddressCard).
 * What's sent back is the question it showed, and it counts only once the card has been on screen
 * for a moment: a click meant for what was there before isn't an answer. Main sees to that; so does
 * the card, by when the click was made, as main may be too busy to hear of it before that's over.
 */
function NameCard({ question, project }: { question: NameQuestion; project: ProjectInfo }) {
  const { id, name, url, vm, no, seen } = question
  // The address came with how the app starts, so another can be set there; not one that was typed.
  const fromStart = no === 'skip' || (isAttachedProject(project) && project.custom.url === url)
  const onScreen = useRef(Number.POSITIVE_INFINITY)
  // biome-ignore lint/correctness/useExhaustiveDependencies: `seen` starts it over
  useEffect(() => {
    let frame = 0
    // The second frame begins after the first has been drawn; neither comes in a hidden window.
    const drawn = () => {
      cancelAnimationFrame(frame)
      onScreen.current = Number.POSITIVE_INFINITY
      if (document.hidden) return
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => {
          onScreen.current = performance.now()
          gui.nameCardShown(id)
        })
      })
    }
    drawn()
    document.addEventListener('visibilitychange', drawn)
    return () => {
      cancelAnimationFrame(frame)
      document.removeEventListener('visibilitychange', drawn)
    }
  }, [id, seen])
  const answer = (own: boolean) => (event: MouseEvent) => {
    if (event.timeStamp - onScreen.current >= ANSWER_AFTER_MS) gui.answerName(id, name, own)
  }
  return (
    <SetupCard
      icon={Globe}
      heading={`Is ${name} your own app?`}
      detail={
        <span>
          <span className={ADDRESS}>{url}</span> leads to{' '}
          {vm && 'a virtual machine or container on '}
          {THIS_COMPUTER}. If it’s your app, you can use Design mode on it, and your agent can see
          and use it. Gui remembers your answer for {project.name}.
        </span>
      }
      actions={
        <>
          <Button variant="primary" onClick={answer(true)}>
            Yes, it’s mine
          </Button>
          <Button onClick={answer(false)}>
            {no === 'website' ? 'No, open it as a website' : 'No, don’t use it'}
          </Button>
        </>
      }
      start={fromStart ? project : undefined}
    />
  )
}

/**
 * The app didn't start because it already runs, outside Gui (main/running-app.ts): it's a click
 * away as it is. Stopping it is offered only when it's sure to be this project's.
 */
function RunningCard({
  running,
  project,
  env,
}: {
  running: NonNullable<DevServerState['alreadyRunning']>
  project: ProjectInfo
  env: EnvSetup | null
}) {
  const stop = useAction()
  return (
    <SetupCard
      icon={Info}
      heading="Your app is already running"
      role="status"
      detail={
        <span>
          It was started outside Gui, at <span className={ADDRESS}>{running.url}</span>
        </span>
      }
      actions={
        <>
          <Button variant="primary" onClick={() => gui.showRunningApp()}>
            Show it
          </Button>
          {running.canStop && (
            <Button
              loading={stop.pending}
              onClick={() => void stop.run(() => gui.replaceRunningApp())}
            >
              Stop it and start here
            </Button>
          )}
        </>
      }
      env={env}
      // Found with nothing to start: a command can still be set, as without it.
      start={hasDevServerConfig(project) ? undefined : project}
    >
      {stop.error && <InlineError>{stop.error}</InlineError>}
    </SetupCard>
  )
}

/**
 * A project inside WSL (main/wsl.ts), where Gui starts nothing: the user runs this one command
 * there, then Gui connects to the app like to any that already runs.
 */
function WslCard({
  wsl,
  project,
  env,
}: {
  wsl: NonNullable<ProjectSetup['wsl']>
  project: ProjectInfo
  env: EnvSetup | null
}) {
  return (
    <SetupCard
      icon={SquareTerminal}
      heading="Start your app in WSL"
      detail={
        <>
          <p>
            This project is inside WSL, and Gui can’t start apps there yet. Run this in your{' '}
            {wsl.distro} terminal, then connect Gui to the address it prints.
          </p>
          {/* With the words, not under the button: running it comes first */}
          <div className="pt-2 text-fg">
            <CommandToCopy
              command={wsl.command}
              label="Copy the command"
              onCopy={() => gui.copyWslCommand()}
            />
          </div>
        </>
      }
      actions={(change) => (
        <Button {...change} variant="primary">
          Connect
        </Button>
      )}
      env={env}
      start={project}
      running
    />
  )
}

/**
 * The project needs Node.js and the Mac has none, or only one older than the project needs
 * (`node.newer`, downloaded without asking): Gui downloads its own, then installs and starts
 * the project as usual. Nothing outside Gui changes.
 */
function NodeCard({ node }: { node: NonNullable<ProjectSetup['node']> }) {
  if (node.status === 'installing' || node.status === 'ready') {
    return (
      <SetupCard
        icon="loading"
        heading="Setting up Node.js…"
        detail="Your app starts as soon as it’s ready."
      >
        <InstallProgress name="Node.js" progress={node.progress} />
      </SetupCard>
    )
  }
  if (node.status === 'failed' && node.newer) {
    const { needs, has } = node.newer
    return (
      <SetupCard
        icon={TriangleAlert}
        tone="danger"
        heading="Your app needs a newer Node.js"
        detail={`It needs Node.js ${needs} or newer, and ${THIS_COMPUTER} has ${has}. Gui couldn’t download its own. Try again, or install a newer Node.js from nodejs.org.`}
        note={node.error ?? undefined}
        actions={
          <Button variant="primary" onClick={() => gui.installNode()}>
            Try again
          </Button>
        }
      />
    )
  }
  if (node.status === 'failed') {
    return (
      <SetupCard
        icon={TriangleAlert}
        tone="danger"
        heading="Couldn’t set up Node.js"
        detail={node.error ?? 'The download stopped with an error.'}
        note="You can also install Node.js yourself from nodejs.org. Gui uses yours when it finds it."
        actions={
          <Button variant="primary" onClick={() => gui.installNode()}>
            Try again
          </Button>
        }
      />
    )
  }
  return (
    <SetupCard
      icon={Package}
      heading="Your app needs Node.js"
      detail="Gui runs your app with Node.js, and your agent uses it to build. Gui can set it up for you: a one-time download of about 30 MB that stays inside Gui."
      actions={
        <Button variant="primary" onClick={() => gui.installNode()}>
          Set up Node.js
        </Button>
      }
    />
  )
}

/**
 * What went wrong, as the output said it ("Error: Cannot find module './config'"): main picks
 * the line that reads like the cause (`DevServerState.errorLine`). Selectable, to search for.
 */
function Cause({ line, fallback }: { line: string; fallback?: string }) {
  if (!line) return fallback ?? null
  return <span className="block select-text break-words font-mono text-small">{line}</span>
}

/** The button for an app that already runs somewhere, wherever it shows. */
const ENTER_ADDRESS = 'Enter address'

/** An address or a folder said in a message: whole, in mono, selectable to copy. */
const ADDRESS = 'select-text font-mono text-small text-fg wrap-anywhere'

/** What a button that opens the start command's form takes; the form gives focus back to it. */
interface ChangeButton {
  ref: RefObject<HTMLButtonElement | null>
  onClick: () => void
}

interface SetupCardProps {
  icon: IconComponent | 'loading'
  tone?: 'neutral' | 'danger'
  heading: string
  /** Plain explanation */
  detail?: ReactNode
  /**
   * The specifics (the last output line, an error's own words), behind a Details toggle for
   * people who want them: only what isn't on screen already
   */
  note?: string
  /** What agreeing runs (main/tab.ts `confirmScripts`), behind its own toggle */
  whatRuns?: ConsentLine[]
  /** A function gets what its own button needs to change `start`, which then has no line */
  actions?: ReactNode | ((change: ChangeButton) => ReactNode)
  /** What there is to choose from, as a List under the message */
  children?: ReactNode
  /** The env file to offer, as a line of its own */
  env?: EnvSetup | null
  /** The project whose start command to show, with a way to change it, as a line of its own */
  start?: ProjectInfo
  /** Changing it opens on the address of an app the user starts themselves */
  running?: boolean
  /** Announces the message as the card appears (`Message`'s role) */
  role?: 'status' | 'alert'
}

/**
 * A canvas state: the shared Message, then what there is to choose or set up (apps, the env
 * file, the start command), then the technical details. It stands on its own on the empty
 * canvas, and keeps a card only over the stopped app's picture (OverStill). While the start
 * command is being changed, that form's buttons take the message's place: one thing to press.
 */
function SetupCard({
  icon,
  tone,
  heading,
  detail,
  note,
  whatRuns,
  actions,
  children,
  env,
  start,
  running = false,
  role,
}: SetupCardProps) {
  const [editing, setEditing] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const change = { ref: trigger, onClick: () => setEditing(true) }
  const inActions = typeof actions === 'function'
  const content = (
    <>
      <Message
        icon={icon}
        tone={tone}
        heading={heading}
        actions={editing && start ? undefined : inActions ? actions(change) : actions}
        role={role}
      >
        {detail}
      </Message>
      {children}
      <SetupLines
        env={env ?? null}
        start={start ?? null}
        running={running}
        line={!inActions}
        change={change}
        editing={editing}
        onDone={() => {
          setEditing(false)
          requestAnimationFrame(() => trigger.current?.focus())
        }}
      />
      {whatRuns && <WhatRuns lines={whatRuns} />}
      {note && <TechnicalDetails text={note} />}
    </>
  )
  const column = 'flex w-full max-w-sm flex-col gap-4'
  if (useContext(OverStill)) {
    return (
      <Card padding="canvas" className={column}>
        {content}
      </Card>
    )
  }
  // What opens and changes under a message mustn't move it: with any, the whole column.
  const lines = children || env || start || whatRuns || note
  // On its own, it has only its words to look like the middle with: as wide as they are, or
  // while something's on its way, narrow and fixed, since they change in place.
  const alone = icon === 'loading' ? 'w-48' : 'w-fit'
  return <div className={cn(column, !lines && alone)}>{content}</div>
}

/**
 * What agreeing to start a project runs, one click away: Gui's sentences as text, and the
 * project's scripts they lead to in mono. Main says which is which (`ConsentLine`), so a script
 * worded like one of Gui's sentences still shows as the script it is.
 */
function WhatRuns({ lines }: { lines: ConsentLine[] }) {
  const [open, setOpen] = useState(false)
  const reveal = useReveal(open)
  return (
    <div className="flex flex-col items-start gap-1">
      <Disclosure open={open} onOpenChange={setOpen}>
        What runs
      </Disclosure>
      {open && (
        <div
          className={cn(
            reveal,
            'flex w-full select-text flex-col gap-2 pl-4 text-small text-pretty wrap-anywhere',
          )}
        >
          {lines.map((line, index) =>
            line.script ? (
              // In main's order, which never changes while it's shown.
              // biome-ignore lint/suspicious/noArrayIndexKey: see above
              <code key={index} className="whitespace-pre-wrap font-mono text-fg">
                {line.text}
              </code>
            ) : (
              // biome-ignore lint/suspicious/noArrayIndexKey: as the scripts
              <p key={index} className="text-muted">
                {line.text}
              </p>
            ),
          )}
        </div>
      )}
    </div>
  )
}

/**
 * The env file and the start command, as quiet lines lined up with the message: what it is,
 * and a ghost at the end to act on it. Changing the command takes their place.
 */
function SetupLines({
  env,
  start,
  running,
  line,
  change,
  editing,
  onDone,
}: {
  env: EnvSetup | null
  start: ProjectInfo | null
  running: boolean
  /** The start command has a line here, rather than a button among the card's own */
  line: boolean
  change: ChangeButton
  /** Whether the start command is being changed */
  editing: boolean
  onDone: () => void
}) {
  if (editing && start)
    return <StartCommandForm project={start} running={running} onDone={onDone} />
  if (!env && !(start && line)) return null
  return (
    <div className="flex flex-col">
      {env && (
        <SetupLine action={<EnvButton env={env} variant="ghost" bleed="end" />}>
          <span className="min-w-0 text-pretty text-muted">
            <EnvText env={env} />
          </span>
        </SetupLine>
      )}
      {start && line && (
        <SetupLine
          action={
            <Button {...change} variant="ghost" size="sm" bleed="end">
              {hasDevServerConfig(start) || start.staticSite ? 'Change' : 'Set'}
            </Button>
          }
        >
          <span className="shrink-0 text-muted">
            {isAttachedProject(start) ? 'Dev server' : 'Dev server command'}
          </span>
          {isAttachedProject(start) ? (
            <span
              className="min-w-0 truncate font-mono text-small text-fg"
              title={start.custom.url}
            >
              {start.custom.url}
            </span>
          ) : start.devCommand ? (
            <span
              className="min-w-0 truncate font-mono text-small text-fg"
              title={start.custom ? `${start.devCommand} (set in Gui)` : start.devCommand}
            >
              {start.devCommand}
            </span>
          ) : start.staticSite ? (
            <span className="min-w-0 truncate text-fg">Built-in static server</span>
          ) : (
            <span className="min-w-0 truncate text-subtle">None found</span>
          )}
        </SetupLine>
      )}
    </div>
  )
}

/** One of SetupLines: 28px, its words at the start, its ghost button's label on the edge. */
function SetupLine({ action, children }: { action: ReactNode; children: ReactNode }) {
  return (
    <div className="flex min-h-7 items-center gap-3">
      <div className="flex min-w-0 flex-1 items-baseline gap-3">{children}</div>
      {action}
    </div>
  )
}

/** An address, a command or a path: typed as it is. */
const TYPED = { mono: true, spellCheck: false, autoCapitalize: 'off', autoCorrect: 'off' } as const

const START_FIELDS = {
  command: 'start-command',
  dir: 'start-dir',
  url: 'start-url',
  attachUrl: 'attach-url',
  logFile: 'attach-log-file',
}

/**
 * How Gui starts the app, when what it found isn't right: a command (any, not only a
 * package.json script), or the address of a dev server the user already runs.
 */
function StartCommandForm({
  project,
  running,
  onDone,
}: {
  project: ProjectInfo
  running: boolean
  onDone: () => void
}) {
  const initialMode = isAttachedProject(project) || running ? 'attach' : 'spawn'
  const [mode, setMode] = useState<'spawn' | 'attach'>(initialMode)
  // Connected to a running server: the command set before it, to go back to.
  const own = isAttachedProject(project) ? project.custom.previous : project.custom
  const spawn = isAttachStartCommand(own) ? null : own
  const [command, setCommand] = useState(project.devCommand ?? spawn?.command ?? '')
  const [dir, setDir] = useState(project.appDir ?? spawn?.dir ?? '')
  const [attachUrl, setAttachUrl] = useState(isAttachedProject(project) ? project.custom.url : '')
  const [spawnUrl, setSpawnUrl] = useState(spawn?.url ?? '')
  const [logFile, setLogFile] = useState(
    isAttachedProject(project) ? (project.custom.logFile ?? '') : '',
  )
  const save = useAction()
  const onTyping = useContext(OnTyping)
  useEffect(() => {
    onTyping(true)
    return () => onTyping(false)
  }, [onTyping])
  const apply = (start: Parameters<typeof gui.setStartCommand>[0]) =>
    save.run(async () => {
      await gui.setStartCommand(start)
      onDone()
    })
  const field = { ...TYPED, readOnly: save.pending } as const
  const pick = (next: 'spawn' | 'attach') => {
    save.clear()
    setMode(next)
  }
  const canSubmit = mode === 'attach' ? Boolean(attachUrl.trim()) : Boolean(command.trim())
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault()
        if (!canSubmit || save.pending) return
        if (mode === 'attach') {
          void apply({ mode: 'attach', url: attachUrl, logFile: logFile.trim() || null })
        } else {
          void apply({ mode: 'spawn', command, dir, url: spawnUrl })
        }
      }}
      // What was wrong may not be any more: it's checked again on saving.
      onChange={save.clear}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !event.nativeEvent.isComposing && !save.pending) onDone()
      }}
    >
      <div className="flex gap-1" role="tablist" aria-label="Dev server mode">
        <Button
          type="button"
          size="sm"
          role="tab"
          aria-selected={mode === 'spawn'}
          variant={mode === 'spawn' ? 'secondary' : 'ghost'}
          disabled={save.pending}
          onClick={() => pick('spawn')}
        >
          Start command
        </Button>
        <Button
          type="button"
          size="sm"
          role="tab"
          aria-selected={mode === 'attach'}
          variant={mode === 'attach' ? 'secondary' : 'ghost'}
          disabled={save.pending}
          onClick={() => pick('attach')}
        >
          Already running
        </Button>
      </div>
      {mode === 'attach' ? (
        <>
          <Field
            label="Address"
            htmlFor={START_FIELDS.attachUrl}
            hint={`An address on ${THIS_COMPUTER} or in a virtual machine on it, like http://localhost:3000 or https://myapp.test.`}
            error={save.error?.includes('address') ? save.error : undefined}
          >
            <Input
              {...field}
              id={START_FIELDS.attachUrl}
              autoFocus
              placeholder="http://localhost:3000"
              value={attachUrl}
              onChange={(event) => setAttachUrl(event.target.value)}
            />
          </Field>
          <Field
            label="Log file"
            htmlFor={START_FIELDS.logFile}
            hint="Optional. Shows its output in Logs."
            error={
              save.error && /log file|in this project|one line/.test(save.error)
                ? save.error
                : undefined
            }
          >
            <Input
              {...field}
              id={START_FIELDS.logFile}
              placeholder="log/dev.log"
              value={logFile}
              onChange={(event) => setLogFile(event.target.value)}
            />
          </Field>
          {save.error && !/address|log file|in this project|one line/.test(save.error) && (
            <InlineError>{save.error}</InlineError>
          )}
        </>
      ) : (
        <>
          <Field
            label="Dev server command"
            htmlFor={START_FIELDS.command}
            hint="Runs in your shell, like a script in package.json."
          >
            <Input
              {...field}
              id={START_FIELDS.command}
              autoFocus
              placeholder="npm run dev"
              value={command}
              onChange={(event) => setCommand(event.target.value)}
            />
          </Field>
          <Field
            label="Folder"
            htmlFor={START_FIELDS.dir}
            hint="In the project. Empty for its root."
            error={save.error?.includes('isn’t a folder') ? save.error : undefined}
          >
            <Input
              {...field}
              id={START_FIELDS.dir}
              placeholder="apps/web"
              value={dir}
              onChange={(event) => setDir(event.target.value)}
            />
          </Field>
          <Field
            label="Address"
            htmlFor={START_FIELDS.url}
            hint="Only if your app doesn’t print its address."
            error={save.error?.includes('address') ? save.error : undefined}
          >
            <Input
              {...field}
              id={START_FIELDS.url}
              placeholder="http://localhost:3000"
              value={spawnUrl}
              onChange={(event) => setSpawnUrl(event.target.value)}
            />
          </Field>
          {save.error && !/isn’t a folder|address/.test(save.error) && (
            <InlineError>{save.error}</InlineError>
          )}
        </>
      )}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" variant="primary" loading={save.pending} disabled={!canSubmit}>
          {mode === 'attach' ? 'Connect' : 'Save and start'}
        </Button>
        <Button variant="ghost" disabled={save.pending} onClick={onDone}>
          Cancel
        </Button>
        {project.custom && (
          <Button variant="ghost" disabled={save.pending} onClick={() => void apply(null)}>
            Use detected
          </Button>
        )}
      </div>
    </form>
  )
}

const LOCAL_ADDRESS = 'http://localhost:3000'

/**
 * Where an app the user starts themselves is running (ENTER_ADDRESS): Gui connects to it, and from
 * then on does so by itself. Connecting says it's their own app and, with the words here for that
 * (`trusting`), that their agent may work in the project: main asks neither again (tab.ts
 * `connectApp`). Only the example comes from the project, never what's in the field.
 */
function AddressCard({
  project,
  trusting,
  onDone,
  onBack,
}: {
  project: ProjectInfo
  trusting: boolean
  onDone: () => void
  onBack: () => void
}) {
  const [address, setAddress] = useState('')
  const connect = useAction()
  // Laravel's own tools (Herd, Valet) serve a folder at its name.
  const site =
    project.offer?.startsWith('php artisan') && /^[a-z\d-]+$/i.test(project.name)
      ? `https://${project.name.toLowerCase()}.test`
      : null
  const example = site ?? LOCAL_ADDRESS
  return (
    <SetupCard
      icon={Globe}
      heading={`Where is ${project.name} running?`}
      detail={
        <>
          <p>
            Gui shows your app there, and never starts or stops it. Your agent can see and use it.
          </p>
          {trusting && (
            <p>
              Your agent loads the project’s own settings, which can run commands on {YOUR_COMPUTER}
              . Only connect projects you trust.
            </p>
          )}
        </>
      }
    >
      <form
        className="flex flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault()
          if (!address.trim() || connect.pending) return
          void connect.run(async () => {
            await gui.connectApp(address, trusting)
            onDone()
          })
        }}
        // What was wrong may not be any more: it's checked again on connecting.
        onChange={connect.clear}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && !event.nativeEvent.isComposing && !connect.pending) onBack()
        }}
      >
        <Field
          label="Address"
          htmlFor="app-address"
          hint={`An address on ${THIS_COMPUTER} or in a virtual machine on it, like ${example} or ${site ? LOCAL_ADDRESS : 'https://myapp.test'}.`}
          error={connect.error ?? undefined}
        >
          <Input
            {...TYPED}
            id="app-address"
            autoFocus
            readOnly={connect.pending}
            placeholder={example}
            value={address}
            onChange={(event) => setAddress(event.target.value)}
          />
        </Field>
        <div className="flex flex-wrap gap-2">
          <Button
            type="submit"
            variant="primary"
            loading={connect.pending}
            disabled={!address.trim()}
          >
            Connect
          </Button>
          <Button variant="ghost" disabled={connect.pending} onClick={onBack}>
            Back
          </Button>
        </div>
      </form>
    </SetupCard>
  )
}

/** The drawer on the dev server's logs. Alone in its row it bleeds, to line up with the text. */
function LogsToggle({ open, bleed }: { open: boolean; bleed?: 'start' }) {
  return (
    <Button
      variant="ghost"
      bleed={bleed}
      aria-expanded={open}
      onClick={() => (open ? gui.setDrawerOpen(false) : gui.showLogs())}
    >
      {open ? 'Hide logs' : 'Show logs'}
    </Button>
  )
}

/**
 * A project with several apps (a monorepo): one block of rows, each the app's name and where it
 * is, its text lined up with the message's (the block reaches past it by the rows' inset).
 */
function AppChooser({ apps, enter }: { apps: WorkspaceApp[]; enter: ReactNode }) {
  return (
    <SetupCard
      icon={AppWindow}
      heading="Which app should Gui preview?"
      detail="You can switch later from the project menu."
    >
      <List className="-mx-3">
        {apps.map((app) => (
          <li key={app.dir}>
            <ListRow
              flush
              onClick={() => gui.chooseApp(app.dir)}
              heading={
                <>
                  <span className="max-w-2/3 shrink-0 truncate" title={app.name}>
                    {app.name}
                  </span>
                  {/* A step up under the pointer: subtle falls under 4.5:1 on the fill. */}
                  <span className="flex min-w-0 flex-1 justify-end text-caption text-subtle group-hover:text-muted group-focus-visible:text-muted">
                    {app.dir === '.' ? (
                      'project root'
                    ) : (
                      <PathText path={app.dir} className="justify-end" />
                    )}
                  </span>
                </>
              }
              trailing={CHEVRON}
            />
          </li>
        ))}
      </List>
      <div className="flex">{enter}</div>
    </SetupCard>
  )
}

type EnvSetup = NonNullable<ProjectSetup['env']>

/** What to do about the env file: create it from the example, or fill it in. */
function EnvText({ env }: { env: EnvSetup }) {
  if (env.created) {
    return (
      <>
        Add your values to <Code>{fileName(env.target)}</Code> and save it.
      </>
    )
  }
  return (
    <>
      Create <Code>{fileName(env.target)}</Code> from <Code>{fileName(env.example)}</Code>?
    </>
  )
}

/** Create or open the env file: soft in the bar over the preview, a ghost on the edge of a line. */
function EnvButton({
  env,
  variant,
  bleed,
}: {
  env: EnvSetup
  variant?: 'secondary' | 'ghost'
  bleed?: 'end'
}) {
  return env.created ? (
    <Button
      size="sm"
      variant={variant}
      bleed={bleed}
      title={env.target}
      onClick={() => gui.openEnvFile()}
    >
      Open
    </Button>
  ) : (
    <Button
      size="sm"
      variant={variant}
      bleed={bleed}
      title={env.target}
      onClick={() => gui.createEnvFile()}
    >
      Create
    </Button>
  )
}

/**
 * Git can't run here until Apple's developer tools are installed, and undo and sharing need
 * it. Gui offers macOS's own installer and picks the tools up when the user comes back.
 */
export function DeveloperToolsBanner({ state }: { state: WindowState }) {
  if (!state.project || !state.developerTools) return null
  if (!IS_MAC) {
    return (
      <Banner
        icon={Wrench}
        tone="warning"
        actions={
          <Button size="sm" onClick={() => gui.installDeveloperTools()}>
            Check again
          </Button>
        }
      >
        <span className="text-pretty">Undo needs git. Install it with your package manager.</span>
      </Banner>
    )
  }
  if (state.developerTools === 'installing') {
    return (
      <Banner
        icon={Wrench}
        actions={
          <Button size="sm" variant="ghost" onClick={() => gui.installDeveloperTools()}>
            Open installer
          </Button>
        }
      >
        <span className="text-pretty">
          Finish installing Apple’s developer tools in the macOS window.
        </span>
      </Banner>
    )
  }
  return (
    <Banner
      icon={Wrench}
      tone="warning"
      actions={
        <Button size="sm" onClick={() => gui.installDeveloperTools()}>
          Install
        </Button>
      }
    >
      <span className="text-pretty">Undo needs Apple’s free developer tools.</span>
    </Banner>
  )
}

/** Projects whose env banner was dismissed; it stays that way across tab switches. */
const dismissedEnv = new Set<string>()

/**
 * The same offer as a slim bar above the preview once it's up, since many apps start
 * without their env and only break later. Dismissed for the rest of the session.
 */
export function EnvBanner({ state }: { state: WindowState }) {
  const root = state.project?.root ?? ''
  const [dismissed, setDismissed] = useState(() => dismissedEnv.has(root))
  const env = state.setup?.env
  if (!env || dismissed || !state.preview.visible) return null
  return (
    <Banner
      icon={KeyRound}
      actions={
        <>
          <EnvButton env={env} />
          <IconButton
            className={TIGHT_HIT_AREA}
            label="Dismiss"
            icon={X}
            size="sm"
            onClick={() => {
              dismissedEnv.add(root)
              setDismissed(true)
            }}
          />
        </>
      }
    >
      <span className="text-pretty">
        This project uses environment variables. <EnvText env={env} />
      </span>
    </Banner>
  )
}

/** The start screen's one field, whichever form it's in. */
const FORM_FIELD = 'start-project-value'

/** Each of the start screen's forms: its heading, what its field asks for, what its button does. */
const FORMS: Record<
  StartForm,
  { heading: string; label: string; placeholder: string; submit: string; mono: boolean }
> = {
  newProject: {
    heading: 'New project',
    label: 'Project name',
    placeholder: 'my-app',
    submit: 'Create…',
    mono: false,
  },
  cloneRepo: {
    heading: 'Clone a repository',
    label: 'GitHub repository',
    // It says what the field takes, so there's no hint under it.
    placeholder: 'owner/repo or github.com/owner/repo',
    submit: 'Clone…',
    mono: true,
  },
}

/**
 * What a new project starts as, under its name field. Where it's saved is asked next, as
 * "Create…" says.
 */
const TEMPLATE_HINTS: Record<ProjectTemplate, string> = {
  website: 'A clean landing page ready to customize.',
  dashboard: 'An app dashboard with sample data.',
  mobile: 'An Expo app with one screen, previewed on a phone.',
  blank: 'An empty project ready for your agent to build from scratch.',
}

/**
 * ⇧⌘N, ⇧⌘O and the menus' New Project… and Clone…: main shows a start screen and
 * asks for a form, which may not be drawn yet (a new tab or window), so the ask waits here.
 */
let askedForm: StartForm | null = null
const formListeners = new Set<() => void>()
gui.onCommand((command) => {
  if (command !== 'newProject' && command !== 'cloneRepo') return
  askedForm = command
  for (const listener of formListeners) listener()
})

/** The start screen's New project and Clone buttons, which take the keyboard back from their forms. */
type FormButtons = Partial<Record<StartForm, HTMLButtonElement | null>>

/**
 * The ways in, in one row as wide as their words, wrapping in a narrow window: Open project,
 * the one primary (soft too while an agent is still to connect), then New project, New canvas
 * and Clone. New project and Clone open their form in the screen's place.
 */
function OpenActions({
  connect,
  buttons,
  onForm,
}: {
  connect: boolean
  buttons: RefObject<FormButtons>
  onForm: (form: StartForm, pointer: boolean) => void
}) {
  return (
    <div className="flex flex-wrap gap-2">
      <Button
        variant={connect ? 'secondary' : 'primary'}
        size="lg"
        icon={FolderOpen}
        onClick={() => void gui.openProject()}
      >
        Open project…
      </Button>
      <Button
        ref={(button) => {
          buttons.current.newProject = button
        }}
        size="lg"
        icon={FolderPlus}
        title="Start a new website or app"
        // A click's detail counts the clicks; the keyboard's is 0.
        onClick={(event) => onForm('newProject', event.detail > 0)}
      >
        New project…
      </Button>
      {/* No install or server: a canvas to design on with the agent, in Gui or a folder. */}
      <Button
        size="lg"
        icon={Shapes}
        title="Design on a canvas, kept in Gui or in a folder of yours"
        shortcut="newBoard"
        onClick={() => gui.newBoard()}
      >
        New canvas…
      </Button>
      <Button
        ref={(button) => {
          buttons.current.cloneRepo = button
        }}
        size="lg"
        icon={GitHubMark}
        title={`Copy a GitHub repository to ${YOUR_COMPUTER}`}
        onClick={(event) => onForm('cloneRepo', event.detail > 0)}
      >
        Clone…
      </Button>
    </div>
  )
}

/** What the Clone form is cloning: what was typed, or one of the listed repositories by id. */
type CloneSource = 'typed' | number

/**
 * New project or Clone, in the start screen's place: a heading, the field (for a new project,
 * what it starts from first), the buttons under it, and for Clone the user's GitHub
 * repositories under those. Main asks where to put the folder, then opens it like any
 * project; until then Cancel and Escape stop a clone. Clone keeps room for the repositories from
 * the start (eight rows, the line saying how many more, and an error under one row: 480px), so
 * its field doesn't move when they come or while typing narrows them.
 */
function ProjectForm({
  form,
  devices,
  field,
  onClose,
  className,
}: {
  form: StartForm
  devices: DeviceKind[]
  field: RefObject<HTMLInputElement | null>
  /** Back to the start screen; `pointer`: Cancel was clicked, which fades it in */
  onClose: (pointer: boolean) => void
  className?: string
}) {
  const spec = FORMS[form]
  const clone = form === 'cloneRepo'
  const github = useGitHub(clone)
  const [template, setTemplate] = useState<ProjectTemplate>('website')
  const [value, setValue] = useState('')
  // Only what's being made or cloned shows it; the rest waits, faded.
  const [busy, setBusy] = useState<CloneSource | null>(null)
  // Said under what it's about: the field, or a repository's row.
  const [problem, setProblem] = useState<{ about: CloneSource; message: string } | null>(null)
  // Closed (or the other form asked for) before main answered: nothing here to update.
  const live = useRef(true)
  useEffect(() => {
    live.current = true
    return () => {
      live.current = false
    }
  }, [])

  const run = async (about: CloneSource, task: () => Promise<void>) => {
    if (busy !== null) return
    setBusy(about)
    setProblem(null)
    try {
      // What it made opens in this tab, in the form's place. Nothing made (the user cancelled
      // choosing where to put it): the form waits as it was.
      await task()
    } catch (err) {
      if (live.current) setProblem({ about, message: readableError(err) })
    } finally {
      if (live.current) setBusy(null)
    }
  }

  // Making a new project takes a moment, and is waited for. A clone can take long, and be stopped.
  const locked = busy !== null && !clone
  /** Cancel and Escape: stops a clone, leaving the form as it was filled in; once more leaves it. */
  const cancel = (pointer: boolean) => {
    if (busy === null) onClose(pointer)
    else gui.cancelClone()
  }

  const typed = problem?.about === 'typed' ? cloneError(problem.message) : null
  return (
    <form
      className={cn('flex w-full max-w-lg flex-col gap-4', clone && 'min-h-120', className)}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !event.nativeEvent.isComposing && !locked) {
          event.preventDefault()
          cancel(false)
        }
      }}
      onSubmit={(event) => {
        event.preventDefault()
        if (!value.trim()) return
        void run('typed', async () => {
          // One of the user's own repositories goes through GitHub's access, private ones too.
          const repository = clone ? matchRepository(value, github.state) : null
          await (!clone
            ? gui.newProject(value, template)
            : repository
              ? gui.cloneGitHub(repository.id)
              : gui.cloneProject(value))
        })
      }}
    >
      <h1 className="text-title font-semibold">{spec.heading}</h1>
      {form === 'newProject' && (
        <div className="flex flex-col gap-1">
          <p id="start-template-label" className="text-small font-medium text-muted">
            Start from
          </p>
          <SegmentedControl
            segments={projectTemplates(devices).map(({ id, name }) => ({ value: id, label: name }))}
            value={template}
            onChange={setTemplate}
            aria-labelledby="start-template-label"
            disabled={busy !== null}
            stretch
          />
        </div>
      )}
      <div className="flex flex-col gap-1">
        <Field
          label={spec.label}
          htmlFor={FORM_FIELD}
          hint={form === 'newProject' ? TEMPLATE_HINTS[template] : undefined}
          error={typed?.said}
        >
          <Input
            id={FORM_FIELD}
            ref={field}
            autoFocus
            mono={spec.mono}
            placeholder={spec.placeholder}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            value={value}
            readOnly={busy !== null}
            onChange={(event) => {
              setValue(event.target.value)
              setProblem(null)
            }}
          />
        </Field>
        {typed?.git && <TechnicalDetails text={typed.git} />}
      </div>
      <div className="flex gap-2">
        <Button
          type="submit"
          variant="primary"
          loading={busy === 'typed'}
          disabled={!value.trim() || (busy !== null && busy !== 'typed')}
        >
          {spec.submit}
        </Button>
        <Button variant="ghost" disabled={locked} onClick={(event) => cancel(event.detail > 0)}>
          Cancel
        </Button>
      </div>
      {clone && (
        <GitHubRepositories
          className="mt-3"
          github={github}
          filter={value}
          busy={busy}
          problem={problem}
          onClone={(id) => void run(id, () => gui.cloneGitHub(id))}
        />
      )}
    </form>
  )
}

/**
 * The start screen: what Gui does, opening a project (or a recent one), and the agent that
 * will do the work, and once there are any, recent chats and projects.
 */
function EmptyState({ state }: { state: WindowState }) {
  const account = useAccount()
  // Signing in, or continuing without, comes first; projects asked for meanwhile open after.
  if (!account) return null
  if (needsSignIn(account)) return <SignIn note={account.note} />
  if (state.openRequest) return <OpenRequestCard request={state.openRequest} home={state.home} />
  return <StartScreen state={state} />
}

/**
 * An agent outside Gui asks to open a folder or an address Gui hasn't been allowed yet
 * (main/outside-open.ts): the user says yes or no here. What it would open is said whole: the
 * full link when it says more than the address. Opening it allows every page there, so the line
 * under it names the site.
 */
function OpenRequestCard({
  request,
  home,
}: {
  request: NonNullable<WindowState['openRequest']>
  home: string
}) {
  const answer = (open: boolean) => gui.answerOpenRequest(request.id, open)
  const url = request.kind === 'url'
  const shown = url
    ? request.url !== request.origin && request.url !== `${request.origin}/`
      ? request.url
      : request.origin
    : displayPath(request.folder, home)
  return (
    <SetupCard
      icon={url ? Globe : FolderOpen}
      heading={url ? 'Open this address?' : 'Open this folder?'}
      detail={
        <>
          <p className={ADDRESS}>{shown}</p>
          <p>
            {url
              ? `An agent outside Gui asked. If you open it, Gui won’t ask about ${new URL(request.origin).host} again.`
              : 'An agent outside Gui asked. Gui asks again before it runs anything in it.'}
          </p>
        </>
      }
      actions={
        <>
          <Button variant="primary" onClick={() => answer(true)}>
            Open
          </Button>
          <Button variant="ghost" onClick={() => answer(false)}>
            Don’t open
          </Button>
        </>
      }
    />
  )
}

/**
 * The start screen: what Gui does, the ways in, recent chats, canvases and projects, and the
 * agent that will do the work. New project and Clone take its place with their form (Esc or
 * Cancel brings it back, the keyboard on the button the form came from).
 */
function StartScreen({ state }: { state: WindowState }) {
  const [otherAgents, setOtherAgents] = useState(false)
  // Once offered, connecting stays up through its own checks until an agent works.
  const [connecting, setConnecting] = useState(false)
  // The form in the screen's place. Opened or closed by the pointer, the change fades in;
  // by the keyboard or the menu, it's at once.
  const [view, setView] = useState<{ form: StartForm | null; fade: boolean }>({
    form: null,
    fade: false,
  })
  const field = useRef<HTMLInputElement>(null)
  const buttons = useRef<FormButtons>({})
  // The form just closed, whose button takes the keyboard back
  const closed = useRef<StartForm | null>(null)
  // The form showing, for the listener below, which only sees its first render's state.
  const shown = useRef(view.form)
  shown.current = view.form
  const anyReady = state.agents.some((agent) => agent.enabled && agent.status === 'ready')
  // The user's own agent, there but too old: its update is offered, not another agent.
  const outdated = state.agents.some(({ id, enabled, update }) => {
    return id === state.agentId && enabled && update !== null
  })
  const connect =
    !anyReady &&
    !outdated &&
    (connecting || !checkingAgents(state.agents, state.agentId)) &&
    !otherAgents
  useEffect(() => {
    if (connect) setConnecting(true)
  }, [connect])

  useEffect(() => {
    const take = () => {
      if (!askedForm) return
      const asked = askedForm
      askedForm = null
      // Already open: its field takes the keyboard again, as autoFocus does only when drawn.
      if (shown.current === asked) field.current?.focus()
      else setView({ form: asked, fade: false })
    }
    formListeners.add(take)
    take()
    return () => {
      formListeners.delete(take)
    }
  }, [])

  useLayoutEffect(() => {
    if (view.form || !closed.current) return
    buttons.current[closed.current]?.focus()
    closed.current = null
  }, [view.form])

  // Until the recent list is read: drawn without it, the screen would jump once it came.
  if (!state.recent) return null
  const fade = view.fade ? 'animate-fade-in motion-reduce:animate-row-fade' : undefined
  if (view.form) {
    const form = view.form
    return (
      <ProjectForm
        key={form}
        form={form}
        devices={state.preview.devices}
        field={field}
        className={fade}
        onClose={(pointer) => {
          closed.current = form
          setView({ form: null, fade: pointer })
        }}
      />
    )
  }

  // A project with a chat shows under Recent chats, by its last message; the rest by name.
  const chats = state.recent
    .flatMap((project) => (project.chat ? [{ ...project, chat: project.chat }] : []))
    .sort((a, b) => b.chat.at - a.chat.at)
    .slice(0, 5)
  const projects = state.recent.filter((project) => !project.chat).slice(0, 5)
  const boards = (state.recentBoards ?? []).slice(0, 5)
  const firstRun = state.recent.length === 0 && boards.length === 0
  const actions = (
    <OpenActions
      connect={connect}
      buttons={buttons}
      onForm={(form, pointer) => setView({ form, fade: pointer })}
    />
  )
  return (
    <div className={cn('flex w-full max-w-lg flex-col gap-7', fade)}>
      <div className="flex flex-col gap-5">
        <div className="flex flex-col gap-1">
          <GuiMark className="mb-4" />
          {firstRun && (
            <h1 className="text-title font-semibold">Design your app with your own agents</h1>
          )}
        </div>
        {/* Nothing works without an agent, so setting one up comes before opening a project */}
        {connect ? (
          <ConnectAgent
            agents={state.agents}
            agentId={state.agentId}
            onOtherAgents={() => setOtherAgents(true)}
          />
        ) : (
          actions
        )}
      </div>
      {connect && actions}

      {chats.length > 0 && (
        <section aria-labelledby="recent-chats" className="flex flex-col gap-2">
          <GroupLabel id="recent-chats" as="h2" tabIndex={-1}>
            Recent chats
          </GroupLabel>
          <StartRows>
            {chats.map((project) => {
              const title = project.chat.prompt.trim() || 'Untitled chat'
              return (
                <RecentRow
                  key={project.root}
                  root={project.root}
                  kind="chat"
                  title={title}
                  tooltip={`${title}\n${displayPath(project.root, state.home)}`}
                  detail={<DetailPair first={project.name} second={timeAgo(project.chat.at)} />}
                />
              )
            })}
          </StartRows>
        </section>
      )}

      {boards.length > 0 && (
        <section aria-labelledby="recent-canvases" className="flex flex-col gap-2">
          <GroupLabel id="recent-canvases" as="h2">
            Recent canvases
          </GroupLabel>
          <StartRows>
            {boards.map((board) => {
              const name = board.name.trim() || 'Untitled canvas'
              // Kept in a folder of the user's: where, as for a project.
              const folder = board.missing ? null : board.folder
              return (
                <StartRow
                  key={board.id}
                  name={name}
                  quiet={board.missing}
                  yields={folder ? 'detail' : 'name'}
                  title={folder ? `${name}\n${displayPath(folder, state.home)}` : name}
                  detail={
                    board.missing ? (
                      'Moved or deleted'
                    ) : folder ? (
                      <PathText path={folder} home={state.home} className="justify-end" />
                    ) : (
                      [
                        board.frames === 1 ? '1 frame' : `${board.frames.toLocaleString()} frames`,
                        timeAgo(board.editedAt),
                      ]
                        .filter(Boolean)
                        .join(' · ')
                    )
                  }
                  onClick={() => gui.openBoard(board.id)}
                  action={
                    <IconButton
                      label={`More for ${name}`}
                      icon={Ellipsis}
                      size="sm"
                      aria-haspopup="menu"
                      className={TIGHT_HIT_AREA}
                      onClick={(event) =>
                        gui.showRecentBoardMenu(board.id, menuPoint(event.currentTarget))
                      }
                    />
                  }
                />
              )
            })}
          </StartRows>
        </section>
      )}

      {projects.length > 0 && (
        <section aria-labelledby="recent-projects" className="flex flex-col gap-2">
          <GroupLabel id="recent-projects" as="h2" tabIndex={-1}>
            {chats.length > 0 ? 'Recent projects' : 'Recent'}
          </GroupLabel>
          <StartRows>
            {projects.map((project) => (
              <RecentRow
                key={project.root}
                root={project.root}
                kind="project"
                title={project.name}
                tooltip={`${project.name}\n${displayPath(project.root, state.home)}`}
                detail={<PathText path={project.root} home={state.home} className="justify-end" />}
                yields="detail"
              />
            ))}
          </StartRows>
        </section>
      )}

      {/* While connecting is offered, it's the one way to set an agent up */}
      {!connect && <AgentList agents={state.agents} agentId={state.agentId} />}
    </div>
  )
}

/** A recent chat or project: opening it, and archiving or removing it from the list. */
function RecentRow({
  root,
  kind,
  title,
  tooltip,
  detail,
  yields,
}: {
  root: string
  kind: 'chat' | 'project'
  title: string
  tooltip: string
  detail: ReactNode
  yields?: 'name' | 'detail'
}) {
  const remove = useAction()
  const row = useRef<HTMLLIElement>(null)
  const removeRow = (action: () => Promise<unknown>) =>
    remove.run(async () => {
      const element = row.current
      const neighbor = element?.nextElementSibling ?? element?.previousElementSibling
      const target =
        neighbor?.querySelector<HTMLElement>('button') ??
        element?.closest('section')?.querySelector<HTMLElement>('h2')
      await action()
      requestAnimationFrame(() => {
        const fallback =
          document.querySelector<HTMLElement>('#recent-projects, #recent-chats') ??
          document.querySelector<HTMLElement>('button:not(:disabled)')
        ;(target?.isConnected ? target : fallback)?.focus({ preventScroll: true })
      })
    })
  return (
    <StartRow
      ref={row}
      name={title}
      detail={detail}
      yields={yields}
      title={tooltip}
      disabled={remove.pending}
      onClick={() => void gui.openRecent(root)}
      action={
        // A chat goes to its project's archive, and the project shows under recent ones.
        <IconButton
          {...(kind === 'chat'
            ? {
                label: `Archive chat: ${title}`,
                title: 'Archive chat',
                icon: Archive,
                onClick: () => void removeRow(() => gui.archiveRecentChat(root)),
              }
            : {
                label: `Remove recent project: ${title}`,
                title: 'Remove from recents',
                icon: X,
                onClick: () => void removeRow(() => gui.removeRecent(root)),
              })}
          size="sm"
          aria-disabled={remove.pending}
          className={TIGHT_HIT_AREA}
        />
      }
    >
      {remove.error && <InlineError className="px-2 pb-2">{remove.error}</InlineError>}
    </StartRow>
  )
}
