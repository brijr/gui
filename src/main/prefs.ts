import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { app } from 'electron'
import { MAX_TRUSTED_REMOTE_ORIGINS } from '../shared/bounded'
import { isPreviewTarget, type PreviewTarget } from '../shared/device'
import { DRAWER_HEIGHT } from '../shared/layout'
import { currentModelValue, parseRecents, withRecent } from '../shared/recent-models'
import {
  type AgentId,
  currentAgentId,
  customSize,
  DEFAULT_AGENT_ID,
  isAgentId,
  isKeepAwakeMode,
  type KeepAwakeMode,
  MAX_VIEWPORT_PRESETS,
  type PanelCorner,
  type RecentModel,
  type RulerGuide,
  type ViewportPreset,
  viewportPreset,
  type WhileWorking,
} from '../shared/types'
import { asidePath, readKeptSync, replaceFileSync } from './atomic-file'
import { CoalescedFile, diskFile } from './coalesced-file'
import { parseRemotePreviewUrl } from './remote-url'

export interface ChatSize {
  width: number
  height: number
}

export interface Prefs {
  agentId: AgentId
  /**
   * `agentId` is settled: the user picked it, or put it to work. False only from Gui's first start
   * until then (first-agent.ts). A file without it is from a version that didn't ask, and counts
   * as settled: whoever uses Gui already is never asked, nor switched to another agent.
   */
  agentChosen: boolean
  /** The chat is the window's sidebar rather than a floating panel. */
  chatSidebar: boolean
  chatSidebarSide: 'left' | 'right'
  /** The floating chat panel's size, without its shadow margin; windows clamp it to fit */
  chatSize: ChatSize
  /** The sidebar's width */
  chatSidebarWidth: number
  /** The drawer's terminal area, as tall as the user dragged it; windows clamp it to fit */
  drawerHeight: number
  /** The canvas corner the floating chat panel was last dropped in; new tabs start there */
  chatCorner: PanelCorner
  /** The app each monorepo previews: project root → app dir relative to it */
  apps: Record<string, string>
  /** Agents switched off in Settings; everything installed is on by default */
  disabledAgents: AgentId[]
  /** The model and effort the user chose per agent: agent → the agent's config id → value */
  agentSettings: Record<AgentId, Record<string, string>>
  /** The models the user picked or sent a message on, newest first (ChatMeta.recentModels) */
  recentModels: RecentModel[]
  /** Project roots the user switched Auto mode off for; every other project is in Auto (see ChatMeta.autoApprove) */
  askRoots: string[]
  /** Linked worktrees the user explicitly switched to Auto mode, overriding an Ask-mode main checkout */
  autoRoots: string[]
  /**
   * The user has had Auto mode explained in full, under the message box, as they sent their
   * first message with it on. From then on the Auto control's tooltip explains it.
   */
  autoNoteSeen: boolean
  /** Installed copies send a report when Gui itself fails (crash-reports.ts) */
  crashReports: boolean
  /** Installed copies send anonymous usage events (analytics.ts) */
  shareUsage: boolean
  /** What Enter does while the agent works (ChatMeta.whileWorking) */
  whileWorking: WhileWorking
  keepAwakeMode: KeepAwakeMode
  /** The rulers and guides over the preview are showing (⇧R) */
  rulers: boolean
  /** Preview sizes the user added (Custom Size…), in the order added; Settings deletes them */
  viewportPresets: ViewportPreset[]
  /** Each project's ruler guides, by project root; kept here, never in the project */
  guides: Record<string, RulerGuide[]>
  /** What each project's preview was last chosen to be, by project root */
  previewTargets: Record<string, PreviewTarget>
  /** Agents outside Gui may use its tools (outside-agents.ts); off until the user turns it on */
  outsideAgents: boolean
  /** Opt-in: allow this machine's Tailscale hostname in outside MCP Host header checks */
  outsideAgentsTailscale: boolean
  /** Opt-in: skip bearer token for Tailscale Serve requests signed in as this machine's Tailscale user */
  outsideAgentsTailscaleTrustSelf: boolean
  /** Remote preview origins approved for `gui_open_url` without asking again */
  trustedRemoteOrigins: string[]
  /** Where the last new canvas went, where New Canvas's sheet starts; null for Gui's own data */
  canvasFolder: string | null
  /**
   * Canvases opened from a project's menu that are kept outside the project, by project root,
   * newest first; its menu lists them with the ones in its folder (project-canvases.ts)
   */
  projectCanvases: Record<string, string[]>
  /** Canvases (their folders) committed to their git repo after each turn, without asking */
  commitAfterTurn: string[]
  /** A system notification when a card waits on the user away from its chat (waiting-notice.ts) */
  notifyWhenWaiting: boolean
  /** A system notification when an agent finishes a thread away from its chat (waiting-notice.ts) */
  notifyWhenDone: boolean
  /** Soft synthesized chimes when an agent finishes, asks for input, or stops with an error */
  soundEffects: boolean
  /**
   * The version Gui last quit to install while nobody was using it (updates.ts). A Gui that
   * isn't on it doesn't quit for it again; cleared once it no longer applies.
   */
  idleQuitFor: string | null
  /** The user said Not Now to moving Gui to the Applications folder (move-to-applications.ts) */
  moveDeclined: boolean
  /** The user continued without a Gui account, so the start screen doesn't ask for one (account.ts) */
  withoutAccount: boolean
}

const DEFAULTS: Prefs = {
  agentId: DEFAULT_AGENT_ID,
  agentChosen: true,
  chatSidebar: false,
  chatSidebarSide: 'left',
  chatSize: { width: 360, height: 520 },
  chatSidebarWidth: 380,
  drawerHeight: DRAWER_HEIGHT.default,
  chatCorner: { x: 'left', y: 'bottom' },
  apps: {},
  disabledAgents: [],
  agentSettings: {},
  recentModels: [],
  askRoots: [],
  autoRoots: [],
  autoNoteSeen: false,
  crashReports: true,
  shareUsage: true,
  whileWorking: 'queue',
  keepAwakeMode: 'off',
  rulers: false,
  viewportPresets: [],
  guides: {},
  previewTargets: {},
  outsideAgents: false,
  outsideAgentsTailscale: false,
  outsideAgentsTailscaleTrustSelf: false,
  trustedRemoteOrigins: [],
  canvasFolder: null,
  projectCanvases: {},
  commitAfterTurn: [],
  notifyWhenWaiting: true,
  notifyWhenDone: true,
  soundEffects: true,
  idleQuitFor: null,
  moveDeclined: false,
  withoutAccount: false,
}
/** More guides than anyone draws; keeps a damaged file from making thousands of views. */
export const MAX_GUIDES = 50
/** The canvases kept outside a project that its menu goes on listing. */
const MAX_KEPT_CANVASES = 10
/** Anything outside this isn't a size a window could have set. */
const MAX_LENGTH = 10_000
const file = () => join(app.getPath('userData'), 'prefs.json')
let cached: Prefs | null = null
/** The file is there, but couldn't be read (`getPrefs`). */
let unread = false

export const prefsEvents = new EventEmitter<{ change: [prefs: Prefs] }>()
// Every open chat listens.
prefsEvents.setMaxListeners(0)

function stringRecord(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  )
}

function agentSettings(value: unknown): Prefs['agentSettings'] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  return Object.fromEntries(
    Object.entries(value)
      .filter(([id]) => isAgentId(id))
      .map(([id, settings]) => [
        id,
        Object.fromEntries(
          Object.entries(stringRecord(settings)).map(([key, saved]) => [
            key,
            currentModelValue(id, saved),
          ]),
        ),
      ]),
  )
}

/** Absolute paths, each once. */
function roots(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const paths = value.filter((path): path is string => typeof path === 'string' && isAbsolute(path))
  return [...new Set(paths)]
}

/** Valid remote preview origins (`scheme://host[:port]`), each once. */
function isValidRemoteOrigin(value: string): boolean {
  try {
    return parseRemotePreviewUrl(value).origin === value
  } catch {
    return false
  }
}

function remoteOrigins(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const origins = value.filter(
    (origin): origin is string => typeof origin === 'string' && isValidRemoteOrigin(origin),
  )
  return [...new Set(origins)].slice(-MAX_TRUSTED_REMOTE_ORIGINS)
}

/** Each project's guides, the well-formed ones only. */
function guides(value: unknown): Prefs['guides'] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const valid = (guide: unknown): guide is RulerGuide => {
    const { axis, at } = (guide ?? {}) as Record<string, unknown>
    return (
      (axis === 'x' || axis === 'y') && typeof at === 'number' && Math.abs(at) <= MAX_LENGTH * 10
    )
  }
  return Object.fromEntries(
    Object.entries(value)
      .filter(
        ([root, list]) => (isAbsolute(root) || isValidRemoteOrigin(root)) && Array.isArray(list),
      )
      .map(([root, list]) => [
        root,
        (list as unknown[])
          .filter(valid)
          .slice(0, MAX_GUIDES)
          .map(({ axis, at }) => ({ axis, at })),
      ]),
  )
}

function projectCanvases(value: unknown): Prefs['projectCanvases'] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  return Object.fromEntries(
    Object.entries(value)
      .filter(([root]) => isAbsolute(root))
      .map(([root, list]) => [root, roots(list).slice(0, MAX_KEPT_CANVASES)]),
  )
}

function previewTargets(value: unknown): Prefs['previewTargets'] {
  return Object.fromEntries(
    Object.entries(stringRecord(value)).filter(
      (entry): entry is [string, PreviewTarget] =>
        isAbsolute(entry[0]) && isPreviewTarget(entry[1]),
    ),
  )
}

function length(value: unknown, fallback: number) {
  return typeof value === 'number' && value > 0 && value <= MAX_LENGTH
    ? Math.round(value)
    : fallback
}

/**
 * The floating panel's size before it shrank to today's default. Every saved prefs file has
 * a size, whether or not the user ever resized the panel, so this one reads as the default.
 */
const OLD_DEFAULT_CHAT_SIZE = { width: 400, height: 640 }

function chatSize(value: unknown): ChatSize {
  const size = value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
  if (size.width === OLD_DEFAULT_CHAT_SIZE.width && size.height === OLD_DEFAULT_CHAT_SIZE.height) {
    return { ...DEFAULTS.chatSize }
  }
  return {
    width: length(size.width, DEFAULTS.chatSize.width),
    height: length(size.height, DEFAULTS.chatSize.height),
  }
}

function panelCorner(value: unknown, fallback: PanelCorner): PanelCorner {
  const corner = value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
  return {
    x: corner.x === 'left' || corner.x === 'right' ? corner.x : fallback.x,
    y: corner.y === 'top' || corner.y === 'bottom' ? corner.y : fallback.y,
  }
}

/** The presets a hand-edited file holds that the menu can offer, one per size. */
function viewportPresets(value: unknown): ViewportPreset[] {
  if (!Array.isArray(value)) return []
  const presets = new Map<string, ViewportPreset>()
  for (const each of value) {
    if (!each || typeof each !== 'object') continue
    const { name, viewport } = each as Record<string, unknown>
    const size = customSize(viewport)
    const preset = size && viewportPreset(name, size.width, size.height)
    if (preset && !presets.has(preset.viewport)) presets.set(preset.viewport, preset)
  }
  return [...presets.values()].slice(0, MAX_VIEWPORT_PRESETS)
}

const defaults = (): Prefs => ({
  ...DEFAULTS,
  chatSize: { ...DEFAULTS.chatSize },
  chatCorner: { ...DEFAULTS.chatCorner },
  apps: {},
  agentSettings: {},
  recentModels: [],
  askRoots: [],
  autoRoots: [],
  viewportPresets: [],
  guides: {},
  previewTargets: {},
  projectCanvases: {},
  trustedRemoteOrigins: [],
})

/** Whether Gui has opened a project (recent.ts), as it can with no preference ever saved. */
const usedBefore = () => existsSync(join(app.getPath('userData'), 'recent-projects.json'))

/**
 * Whether what the user chose is unknown, because their file couldn't be read. Until Gui quits
 * it goes by the defaults and what they change meanwhile, keeps none of it, and asks where they
 * may have said to (auto-approve.ts): the file stays as it is, for the next launch.
 */
export function prefsUnread() {
  getPrefs()
  return unread
}

export function getPrefs(): Prefs {
  if (cached) return cached
  let text: string | null
  try {
    text = readKeptSync(file())
  } catch (error) {
    console.error('[gui] couldn’t read the preferences, so they stay as they are', error)
    unread = true
    // They may have switched these off, and what's sent can't be taken back.
    cached = { ...defaults(), crashReports: false, shareUsage: false }
    return cached
  }
  if (text === null) {
    cached = { ...defaults(), agentChosen: usedBefore() }
    return cached
  }
  try {
    const parsed = JSON.parse(text) as Partial<Prefs>
    cached = {
      agentId: currentAgentId(parsed.agentId) ?? DEFAULT_AGENT_ID,
      agentChosen: parsed.agentChosen !== false,
      chatSidebar:
        typeof parsed.chatSidebar === 'boolean' ? parsed.chatSidebar : DEFAULTS.chatSidebar,
      chatSidebarSide: parsed.chatSidebarSide === 'right' ? 'right' : 'left',
      chatSize: chatSize(parsed.chatSize),
      chatSidebarWidth: length(parsed.chatSidebarWidth, DEFAULTS.chatSidebarWidth),
      drawerHeight: length(parsed.drawerHeight, DEFAULTS.drawerHeight),
      chatCorner: panelCorner(parsed.chatCorner, DEFAULTS.chatCorner),
      apps: stringRecord(parsed.apps),
      disabledAgents: Array.isArray(parsed.disabledAgents)
        ? parsed.disabledAgents.filter(isAgentId)
        : [],
      agentSettings: agentSettings(parsed.agentSettings),
      recentModels: parseRecents(parsed.recentModels),
      askRoots: roots(parsed.askRoots),
      autoRoots: roots(parsed.autoRoots),
      autoNoteSeen: parsed.autoNoteSeen === true,
      crashReports:
        typeof parsed.crashReports === 'boolean' ? parsed.crashReports : DEFAULTS.crashReports,
      shareUsage: typeof parsed.shareUsage === 'boolean' ? parsed.shareUsage : DEFAULTS.shareUsage,
      whileWorking: parsed.whileWorking === 'steer' ? 'steer' : 'queue',
      keepAwakeMode: isKeepAwakeMode(parsed.keepAwakeMode)
        ? parsed.keepAwakeMode
        : DEFAULTS.keepAwakeMode,
      rulers: parsed.rulers === true,
      viewportPresets: viewportPresets(parsed.viewportPresets),
      guides: guides(parsed.guides),
      previewTargets: previewTargets(parsed.previewTargets),
      outsideAgents: parsed.outsideAgents === true,
      outsideAgentsTailscale: parsed.outsideAgentsTailscale === true,
      outsideAgentsTailscaleTrustSelf: parsed.outsideAgentsTailscaleTrustSelf === true,
      trustedRemoteOrigins: remoteOrigins(parsed.trustedRemoteOrigins),
      canvasFolder:
        typeof parsed.canvasFolder === 'string' && isAbsolute(parsed.canvasFolder)
          ? parsed.canvasFolder
          : null,
      projectCanvases: projectCanvases(parsed.projectCanvases),
      commitAfterTurn: roots(parsed.commitAfterTurn),
      notifyWhenWaiting:
        typeof parsed.notifyWhenWaiting === 'boolean'
          ? parsed.notifyWhenWaiting
          : DEFAULTS.notifyWhenWaiting,
      notifyWhenDone:
        typeof parsed.notifyWhenDone === 'boolean'
          ? parsed.notifyWhenDone
          : DEFAULTS.notifyWhenDone,
      soundEffects:
        typeof parsed.soundEffects === 'boolean' ? parsed.soundEffects : DEFAULTS.soundEffects,
      idleQuitFor: typeof parsed.idleQuitFor === 'string' ? parsed.idleQuitFor : null,
      moveDeclined: parsed.moveDeclined === true,
      withoutAccount: parsed.withoutAccount === true,
    }
  } catch (error) {
    // A damaged file would otherwise be replaced by defaults on the next save, losing (among
    // the rest) which projects are in Ask mode. Keep it aside instead.
    const aside = asidePath(file())
    console.error(`[gui] damaged preferences, moved to ${aside}`, error)
    try {
      replaceFileSync(file(), aside)
    } catch {
      // Damaged and immovable; the next save replaces it.
    }
    cached = defaults()
  }
  return cached
}

const writer = new CoalescedFile(
  () => JSON.stringify(getPrefs(), null, 2),
  diskFile(file),
  // Called from IPC handlers, so a failed write is logged rather than thrown into main.
  (error) => console.error('[gui] failed to save preferences', error),
)

/**
 * Readers see the change at once (`getPrefs`, `prefsEvents`). The file follows off the main
 * thread, so a busy disk can't hold up a dock or a drag. Its write starts as soon as the
 * caller returns, with no timer to wait for: Auto, crash reports or usage data switched off, which a
 * crash mustn't undo, is on disk as soon as any other change. A crash can lose only the
 * change being written; quitting writes it (`flushPrefsSync`).
 */
export function setPrefs(patch: Partial<Prefs>) {
  cached = { ...getPrefs(), ...patch }
  if (!unread) writer.changed()
  prefsEvents.emit('change', cached)
}

/**
 * A change the file doesn't hold yet is written before this returns: at quit, and before what
 * counts on it. False when it couldn't be.
 */
export function flushPrefsSync(): boolean {
  return writer.flushSync()
}

export function setKeepAwakeMode(keepAwakeMode: KeepAwakeMode) {
  if (getPrefs().keepAwakeMode !== keepAwakeMode) setPrefs({ keepAwakeMode })
}

export function isAgentEnabled(id: AgentId) {
  return !getPrefs().disabledAgents.includes(id)
}

/** The user's choices for an agent's settings, by the agent's config id. */
export function savedAgentSettings(id: AgentId): Record<string, string> {
  const all = getPrefs().agentSettings
  return Object.hasOwn(all, id) ? all[id] : {}
}

export function saveAgentSetting(id: AgentId, configId: string, value: string) {
  const all = getPrefs().agentSettings
  setPrefs({ agentSettings: { ...all, [id]: { ...savedAgentSettings(id), [configId]: value } } })
}

/** The user picked `entry`, or sent a message on it: it goes first in Recent. */
export function recordRecentModel(entry: RecentModel) {
  const list = getPrefs().recentModels
  const first = list[0]
  if (
    first?.agentId === entry.agentId &&
    first.model === entry.model &&
    first.provider === entry.provider
  )
    return
  setPrefs({ recentModels: withRecent(list, entry) })
}

export function savePreviewTarget(root: string, target: PreviewTarget) {
  setPrefs({ previewTargets: { ...getPrefs().previewTargets, [root]: target } })
}

/** The project's menu lists `canvas`, a canvas kept outside its folder, from now on. */
export function keepProjectCanvas(project: string, canvas: string) {
  const all = getPrefs().projectCanvases
  const rest = (all[project] ?? []).filter((root) => root !== canvas)
  setPrefs({
    projectCanvases: { ...all, [project]: [canvas, ...rest].slice(0, MAX_KEPT_CANVASES) },
  })
}

export function isTrustedRemoteOrigin(origin: string): boolean {
  return getPrefs().trustedRemoteOrigins.includes(origin)
}

export function trustRemoteOrigin(origin: string): string[] {
  if (!isValidRemoteOrigin(origin)) return []
  const current = getPrefs().trustedRemoteOrigins
  if (current.includes(origin)) return []
  const combined = [...current, origin]
  const evicted =
    combined.length > MAX_TRUSTED_REMOTE_ORIGINS
      ? combined.slice(0, combined.length - MAX_TRUSTED_REMOTE_ORIGINS)
      : []
  setPrefs({ trustedRemoteOrigins: combined.slice(-MAX_TRUSTED_REMOTE_ORIGINS) })
  return evicted
}

export function untrustRemoteOrigin(origin: string) {
  const current = getPrefs().trustedRemoteOrigins
  const next = current.filter((each) => each !== origin)
  if (next.length !== current.length) setPrefs({ trustedRemoteOrigins: next })
}
