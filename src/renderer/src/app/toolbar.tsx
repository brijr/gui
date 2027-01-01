import {
  type ComponentProps,
  type FormEvent,
  type RefObject,
  useEffect,
  useRef,
  useState,
} from 'react'
import { DEVICE_NAMES, DEVICE_NOUNS, isDeviceKind } from '../../../shared/device'
import { fileName } from '../../../shared/file-links'
import { TOOLBAR_HEIGHT } from '../../../shared/layout'
import {
  ariaShortcut,
  type ShortcutId,
  VIEWPORT_SHORTCUTS,
  withShortcut,
} from '../../../shared/shortcuts'
import { TOUCH_DEVICES } from '../../../shared/touch-devices'
import {
  type BoardState,
  type CopiedPart,
  type CustomViewport,
  type DeviceViewport,
  frameViewport,
  hasDevServerConfig,
  isAttachedProject,
  isCustomViewport,
  isViewport,
  type PreviewAgentState,
  type PreviewState,
  rotate,
  type ToolbarMenuItem,
  type UpdateOffer,
  type UprightViewport,
  upright,
  VIEWPORTS,
  type Viewport,
  type ViewportPreset,
  viewportSpec,
  type WindowState,
} from '../../../shared/types'
import { type BoardTool, setBoardTool, useBoardTool, useBoardView } from '../board/view'
import { gui } from '../lib/api'
import { cn } from '../lib/cn'
import { FIELD_LOOK, Input } from '../lib/field'
import {
  ArrowDownCircle,
  ArrowLeft,
  ArrowRight,
  Camera,
  Check,
  ChevronDown,
  Crop,
  Ellipsis,
  Folder,
  Globe,
  Group,
  Hand,
  type IconComponent,
  ImageDown,
  Laptop,
  MessageSquare,
  Mic,
  Minus,
  Monitor,
  MousePointer,
  MousePointer2,
  Plus,
  RotateCw,
  Ruler,
  Shapes,
  Smartphone,
  Tablet,
} from '../lib/icons'
import { menuPoint } from '../lib/menu-point'
import { motionMs, usePresence } from '../lib/motion'
import { StatusDot } from '../lib/status'
import {
  Button,
  CONTROL,
  HIT_AREA,
  IconButton,
  OPEN,
  PRESS,
  SegmentedControl,
  Spinner,
  TextButton,
} from '../lib/ui'
import { AppMenuButton, WindowControls } from '../lib/window-controls'
import { barPadding, sidebarRoom, useSidebarBar, useSidebarSliding } from './layout-morph'
import { PullButton, pullLabel, usePull } from './pull-button'
import { RecordButton } from './record-button'
import { appUp, serverStatus, turnRunning } from './server-status'
import { ToolToggle, Unfold } from './tool-toggle'
import { type FitStep, useToolbarFit } from './toolbar-fit'
import { NoticeText, ToolbarNotice } from './toolbar-notice'

const VIEWPORT_ICONS: Record<DeviceViewport, IconComponent> = {
  desktop: Monitor,
  laptop: Laptop,
  tablet: Tablet,
  mobile: Smartphone,
}
const BOARD_TOOLS = [
  { value: 'move', label: 'Move', title: 'Move (V)', icon: MousePointer },
  { value: 'hand', label: 'Hand', title: 'Hand (H, or hold Space)', icon: Hand },
] satisfies { value: BoardTool; label: string; title: string; icon: IconComponent }[]
const SCREENSHOT_DONE = { copied: 'Copied', saved: 'Saved', attached: 'Attached' } as const
/** Frames to wait for the address field to show, after ⇧⌘L brings the toolbar back. */
const FOCUS_FRAMES = 10
/** How long the screenshot button shows what it did. */
const DONE_MS = 1500
/** What to say when a full-page copy isn't the whole page, and (in its tooltip) why. */
function partCopied(copied: CopiedPart) {
  const [text, why] =
    copied.part === 'top'
      ? [`Only the top ${copied.percent}% was copied`, 'The page is too long for one screenshot.']
      : ['Only what’s in view was copied', 'The page scrolls inside a panel.']
  return { text, title: `${text}. ${why}` }
}

/** Why a tool for the web page is off while a phone is in its place */
const NOT_ON_PHONE = 'Only the web page has this'
/** Why a tool for the user's own app is off: a website is over it, or the page isn't the app's */
const OWN_APP_ONLY = 'Only available on your own app'

/** The "…" button, where the screenshot menu opens while Screenshot is in it */
const MORE_ID = 'toolbar-more'
/**
 * The address field's room before anything else gives way: an address like localhost:5173/,
 * with the status dot before it and Back, Forward and Reload after it.
 */
const ADDRESS_MIN = 240
/**
 * The address field (400px at most, max-w-100) centered in its room as if the toggles' open
 * names after it (`--open-names`) and the new commits before it (`--pull-room`) weren't there:
 * shifted back by the difference while its room has that much to spare beyond 400px, by what it
 * has otherwise, and by none once it's narrower than 400px.
 */
const ADDRESS_KEEPS_PLACE = {
  marginLeft: 'clamp(0px, 100% - 400px, var(--open-names, 0px) - var(--pull-room, 0px))',
  marginRight: 'clamp(0px, 100% - 400px, var(--pull-room, 0px) - var(--open-names, 0px))',
}
/** The frame's name on a canvas, and the room before the board's zoom, likewise */
const FRAME_NAME_MIN = 96
const BOARD_GAP_MIN = 8

/**
 * The order the project toolbar makes room in (toolbar-fit.ts): first the names of the tools
 * that are on (Rulers', then Voice's, then Design mode's: each stays on, as its icon), then
 * the viewport, Rulers and Screenshot go into the "…" menu, then the update button drops its
 * words, then the branch's new commits go into the menu, then the project button drops the
 * branch, then the project's name, then Voice, then Design mode. Back, Forward and Reload are
 * the address field's own; Record and the chat button always stay. Shortcuts are in the
 * tooltips, never shown as keys here.
 */
const PROJECT_STEPS: FitStep[] = [
  { tool: 'rulers', to: 'compact' },
  { tool: 'voice', to: 'compact' },
  { tool: 'select', to: 'compact' },
  { tool: 'viewport', to: 'hidden' },
  { tool: 'rulers', to: 'hidden' },
  { tool: 'screenshot', to: 'hidden' },
  { tool: 'update', to: 'compact' },
  { tool: 'pull', to: 'hidden' },
  { tool: 'branch', to: 'compact' },
  { tool: 'project', to: 'compact' },
  { tool: 'voice', to: 'hidden' },
  { tool: 'select', to: 'hidden' },
]
/** On a canvas's board */
const BOARD_STEPS: FitStep[] = [
  { tool: 'tool', to: 'hidden' },
  { tool: 'section', to: 'hidden' },
  { tool: 'zoom', to: 'hidden' },
  { tool: 'export', to: 'hidden' },
  { tool: 'canvas', to: 'compact' },
  { tool: 'select', to: 'hidden' },
]
/** With a frame open on the canvas: the names first, as for a project */
const FRAME_STEPS: FitStep[] = [
  { tool: 'voice', to: 'compact' },
  { tool: 'select', to: 'compact' },
  { tool: 'viewport', to: 'hidden' },
  { tool: 'screenshot', to: 'hidden' },
  { tool: 'reload', to: 'hidden' },
  { tool: 'voice', to: 'hidden' },
  { tool: 'select', to: 'hidden' },
]

/** The size menu's way to add a size of the user's own (its sheet: viewport-sheet.tsx). */
const CUSTOM_SIZE_ID = 'viewport:custom'
const ROTATE_ID = 'viewport:rotate'

/** The toolbar's padding at rest, and whether the chat sidebar is sliding beside it. */
function useBar(state: WindowState, lights: boolean) {
  const header = useRef<HTMLElement>(null)
  const room = sidebarRoom(state, lights)
  useSidebarBar(header, room)
  return { header, padding: barPadding(room, lights), sliding: useSidebarSliding() }
}

/**
 * The window's toolbar: the project menu (naming the project and its branch), then, once a
 * project is open, the address (with the dev server's status, and the preview's history and
 * Reload at its end), viewport, Rulers, Design mode, Voice, Screenshot, Record and the chat.
 * Groups sit a gap apart; controls are 28px, in the quietest text color until pointed at. A
 * toggle that's on shows its name beside its icon while there's room (tool-toggle.tsx). Short of
 * room, those names go first, then tools go into the "…" menu (PROJECT_STEPS) so the address
 * keeps ADDRESS_MIN.
 */
export function Toolbar({ state }: { state: WindowState }) {
  const { project, preview } = state
  // With two or more tabs the traffic lights sit in the tab row above (tab-strip.tsx), and
  // with the chat sidebar in its header.
  const tabbed = state.tabs.length > 1
  const { header, padding, sliding } = useBar(state, !tabbed && state.trafficLights)
  const scene = `${state.activeTab}:${project?.root ?? ''}`
  const takeScreenshot: TakeScreenshot = useRef(null)
  const pullScene = `${scene}:${state.branch?.branch ?? ''}`
  const pull = usePull(project && state.branch, pullScene)
  const { fit, overflowing, instant } = useToolbarFit(header, project ? PROJECT_STEPS : [], {
    min: ADDRESS_MIN,
    padding,
    sliding,
    content: `${toggled(preview)}:${pull ? pull.count : ''}`,
  })
  // Gui's question about the app's address has the page's place (canvas.tsx NameCard).
  const uncapturable = state.nameQuestion
    ? 'Answer the question first'
    : captureBlocked(preview, false, appUp(state), state.remote !== null)
  const unrecordable = state.nameQuestion
    ? 'Answer the question first'
    : captureBlocked(preview, false, appUp(state), state.remote !== null, true)
  const capturable = uncapturable === null
  // Voice mode's words go into Gui's chat, which a remote preview doesn't have.
  const voiced = !state.remote
  const unheard = voiceBlocked(preview, uncapturable)
  const shown = (tool: string) => fit(tool) !== 'hidden'

  if (state.board) return <BoardToolbar state={state} board={state.board} named={!tabbed} />

  const more: ToolbarMenuItem[] = []
  const section = (...items: ToolbarMenuItem[]) => {
    if (more.length) more.push({ type: 'separator' })
    more.push(...items)
  }
  const presets = state.viewportPresets
  // A size of its own in a project that isn't one the user added is the agent's, checking a
  // width for a moment. (Never on its side: Rotate makes it the user's.)
  const checking =
    isCustomViewport(preview.viewport) &&
    preview.agentViewport &&
    !isPreset(presets, preview.viewport)
      ? preview.viewport
      : null
  if (!shown('viewport')) section(...viewportItems(preview, checking, presets))
  const tools: ToolbarMenuItem[] = []
  if (!shown('rulers'))
    tools.push({
      type: 'checkbox',
      id: 'rulers',
      label: 'Rulers',
      shortcut: 'rulers',
      checked: preview.rulers,
      enabled: preview.target === 'web' && !preview.website,
    })
  if (!shown('screenshot'))
    tools.push({
      id: 'screenshot',
      label: 'Screenshot…',
      shortcut: 'screenshot',
      enabled: capturable,
    })
  if (!shown('select'))
    tools.push({
      type: 'checkbox',
      id: 'select',
      label: 'Design Mode',
      shortcut: 'selectElement',
      checked: preview.selecting,
      enabled: capturable,
    })
  if (voiced && !shown('voice')) tools.push(voiceItem(preview, unheard))
  if (tools.length) section(...tools)

  const agentWorking = turnRunning(state)
  if (pull && !shown('pull'))
    section({
      id: 'pull',
      label: pullLabel(pull).replace(/commit/, 'Commit'),
      enabled: !agentWorking && pull.phase === 'ready',
    })

  const agentEdge = preview.agent !== null && !preview.frame && preview.target === 'web'
  const showControls = !tabbed && state.windowControls
  const rightSidebar = state.sidebarSide === 'right' && state.sidebarWidth > 0
  // How the toggles' names follow: another tab or project shows at once, as does the bar's
  // own resizing.
  const motion = { instant, scene }

  return (
    <header
      ref={header}
      data-agent-active={agentEdge ? '' : undefined}
      className="drag flex shrink-0 items-center gap-2 border-b-hairline border-line bg-surface preview-agent-bar"
      style={{ height: TOOLBAR_HEIGHT }}
    >
      {showControls && <AppMenuButton />}
      <ProjectMenuButton
        state={state}
        named={!tabbed && fit('project') !== 'compact'}
        branched={fit('branch') !== 'compact'}
        pull={shown('pull') ? { pull, agentWorking, scene: pullScene } : null}
      />

      {project ? (
        <>
          <AddressBar state={state} />
          <UpdateButton offer={state.update} words={fit('update') !== 'compact'} />

          {shown('viewport') && (
            <ViewportButton
              preview={preview}
              presets={presets}
              own={checking}
              ownTitle="The agent’s check"
              agentChecking={preview.target === 'web' && preview.agentViewport}
            />
          )}

          <div className="flex shrink-0 items-center gap-1">
            {shown('rulers') && (
              <RulersButton
                on={preview.rulers}
                unavailable={
                  preview.target !== 'web' ? NOT_ON_PHONE : preview.website ? OWN_APP_ONLY : null
                }
                room={fit('rulers') === 'full'}
                {...motion}
              />
            )}
            {shown('select') && (
              <SelectButton
                unavailable={uncapturable}
                selecting={preview.selecting}
                room={fit('select') === 'full'}
                {...motion}
              />
            )}
            {voiced && shown('voice') && (
              <VoiceButton
                unavailable={unheard}
                on={preview.voice}
                room={fit('voice') === 'full'}
                {...motion}
              />
            )}
            <RemotePicksPill remote={state.remote} {...motion} />
            {/* Mounted while it's in the "…" menu too: ⇧⌘S opens its menu from here. */}
            <ScreenshotButton
              key={scene}
              unavailable={uncapturable}
              hidden={!shown('screenshot')}
              take={takeScreenshot}
            />
            <RecordButton
              state={state}
              unavailable={preview.target === 'web' ? unrecordable : NOT_ON_PHONE}
              {...motion}
            />
          </div>

          {overflowing && (
            <MoreButton
              items={more}
              onChoose={(id) => {
                if (id === 'select') gui.toggleSelect()
                else if (id === 'voice') gui.toggleVoice()
                else if (id === 'rulers') gui.toggleRulers()
                else if (id === 'screenshot') takeScreenshot.current?.()
                else if (id === 'pull') gui.pullBranch()
                else chooseViewport(id)
              }}
            />
          )}

          {!state.remote && <ChatButton visible={state.chatVisible} />}
          {showControls && !rightSidebar && <WindowControls maximized={state.maximized} divider />}
        </>
      ) : (
        (state.update || (showControls && !rightSidebar)) && (
          <div className="ml-auto flex items-center gap-1">
            {state.update && <UpdateButton offer={state.update} words />}
            {showControls && !rightSidebar && (
              <WindowControls maximized={state.maximized} divider={Boolean(state.update)} />
            )}
          </div>
        )
      )}
    </header>
  )
}

/**
 * A new version of Gui: one quiet button restarts into it, as the app menu's Restart to Update
 * does, or for a .deb opens the download page. An icon, with words beside it once main says so
 * (update-button.ts) and while there's room (`words`). Right after the address bar, so only
 * the bar gives up room for it and no other control moves when it appears.
 */
function UpdateButton({ offer, words }: { offer: UpdateOffer | null; words: boolean }) {
  if (!offer) return null
  const label =
    offer.action === 'download'
      ? `Download version ${offer.version}`
      : `Restart to update to ${offer.version}`
  if (offer.label && words) {
    return (
      <Button
        variant="ghost"
        icon={ArrowDownCircle}
        title={label}
        onClick={() => gui.restartToUpdate()}
        className={cn(HIT_AREA, 'shrink-0 text-accent-text')}
      >
        {offer.label}
      </Button>
    )
  }
  return (
    <IconButton
      label={label}
      icon={ArrowDownCircle}
      onClick={() => gui.restartToUpdate()}
      className={cn(HIT_AREA, 'text-accent-text')}
    />
  )
}

/**
 * Quiet toolbar pill showing Design-mode picks on a remote preview tab (where there is no Gui
 * chat), whether an outside agent is actively listening (`Send`) or waiting to pull (`Saved`),
 * and brief confirmations when picks are resolved or delivered. It opens and shuts as a
 * toggle's name does.
 */
function RemotePicksPill({ remote, ...motion }: { remote: WindowState['remote'] } & NameMotion) {
  const { pickedCount = 0, feedbackListening = false, feedbackNotice = null } = remote ?? {}
  return (
    // Shut, it's out of the row's gap too.
    <div className="-mr-1 flex">
      <Unfold on={pickedCount > 0 || feedbackNotice !== null} {...motion} className="pr-1">
        {pickedCount === 0 && feedbackNotice ? (
          <PicksNotice key={feedbackNotice.seq} notice={feedbackNotice} />
        ) : pickedCount > 0 ? (
          <Picks
            count={pickedCount}
            listening={feedbackListening}
            error={feedbackNotice?.kind === 'error' ? feedbackNotice.text : null}
          />
        ) : null}
      </Unfold>
    </div>
  )
}

type FeedbackNotice = NonNullable<NonNullable<WindowState['remote']>['feedbackNotice']>

function PicksNotice({ notice }: { notice: FeedbackNotice }) {
  const isError = notice.kind === 'error'
  return (
    <span
      data-remote-feedback-notice={notice.kind}
      role="status"
      aria-live="polite"
      title={notice.text}
      className={cn(
        'no-drag flex h-6 max-w-52 items-center gap-1 rounded-md px-2 text-caption font-medium whitespace-nowrap select-none motion-safe:animate-fade-in motion-reduce:animate-row-fade',
        isError ? 'bg-danger-soft text-danger' : 'bg-success-soft text-success',
      )}
    >
      {!isError && <Check className="size-3 shrink-0" aria-hidden="true" />}
      <span className="truncate">{notice.text}</span>
    </span>
  )
}

function Picks({
  count,
  listening,
  error,
}: {
  count: number
  listening: boolean
  /** Why the last ones couldn't be delivered */
  error: string | null
}) {
  return (
    <span
      data-remote-picks=""
      role="status"
      aria-live="polite"
      title={
        error ??
        (listening
          ? 'An outside agent is listening — click Send or press Enter to deliver'
          : 'Saved for your agent to read via gui_selection')
      }
      className={cn(
        'no-drag flex h-6 items-center gap-1 rounded-md px-2 text-caption font-medium whitespace-nowrap select-none transition-[color,background-color]',
        error ? 'bg-danger-soft text-danger' : 'bg-accent-soft text-accent-text',
      )}
    >
      {listening && !error && (
        <span className="size-1.5 shrink-0 rounded-full bg-success" aria-hidden="true" />
      )}
      <span className="tabular-nums">{count} picked</span>
      {listening ? (
        <>
          <span aria-hidden="true" className="opacity-50">
            ·
          </span>
          <TextButton
            className="px-0.5 text-caption font-semibold text-current"
            onClick={() => gui.submitPickFeedback()}
          >
            Send
          </TextButton>
        </>
      ) : (
        <span className="opacity-70">· Saved</span>
      )}
      <span aria-hidden="true" className="opacity-50">
        ·
      </span>
      <TextButton className="px-0.5 text-caption text-current" onClick={() => gui.clearSelection()}>
        Clear
      </TextButton>
    </span>
  )
}

/** "Show chat" or "Hide chat", by whether it's showing (⌘B). */
function ChatButton({ visible }: { visible: boolean }) {
  return (
    <IconButton
      label={visible ? 'Hide chat' : 'Show chat'}
      shortcut="toggleChat"
      icon={MessageSquare}
      pressed={visible}
      onClick={() => gui.toggleChat()}
      className={HIT_AREA}
    />
  )
}

/** A listed device by what it is, and any size that's no device's as one of its own. */
function viewportIcon(viewport: UprightViewport): IconComponent {
  if (isCustomViewport(viewport)) return Crop
  const device = TOUCH_DEVICES.find(({ id }) => id === viewport)
  if (device) return device.kind === 'phone' ? Smartphone : Tablet
  return VIEWPORT_ICONS[viewport as DeviceViewport]
}

const isPreset = (presets: readonly ViewportPreset[], viewport: string) =>
  presets.some((preset) => preset.viewport === viewport)

/**
 * The size menu: an open canvas frame's own size (`own`) first when it has one, and the size
 * showing when it's no other item's; then the viewports, with their keys, the listed phones and
 * tablets (Devices), the sizes the user added (`presets`) and the phones this machine can show
 * (a canvas has none), and last Rotate and Custom Size….
 */
function viewportItems(
  preview: PreviewState,
  own: CustomViewport | null,
  presets: readonly ViewportPreset[],
) {
  const { target, devices } = preview
  const viewport = upright(preview.viewport)
  const shown = target === 'web' ? `viewport:${viewport}` : `device:${target}`
  const listed = TOUCH_DEVICES.map(({ id, name }) => ({ id: `viewport:${id}`, label: name }))
  const inDevices = listed.some(({ id }) => id === shown)
  // One radio group, with no separator in it: Electron checks a group's first item when none
  // is, and Windows draws every item of a group with a circle. So the size showing always has
  // an item, even when it's none of the others: one deleted in Settings as it showed, or the
  // agent's width the user kept. While it's one of Devices, which has the check, no group.
  const choice = (id: string, label: string, shortcut?: ShortcutId): ToolbarMenuItem => ({
    type: inDevices ? 'checkbox' : 'radio',
    id,
    label,
    shortcut,
    checked: id === shown,
  })
  const size = (id: Viewport) => choice(`viewport:${id}`, viewportSpec(id, presets).name)
  const unlisted = isCustomViewport(viewport) && viewport !== own && !isPreset(presets, viewport)
  return [
    ...(own ? [choice(`viewport:${own}`, viewportSpec(own).name)] : []),
    ...(target === 'web' && unlisted ? [size(viewport)] : []),
    ...VIEWPORTS.map(({ id, name }) => choice(`viewport:${id}`, name, VIEWPORT_SHORTCUTS[id])),
    {
      type: 'submenu',
      label: 'Devices',
      items: listed.map((item) => ({ ...item, type: 'checkbox', checked: item.id === shown })),
    },
    ...presets.filter((preset) => preset.viewport !== own).map((preset) => size(preset.viewport)),
    ...devices.map((kind) => choice(`device:${kind}`, DEVICE_NAMES[kind])),
    { type: 'separator' },
    {
      id: ROTATE_ID,
      label: 'Rotate',
      shortcut: 'rotateViewport',
      enabled: target === 'web' && rotate(viewport) !== null,
    },
    { id: CUSTOM_SIZE_ID, label: 'Custom Size…' },
  ] satisfies ToolbarMenuItem[]
}

function chooseViewport(id: string) {
  if (id === CUSTOM_SIZE_ID) return gui.setViewportSheetOpen(true)
  if (id === ROTATE_ID) return gui.rotateViewport()
  const device = id.replace(/^device:/, '')
  if (isDeviceKind(device)) return gui.setPreviewTarget(device)
  const viewport = id.replace(/^viewport:/, '')
  if (isViewport(viewport) || isCustomViewport(viewport)) gui.setViewport(viewport)
}

/**
 * Quiet, steady presence pill shown while the agent is actively using the preview (in the
 * address field, a canvas frame's toolbar, and focus mode's title bar). It fades in and out
 * with the bar's accent; null while no agent is.
 */
export function PreviewAgentPill({ agent: using }: { agent: PreviewAgentState | null }) {
  // As it was last, through its fade out.
  const [agent, setAgent] = useState(using)
  if (using && using !== agent) setAgent(using)
  const shown = usePresence(using !== null, motionMs('--motion-exit'))
  if (!shown || !agent) return null
  return (
    <span
      data-preview-agent=""
      data-outside={agent.outside ? '' : undefined}
      role="status"
      aria-live="polite"
      // Whole here, as its words are cut where there's no room for them.
      title={`${agent.label}\n${agent.outside ? 'An external agent is using the preview' : 'Your agent is using the preview'}`}
      className={cn(
        'inline-flex h-5 min-w-0 items-center gap-1 rounded-sm bg-accent-soft px-1.5 text-caption font-medium whitespace-nowrap text-accent-text select-none transition-opacity starting:opacity-0',
        using ? 'duration-(--motion-pop)' : 'opacity-0 duration-(--motion-exit)',
      )}
    >
      <Spinner className="size-3 text-accent-text" />
      <span className="truncate">{agent.label}</span>
    </span>
  )
}

/**
 * The preview's size: the viewport showing, as its icon, which opens a menu of the others
 * (⌃1–⌃4 pick one straight away, ⌃5 turns it), and of the phones. A native menu, as it opens
 * over the preview. `own` is a size of its own: an open canvas frame's, or a width the agent is
 * checking (`ownTitle` says which).
 */
function ViewportButton({
  preview,
  presets,
  own = null,
  ownTitle = 'The frame’s size',
  agentChecking = false,
}: {
  preview: PreviewState
  presets: readonly ViewportPreset[]
  own?: CustomViewport | null
  ownTitle?: string
  agentChecking?: boolean
}) {
  const button = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const { target } = preview
  const viewport = upright(preview.viewport)
  const isPhone = isDeviceKind(target)
  const isOwn = !isPhone && viewport === own
  const { name, size } = viewportSpec(preview.viewport, isOwn ? [] : presets)
  // Named, with its size in the tooltip: a size no one named by what it is.
  const detail = size ? `${size.width} × ${size.height}` : 'fills the window'
  const sizeTitle = `${name === detail ? 'Custom size' : name} · ${detail}`
  const current = isPhone
    ? { label: DEVICE_NAMES[target], title: DEVICE_NAMES[target] }
    : isOwn
      ? { label: name, title: `${agentChecking ? 'The agent’s check' : ownTitle} · ${name}` }
      : { label: name, title: `${agentChecking ? 'The agent’s check · ' : ''}${sizeTitle}` }
  return (
    <Button
      ref={button}
      variant="ghost"
      icon={isPhone ? Smartphone : viewportIcon(viewport)}
      trailingIcon={ChevronDown}
      aria-haspopup="menu"
      aria-expanded={open}
      aria-label={`Viewport: ${current.label}`}
      title={current.title}
      // An icon tool like its neighbours: their quiet color, and on while its menu is open.
      className={cn(
        HIT_AREA,
        OPEN,
        'shrink-0 gap-1 px-1.5',
        agentChecking ? 'text-accent-text' : 'text-subtle',
      )}
      onClick={async () => {
        if (!button.current) return
        setOpen(true)
        const items = viewportItems(preview, own, presets)
        const id = await gui.showToolbarMenu(items, menuPoint(button.current))
        setOpen(false)
        if (id) chooseViewport(id)
      }}
    />
  )
}

/**
 * The toolbar's "…": the tools there's no room for, as a native menu under it (a popover in
 * the page would open under the preview). `onChoose` does what was chosen.
 */
function MoreButton({
  items,
  onChoose,
}: {
  items: ToolbarMenuItem[]
  onChoose: (id: string) => void
}) {
  const button = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  return (
    <IconButton
      ref={button}
      id={MORE_ID}
      label="More tools"
      icon={Ellipsis}
      aria-haspopup="menu"
      aria-expanded={open}
      className={cn(HIT_AREA, OPEN)}
      onClick={async () => {
        if (!button.current) return
        setOpen(true)
        const id = await gui.showToolbarMenu(items, menuPoint(button.current))
        setOpen(false)
        if (id) onChoose(id)
      }}
    />
  )
}

/**
 * A canvas's toolbar. On the board: the canvas's menu (and its name, renamed in place), a new
 * frame, and the board's zoom. With a frame open: the way back to the board, the frame's
 * name, and the preview's viewport, screenshot and Select, as for a project. Short of room,
 * tools go into the "…" menu (BOARD_STEPS, FRAME_STEPS).
 */
function BoardToolbar({
  state,
  board,
  named,
}: {
  state: WindowState
  board: BoardState
  named: boolean
}) {
  const { preview } = state
  const uncapturable = captureBlocked(preview, true)
  const capturable = uncapturable === null
  const unheard = voiceBlocked(preview, uncapturable)
  const open = board.frames.find((frame) => frame.id === board.open)
  // The open frame's own size, a choice of its own when it's no device's (tab.ts fitFrame).
  const opened = open ? frameViewport(open) : null
  const own = isCustomViewport(opened) ? opened : null
  const boardView = useBoardView()
  const boardTool = useBoardTool()
  const [renaming, setRenaming] = useState(false)
  const { header, padding, sliding } = useBar(state, named && state.trafficLights)
  const { fit, overflowing, instant } = useToolbarFit(header, open ? FRAME_STEPS : BOARD_STEPS, {
    min: open ? FRAME_NAME_MIN : BOARD_GAP_MIN,
    padding,
    sliding,
    key: open ? 'frame' : 'board',
    content: toggled(preview),
  })
  // Another frame or canvas, like another tab, shows its toggles at once.
  const motion = { instant, scene: `${state.activeTab}:${board.id}:${open?.id ?? ''}` }
  const takeScreenshot: TakeScreenshot = useRef(null)
  const shown = (tool: string) => fit(tool) !== 'hidden'
  useEffect(
    () =>
      gui.onBoardCommand((command) => {
        if (command.type === 'renameBoard') setRenaming(true)
      }),
    [],
  )

  const selection = board.selection.length
  const exportLabel = selection > 1 ? `Export ${selection} frames as PNG` : 'Export as PNG'
  // The frame ⌘D opens to pick in: the one selected, or the only one (tab.ts).
  const canPick = selection === 1 || (!selection && board.frames.length === 1)

  const more: ToolbarMenuItem[] = []
  const section = (...items: ToolbarMenuItem[]) => {
    if (!items.length) return
    if (more.length) more.push({ type: 'separator' })
    more.push(...items)
  }
  if (open) {
    if (!shown('reload'))
      section({ id: 'reload', label: 'Reload Frame', shortcut: 'reload', enabled: !!preview.url })
    if (!shown('viewport')) section(...viewportItems(preview, own, state.viewportPresets))
    section(
      ...(shown('screenshot')
        ? []
        : [
            {
              id: 'screenshot',
              label: 'Screenshot…',
              shortcut: 'screenshot',
              enabled: capturable,
            } as const,
          ]),
      ...(shown('select')
        ? []
        : [
            {
              type: 'checkbox',
              id: 'select',
              label: 'Design Mode',
              shortcut: 'selectElement',
              checked: preview.selecting,
              enabled: capturable,
            } as const,
          ]),
      ...(shown('voice') ? [] : [voiceItem(preview, unheard)]),
    )
  } else {
    if (!shown('section') || !shown('tool'))
      section(
        ...(shown('section')
          ? []
          : [{ id: 'section', label: 'Add Section', enabled: !!selection } as const]),
        ...(shown('tool')
          ? []
          : BOARD_TOOLS.map(
              (tool): ToolbarMenuItem => ({
                type: 'radio',
                id: `tool:${tool.value}`,
                label: tool.label,
                checked: boardTool === tool.value,
              }),
            )),
      )
    if (!shown('export') || !shown('select'))
      section(
        ...(shown('export')
          ? []
          : [
              {
                id: 'export',
                // As the frame's own menu says it (tab.ts).
                label: selection > 1 ? `Export ${selection} Frames as PNG…` : 'Export as PNG…',
                enabled: !!selection,
              } as const,
            ]),
        ...(shown('select')
          ? []
          : [
              {
                id: 'select',
                label: 'Design Mode',
                // ⌘D duplicates on the board; it's Design Mode's once a frame is open.
                enabled: canPick,
              } as const,
            ]),
      )
    if (!shown('zoom') && boardView.camera)
      section(
        { id: 'zoomOut', label: 'Zoom Out' },
        { id: 'zoomFit', label: 'Zoom to Fit' },
        { id: 'zoomIn', label: 'Zoom In' },
      )
  }

  const choose = (id: string) => {
    if (id === 'reload') gui.reload()
    else if (id === 'screenshot') takeScreenshot.current?.()
    else if (id === 'select') gui.toggleSelect()
    else if (id === 'voice') gui.toggleVoice()
    else if (id === 'section') gui.boardAddSection(board.selection)
    else if (id === 'export') gui.boardExport(board.selection)
    else if (id === 'zoomOut') boardView.zoomBy(0.8)
    else if (id === 'zoomIn') boardView.zoomBy(1.25)
    else if (id === 'zoomFit') boardView.fit()
    else if (id.startsWith('tool:')) {
      const tool = BOARD_TOOLS.find((each) => `tool:${each.value}` === id)
      if (tool) setBoardTool(tool.value)
    } else chooseViewport(id)
  }

  const chat = <ChatButton visible={state.chatVisible} />
  const nameShown = named && fit('canvas') !== 'compact'
  const agentEdge = Boolean(open) && preview.agent !== null && !preview.frame
  const showControls = named && state.windowControls
  const rightSidebar = state.sidebarSide === 'right' && state.sidebarWidth > 0

  return (
    <header
      ref={header}
      data-agent-active={agentEdge ? '' : undefined}
      className="drag flex shrink-0 items-center gap-2 border-b-hairline border-line bg-surface preview-agent-bar"
      style={{ height: TOOLBAR_HEIGHT }}
    >
      {showControls && <AppMenuButton />}
      {renaming ? (
        <input
          // biome-ignore lint/a11y/noAutofocus: renaming starts by typing the new name.
          autoFocus
          aria-label="Canvas name"
          spellCheck={false}
          defaultValue={board.name}
          className={`${FIELD_LOOK} no-drag h-7 min-w-20 max-w-64 field-sizing-content shrink-0 px-2 text-small`}
          onFocus={(event) => event.currentTarget.select()}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return
            if (event.key === 'Enter') event.currentTarget.blur()
            if (event.key === 'Escape') {
              event.currentTarget.value = board.name
              event.currentTarget.blur()
            }
          }}
          onBlur={(event) => {
            setRenaming(false)
            const name = event.currentTarget.value.trim()
            if (name && name !== board.name) gui.renameBoard(name)
          }}
        />
      ) : (
        <Button
          variant="ghost"
          icon={Shapes}
          trailingIcon={ChevronDown}
          aria-haspopup="menu"
          aria-label={nameShown ? undefined : 'Canvas menu'}
          title="Canvas menu"
          className={cn(HIT_AREA, 'max-w-64')}
          onClick={(event) => gui.showBoardMenu(menuPoint(event.currentTarget))}
        >
          {nameShown && (
            <span title={board.name} className="min-w-0 truncate text-fg">
              {board.name}
            </span>
          )}
        </Button>
      )}

      {open ? (
        <>
          <Button
            variant="ghost"
            icon={ArrowLeft}
            className={cn(HIT_AREA, 'shrink-0')}
            onClick={() => gui.boardOpenFrame(null)}
          >
            Canvas
          </Button>
          {/* Its size is the caption's, over the frame in the preview. */}
          <p
            data-fit-flex=""
            className="flex min-w-0 flex-1 items-center text-small font-medium text-fg"
          >
            <span className="truncate" title={open.name}>
              {open.name}
            </span>
          </p>
          <PreviewAgentPill agent={preview.agent} />
          {shown('reload') && (
            <IconButton
              label="Reload frame"
              shortcut="reload"
              icon={RotateCw}
              loading={preview.loading}
              disabled={!preview.url}
              onClick={() => gui.reload()}
              className={HIT_AREA}
            />
          )}
          {shown('viewport') && (
            <ViewportButton
              preview={preview}
              presets={state.viewportPresets}
              own={own}
              agentChecking={preview.agentViewport}
            />
          )}
          {/* Mounted with all of them in the "…" menu too: ⇧⌘S opens Screenshot's from here. */}
          <div className="flex shrink-0 items-center gap-1 empty:hidden">
            {shown('select') && (
              <SelectButton
                unavailable={uncapturable}
                selecting={preview.selecting}
                room={fit('select') === 'full'}
                {...motion}
              />
            )}
            {shown('voice') && (
              <VoiceButton
                unavailable={unheard}
                on={preview.voice}
                room={fit('voice') === 'full'}
                {...motion}
              />
            )}
            <ScreenshotButton
              key={motion.scene}
              unavailable={uncapturable}
              hidden={!shown('screenshot')}
              take={takeScreenshot}
            />
          </div>
          {overflowing && <MoreButton items={more} onChoose={choose} />}
          {chat}
        </>
      ) : (
        <>
          <Button
            variant="ghost"
            icon={Plus}
            trailingIcon={ChevronDown}
            aria-haspopup="menu"
            className={cn(HIT_AREA, 'shrink-0')}
            onClick={(event) => gui.showAddFrameMenu(menuPoint(event.currentTarget))}
          >
            Frame
          </Button>
          {shown('section') && (
            <IconButton
              label="Add section"
              title={
                selection
                  ? 'Add a section around the selected frames'
                  : 'Select frames first to group them in a section'
              }
              shortcut="canvasSection"
              icon={Group}
              disabled={!selection}
              onClick={() => gui.boardAddSection(board.selection)}
              className={HIT_AREA}
            />
          )}
          {shown('tool') && (
            <SegmentedControl
              label="Tool"
              segments={BOARD_TOOLS}
              value={boardTool}
              onChange={setBoardTool}
              iconOnly
              className="shrink-0"
            />
          )}
          <div data-fit-flex="" className="min-w-0 flex-1" />
          {(shown('export') || shown('select')) && (
            <div className="flex shrink-0 items-center gap-1">
              {shown('export') && (
                <IconButton
                  label={exportLabel}
                  title={selection ? undefined : 'Select a frame to export as PNG'}
                  shortcut="canvasExport"
                  icon={ImageDown}
                  disabled={!selection}
                  onClick={() => gui.boardExport(board.selection)}
                  className={HIT_AREA}
                />
              )}
              {shown('select') && (
                <IconButton
                  label="Design mode"
                  title={
                    canPick ? 'Open frame in Design mode' : 'Select one frame to use Design mode'
                  }
                  icon={MousePointer2}
                  disabled={!canPick}
                  onClick={() => gui.toggleSelect()}
                  className={HIT_AREA}
                />
              )}
            </div>
          )}
          {shown('zoom') && (
            // Its place is kept until the board has a camera, so nothing beside it moves then.
            <div
              aria-hidden={!boardView.camera || undefined}
              className={cn('flex shrink-0 items-center gap-1', !boardView.camera && 'invisible')}
            >
              <IconButton
                label="Zoom out"
                shortcut="zoomOut"
                icon={Minus}
                onClick={() => boardView.zoomBy(0.8)}
                className={HIT_AREA}
              />
              <ZoomPercent
                zoom={boardView.camera?.zoom ?? 1}
                action="zoom to fit"
                title="Zoom to fit"
                onClick={() => boardView.fit()}
              />
              <IconButton
                label="Zoom in"
                shortcut="zoomIn"
                icon={Plus}
                onClick={() => boardView.zoomBy(1.25)}
                className={HIT_AREA}
              />
            </div>
          )}
          {overflowing && <MoreButton items={more} onChoose={choose} />}
          {chat}
        </>
      )}
      {showControls && !rightSidebar && <WindowControls maximized={state.maximized} divider />}
    </header>
  )
}

/**
 * Opens the project menu (open, recent projects, switch app, reveal). It names the project,
 * unless the tab row does already, then its branch, quieter and read only (Git is the agent's
 * and the terminal's), so a switch doesn't go unnoticed: "gui · main". Short of room, the
 * branch goes, then the name; long ones end in "…", and the tooltip has them whole. In a
 * repository with more than one worktree, the branch's name is a button of its own
 * (WorktreeButton), and new commits on its remote are another, after it (PullButton).
 */
function ProjectMenuButton({
  state,
  named,
  branched,
  pull,
}: {
  state: WindowState
  named: boolean
  /** Room for the branch's name */
  branched: boolean
  /** The branch's new commits, after its name; null while there's no room for them */
  pull: Pick<ComponentProps<typeof PullButton>, 'pull' | 'agentWorking' | 'scene'> | null
}) {
  const { project } = state
  const button = useRef<HTMLButtonElement>(null)
  const place = useRef<HTMLDivElement>(null)
  const [near, setNear] = useState(false)
  const [held, setHeld] = useState(false)
  // Commits that go at once from under the pointer send no pointerleave: only what's there now
  // hears of the pointer.
  useEffect(() => {
    if (!near) return
    const over = ({ target }: PointerEvent) => {
      if (!(target instanceof Node && place.current?.contains(target))) setNear(false)
    }
    window.addEventListener('pointerover', over)
    return () => window.removeEventListener('pointerover', over)
  }, [near])
  useEffect(() => {
    if (!held) return
    const release = () => setHeld(false)
    window.addEventListener('pointerup', release)
    window.addEventListener('pointercancel', release)
    window.addEventListener('blur', release)
    return () => {
      window.removeEventListener('pointerup', release)
      window.removeEventListener('pointercancel', release)
      window.removeEventListener('blur', release)
    }
  }, [held])
  // The monorepo app being previewed
  const app = project?.appDir && fileName(project.appDir)
  const name = project ? `${project.name}${app ? ` / ${app}` : ''}` : 'Gui'
  const branch = project && state.branch ? (state.branch.branch ?? 'No branch') : null
  const shown = { name: named, branch: branch !== null && branched }
  // The project and branch whole, for when the line is cut short or left out.
  const full = [name, branch].filter(Boolean).join(' · ')
  const worktrees = shown.branch && state.branch?.worktrees === true
  const menu = (
    <Button
      ref={button}
      variant="ghost"
      icon={state.remote ? Globe : Folder}
      trailingIcon={ChevronDown}
      aria-haspopup="menu"
      aria-label={shown.name || (shown.branch && !worktrees) ? undefined : 'Project menu'}
      title={project ? full : 'Project menu'}
      className={cn(
        HIT_AREA,
        // The room PullButton takes before the chevron, on top of what the names may.
        'max-w-[calc(--spacing(120)+var(--pull-room,0px))] *:last:ml-(--pull-room)',
      )}
      onClick={(event) => gui.showProjectMenu(menuPoint(event.currentTarget))}
    >
      {(shown.name || shown.branch) && (
        // One line that ends in "…" once, where it runs out: the branch gives way before the
        // name, so the project always reads first.
        <span className="block truncate font-normal text-subtle [anchor-name:--project-line]">
          {shown.name && (
            <>
              <span className="font-medium text-fg">{project?.name ?? 'Gui'}</span>
              {app && ` / ${app}`}
            </>
          )}
          {shown.branch && (
            // With a button of its own over it, the branch is that button's to say.
            <span aria-hidden={worktrees || undefined}>
              {shown.name && (
                <span aria-hidden="true" className="mx-1.5">
                  ·
                </span>
              )}
              <span className="sr-only">{shown.name ? ', branch ' : 'Branch '}</span>
              <span className="tabular-nums [anchor-name:--project-branch] group-has-[[data-worktrees]:hover]/project:text-fg">
                {branch}
              </span>
            </span>
          )}
        </span>
      )}
    </Button>
  )
  return (
    <div
      ref={place}
      className="group/project relative flex"
      onPointerEnter={() => setNear(true)}
      onPointerLeave={() => setNear(false)}
      onPointerDown={() => setHeld(true)}
    >
      {menu}
      {worktrees && <WorktreeButton branch={branch} />}
      {pull && shown.branch && (
        <PullButton {...pull} branch={branch} held={held} near={near} project={button} />
      )}
    </div>
  )
}

/**
 * Over the branch's name in the project button, so nothing in the bar moves or looks different
 * until it's pointed at: opens the repository's worktrees, the current one checked, to go to
 * another in a tab of its own. As wide as the name is drawn: a long one ends with its line.
 */
function WorktreeButton({ branch }: { branch: string | null }) {
  return (
    <button
      type="button"
      data-worktrees=""
      aria-haspopup="menu"
      aria-label={`Switch worktree: ${branch}`}
      title={`Switch worktree: ${branch}`}
      className={cn(
        CONTROL,
        'absolute inset-y-0 left-[calc(anchor(--project-branch_left)-4px)] right-[calc(max(anchor(--project-branch_right),anchor(--project-line_right))-4px)] hover:bg-hover',
        'before:absolute before:inset-x-0 before:-inset-y-1 before:no-drag',
      )}
      onClick={(event) => gui.showWorktreeMenu(menuPoint(event.currentTarget))}
    />
  )
}

/**
 * Why the capture tools (Screenshot, Record, Select) can't be used just now, or null when they
 * can; a phone needs the app `up` (Record has none of a phone). They stay in the tab order then, aria-disabled, with this as their tooltip, so the
 * keyboard reaches them and hears why rather than skipping a dimmed button.
 */
function captureBlocked(
  preview: PreviewState,
  board: boolean,
  up = true,
  remote = false,
  allowWebsite = false,
): string | null {
  if (preview.target !== 'web') {
    if (!up) return 'Start your app first'
    return preview.device.status === 'running'
      ? null
      : `The ${DEVICE_NOUNS[preview.target]} isn’t running`
  }
  if (preview.website) return allowWebsite ? null : OWN_APP_ONLY
  if (!preview.visible)
    return board
      ? 'Open a frame first'
      : remote
        ? 'Waiting for the remote preview to load'
        : 'Start your app first'
  if (!preview.selectable) return OWN_APP_ONLY
  return null
}

/** Which of the toolbar's toggles are on: their names open and close with it. */
const toggled = (preview: PreviewState) =>
  `${preview.rulers}:${preview.selecting}:${preview.voice}:${preview.target}`

/** How what opens beside a tool follows the toolbar (Unfold's `instant` and `scene`). */
interface NameMotion {
  instant: boolean
  scene: string
}

/**
 * The rulers and guides over the preview, on or off (⇧R, View → Rulers), named "Rulers" while
 * on; a phone has none, nor does a website the agent opened (`unavailable` says which).
 */
function RulersButton({
  on,
  unavailable,
  room,
  ...motion
}: { on: boolean; unavailable: string | null; room: boolean } & NameMotion) {
  return (
    <ToolToggle
      tool="rulers"
      label="Rulers"
      name="Rulers"
      shortcut="rulers"
      icon={Ruler}
      on={on && unavailable === null}
      room={room}
      unavailable={unavailable}
      onToggle={() => gui.toggleRulers()}
      {...motion}
    />
  )
}

/** Design mode, the toolbar's main tool: solid accent while on, and named "Design". */
function SelectButton({
  unavailable,
  selecting,
  room,
  ...motion
}: {
  unavailable: string | null
  selecting: boolean
  room: boolean
} & NameMotion) {
  return (
    <ToolToggle
      tool="select"
      label="Design mode"
      name="Design"
      shortcut="selectElement"
      icon={MousePointer2}
      on={selecting}
      accent
      room={room}
      unavailable={unavailable}
      onToggle={() => gui.toggleSelect()}
      onNear={() => gui.readyPick()}
      {...motion}
    />
  )
}

/**
 * Why Voice mode can't be turned on here, or null: this computer can't hear, the preview
 * shows a phone, or Design mode couldn't start either.
 */
function voiceBlocked(preview: PreviewState, uncapturable: string | null) {
  if (preview.voiceUnavailable) return preview.voiceUnavailable
  if (preview.target !== 'web') return NOT_ON_PHONE
  return uncapturable
}

/** Voice mode in the "…" menu, under Design Mode; turning it off always works. */
function voiceItem(preview: PreviewState, unavailable: string | null): ToolbarMenuItem {
  return {
    type: 'checkbox',
    id: 'voice',
    label: 'Voice Mode',
    shortcut: 'voiceMode',
    checked: preview.voice,
    enabled: preview.voice || unavailable === null,
  }
}

/**
 * Voice mode: Design mode with the microphone, which turns Design mode on with it. Accent
 * while on, as Design mode, and named "Voice".
 */
function VoiceButton({
  unavailable,
  on,
  room,
  ...motion
}: { unavailable: string | null; on: boolean; room: boolean } & NameMotion) {
  return (
    <ToolToggle
      tool="voice"
      label="Voice mode"
      name="Voice"
      shortcut="voiceMode"
      icon={Mic}
      on={on}
      accent
      room={room}
      unavailable={unavailable}
      onToggle={() => gui.toggleVoice()}
      onNear={() => gui.readyPick()}
      {...motion}
    />
  )
}

/** Opens the screenshot menu, for a "…" menu that holds Screenshot. */
type TakeScreenshot = RefObject<(() => void) | null>

/**
 * Opens the screenshot menu under itself, from a click or ⇧⌘S; briefly shows a check once
 * something was done, and says so when only part of the page was copied.
 */
function ScreenshotButton({
  unavailable,
  hidden = false,
  take,
}: {
  unavailable: string | null
  /**
   * In the "…" menu: not drawn, but `take` and ⇧⌘S still open its menu (under the "…", or the
   * window), and it still says when only part was copied
   */
  hidden?: boolean
  take: TakeScreenshot
}) {
  const root = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  // A new object per result, so a second screenshot restarts the timer.
  const [done, setDone] = useState<{ label: string } | null>(null)
  const [part, setPart] = useState<{ text: string; title: string } | null>(null)

  useEffect(() => {
    if (!done) return
    const timer = setTimeout(() => setDone(null), DONE_MS)
    return () => clearTimeout(timer)
  }, [done])

  // Main beeps when there's nothing to capture, so this asks even while the button is disabled.
  // Hidden, its menu opens under the "…" that holds it.
  useEffect(() => {
    const open = async () => {
      const anchor = button.current ?? document.querySelector<HTMLElement>(`#${MORE_ID}`)
      const result = await gui.takeScreenshot(anchor ? menuPoint(anchor) : undefined)
      if (!result) return
      const whole = typeof result === 'string'
      setDone(whole ? { label: SCREENSHOT_DONE[result] } : null)
      setPart(whole ? null : partCopied(result))
    }
    take.current = () => void open()
    const off = gui.onCommand((command) => {
      if (command === 'screenshot') void open()
    })
    return () => {
      take.current = null
      off()
    }
  }, [take])

  if (hidden && !part) return null
  return (
    <div ref={root} className="no-drag flex min-w-0 items-center">
      {!hidden && (
        <IconButton
          ref={button}
          label="Screenshot"
          shortcut="screenshot"
          // The tooltip says what it did, for a moment.
          title={done?.label ?? unavailable ?? undefined}
          icon={done ? Check : Camera}
          className={HIT_AREA}
          aria-disabled={unavailable !== null || undefined}
          onClick={() => unavailable === null && take.current?.()}
        />
      )}
      <span aria-live="polite" className="sr-only">
        {done?.label}
      </span>
      {part && (
        <ToolbarNotice text={part.text} tool={root} onDismiss={() => setPart(null)}>
          <NoticeText title={part.title}>{part.text}</NoticeText>
        </ToolbarNotice>
      )}
    </div>
  )
}

const ADDRESS_ID = 'preview-address'

/**
 * A control inside the address field, at its end: 20px tall, 4px in from the field's edge,
 * quiet until pointed at. Back, Forward, Reload, the page's zoom, Back to your app.
 */
const IN_FIELD = cn(
  HIT_AREA,
  'no-drag flex h-5 shrink-0 items-center rounded-sm text-subtle transition-[color,background-color,opacity] hover:bg-hover hover:text-fg disabled:opacity-40',
  PRESS,
)

/**
 * In the address field while the agent has a website open in the preview: closes it (and
 * clears its signed-out session), and the user's app shows again.
 */
function BackToApp() {
  return (
    <button
      type="button"
      onClick={() => gui.backToApp()}
      className={cn(IN_FIELD, 'px-1.5 text-caption font-medium text-fg')}
    >
      Back to your app
    </button>
  )
}

/**
 * A zoom level as a ghost button that sets it back: the canvas's (to fit, between its zoom
 * buttons), and the preview's while zoomed away from fit (`inField`: in the address field,
 * like a browser's). A device frame's label shows its own.
 */
function ZoomPercent({
  zoom,
  action,
  title,
  inField = false,
  shortcut,
  onClick,
}: {
  zoom: number
  /** What a click does, after the level in its name: "zoom to fit" */
  action: string
  title: string
  inField?: boolean
  shortcut?: ShortcutId
  onClick: () => void
}) {
  const percent = Math.round(zoom * 100)
  return (
    <button
      type="button"
      aria-label={`Zoom ${percent}%, ${action}`}
      title={shortcut ? withShortcut(title, shortcut) : title}
      aria-keyshortcuts={shortcut && ariaShortcut(shortcut)}
      onClick={onClick}
      className={
        inField
          ? cn(IN_FIELD, 'px-1.5 text-caption font-medium tabular-nums')
          : cn(
              HIT_AREA,
              'no-drag flex h-7 min-w-12 shrink-0 items-center justify-center rounded-md px-1.5 text-caption font-medium text-subtle tabular-nums transition-[color,background-color,opacity] hover:bg-hover hover:text-fg',
              PRESS,
            )
      }
    >
      {percent}%
    </button>
  )
}

/**
 * Focuses the address field with its text selected (⇧⌘L, "Enter address"), once it's on
 * screen: the toolbar can be on its way back.
 */
export function focusAddressBar(frames = FOCUS_FRAMES) {
  const field = document.getElementById(ADDRESS_ID)
  if (field instanceof HTMLInputElement) {
    field.focus()
    field.select()
  } else if (frames > 0) {
    requestAnimationFrame(() => focusAddressBar(frames - 1))
  }
}

/**
 * The preview's address, led by the dev server's status: a dot that opens the dev-server menu
 * (restart, stop, logs, open in browser). Until there's a page to show the field says what
 * the server is doing rather than a made-up address. A light fill in the toolbar, the field's
 * own look while editing.
 *
 * Its end holds the page's controls, as Safari's does Reload: Back and Forward only while
 * there's somewhere to go, then Reload once there's a page. They come and go at the field's
 * end, in room the address doesn't use, so neither the field's edges nor the address move.
 */
function AddressBar({ state }: { state: WindowState }) {
  const { preview, devServer, project, setup } = state
  // The app's on a phone: its address to read, and Reload. A website is out of sight then.
  const phone = preview.target !== 'web' && appUp(state)
  const website = preview.target === 'web' ? preview.website : null
  // A website the agent opened has no history of the app's; Back to your app leaves it.
  const back = preview.target === 'web' && website === null && preview.canGoBack
  const forward = preview.target === 'web' && website === null && preview.canGoForward
  const reloadable = phone ? preview.device.status === 'running' : !!preview.url || website !== null
  // While focused, the field shows the user's draft; otherwise it follows navigation.
  const [draft, setDraft] = useState<string | null>(null)
  // The address of what's on screen, or being loaded, or failed to load: the website the agent
  // opened over the app, while it's there.
  const url = phone
    ? (state.remote?.url ?? devServer.url ?? preview.url)
    : (website ??
      (preview.visible || preview.loading || preview.error
        ? (preview.url ?? state.remote?.url ?? null)
        : (state.remote?.url ?? null)))
  const value = draft ?? url ?? ''
  const { status, label } = serverStatus(state)
  // Like the canvas: without a dev script (or an app picked), the address is the way in.
  const attached = devServer.attached || isAttachedProject(project)
  const attachedUrl = isAttachedProject(project) ? project.custom.url : devServer.url
  const noCommand = !hasDevServerConfig(project) && !project?.staticSite && !setup?.apps
  const placeholder = state.remote
    ? state.remote.origin
    : devServer.status === 'idle' && noCommand
      ? 'Enter your app’s address'
      : label
  const running = devServer.status === 'running' || devServer.status === 'starting'
  // Name the dev server and its menu actions clearly so hovering the status button explains
  // how to restart, stop, or inspect logs.
  const serverActions = attached
    ? running
      ? 'Disconnect, logs'
      : 'Connect, logs'
    : running
      ? 'Restart, stop, logs'
      : !setup?.wsl && (hasDevServerConfig(project) || project?.staticSite)
        ? 'Start, logs'
        : 'Show logs'
  const tooltip = state.remote
    ? `${label}\n${state.remote.origin}`
    : attached
      ? `Dev server: ${label}\n${[attachedUrl, serverActions].filter(Boolean).join(' · ')}`
      : `Dev server: ${label}\n${[devServer.command, serverActions].filter(Boolean).join(' · ')}`

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (value.trim() && !phone) gui.navigate(value)
    setDraft(null)
    event.currentTarget.querySelector('input')?.blur()
  }

  return (
    <div data-fit-flex="" className="flex min-w-0 flex-1 items-center justify-center">
      <form
        onSubmit={submit}
        className="no-drag w-full max-w-100 min-w-0"
        // Centered as if the toggles' names (tool-toggle.tsx) were closed and the branch had no
        // new commits (pull-button.tsx), while there's room either side of it: either of them
        // opening or closing leaves the field where it is.
        style={ADDRESS_KEEPS_PLACE}
      >
        <Input
          id={ADDRESS_ID}
          aria-label="App address"
          title={withShortcut('App address', 'focusAddress')}
          aria-keyshortcuts={ariaShortcut('focusAddress')}
          // In the UI's own font, as the status in its place is: regular, with even digits.
          className="tabular-nums"
          value={value}
          spellCheck={false}
          readOnly={phone}
          placeholder={placeholder}
          onChange={(event) => setDraft(event.target.value)}
          onFocus={(event) => {
            setDraft(url ?? '')
            event.target.select()
          }}
          onBlur={() => setDraft(null)}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && !event.nativeEvent.isComposing) event.currentTarget.blur()
          }}
          trailing={
            // Short of room, the agent's label gives way, not the buttons after it: they'd lie
            // over the tools beside the field.
            <span className="flex min-w-0 items-center gap-1 pr-1 pl-1.5">
              <PreviewAgentPill agent={draft === null ? preview.agent : null} />
              {website ? (
                <BackToApp />
              ) : (
                preview.target === 'web' &&
                appUp(state) &&
                (preview.frame ? preview.frame.zoomed : preview.zoom !== 1) && (
                  <ZoomPercent
                    inField
                    zoom={preview.frame ? preview.frame.scale : preview.zoom}
                    action="zoom to fit"
                    title="Zoom to fit"
                    onClick={() => gui.fitPreview()}
                  />
                )
              )}
              {back && (
                <IconButton
                  size="xs"
                  className={HIT_AREA}
                  label="Back"
                  shortcut="back"
                  icon={ArrowLeft}
                  onClick={() => gui.back()}
                />
              )}
              {forward && (
                <IconButton
                  size="xs"
                  className={HIT_AREA}
                  label="Forward"
                  shortcut="forward"
                  icon={ArrowRight}
                  onClick={() => gui.forward()}
                />
              )}
              {reloadable && (
                <IconButton
                  size="xs"
                  className={HIT_AREA}
                  label="Reload preview"
                  shortcut="reload"
                  icon={RotateCw}
                  loading={!phone && preview.loading && website === null}
                  onClick={() => gui.reload()}
                />
              )}
            </span>
          }
          leading={
            // A compact menu button around the status dot + chevron so the dev-server menu
            // (restart, stop, logs) reads clearly as clickable while staying quiet beside the URL.
            <button
              type="button"
              aria-label={state.remote ? `Remote preview: ${label}` : `Dev server: ${label}`}
              aria-haspopup="menu"
              title={tooltip}
              onClick={(event) => gui.showDevServerMenu(menuPoint(event.currentTarget))}
              className={`group no-drag flex h-full shrink-0 items-center pr-1.5 pl-1 outline-none ${PRESS}`}
            >
              <span className="flex h-5 items-center gap-0.5 rounded-sm pr-1 pl-1.5 text-subtle transition-[color,background-color,opacity] group-hover:bg-hover group-hover:text-fg group-focus-visible:outline-2 group-focus-visible:outline-offset-0 group-focus-visible:outline-muted">
                <StatusDot status={status} />
                <ChevronDown
                  className="pointer-events-none size-3 shrink-0 opacity-70 transition-opacity group-hover:opacity-100"
                  aria-hidden="true"
                />
              </span>
            </button>
          }
        />
      </form>
    </div>
  )
}
