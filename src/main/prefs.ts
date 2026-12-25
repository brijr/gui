import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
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
import { asidePath, replaceFileSync } from './atomic-file'
import { CoalescedFile, diskFile } from './coalesced-file'
import { parseRemotePreviewUrl } from './remote-url'

export interface ChatSize {
  width: number
  height: number
}

export interface Prefs {
  agentId: AgentId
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
  /** Project-scoped custom viewport presets, keyed by absolute project root */
  projectViewportPresets: Record<string, ViewportPreset[]>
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
  projectViewportPresets: {},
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

const PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export function sanitizeProjectViewportPresets(value: unknown): Record<string, ViewportPreset[]> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const result: Record<string, ViewportPreset[]> = {}
  for (const [root, list] of Object.entries(value as Record<string, unknown>)) {
    if (PROTO_KEYS.has(root) || !isAbsolute(root)) continue
    const cleaned = viewportPresets(list)
    if (cleaned.length > 0) result[root] = cleaned
  }
  return result
}

const projectViewportPresets = sanitizeProjectViewportPresets

export function getPrefs(): Prefs {
  if (cached) return cached
  try {
    const parsed = JSON.parse(readFileSync(file(), 'utf8')) as Partial<Prefs>
    cached = {
      agentId: currentAgentId(parsed.agentId) ?? DEFAULT_AGENT_ID,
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
      projectViewportPresets: projectViewportPresets(parsed.projectViewportPresets),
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
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      const aside = asidePath(file())
      console.error(`[gui] unreadable preferences, moved to ${aside}`, error)
      try {
        replaceFileSync(file(), aside)
      } catch {
        // Unreadable and immovable; the next save replaces it.
      }
    }
    cached = {
      ...DEFAULTS,
      chatSize: { ...DEFAULTS.chatSize },
      chatCorner: { ...DEFAULTS.chatCorner },
      apps: {},
      agentSettings: {},
      recentModels: [],
      askRoots: [],
      autoRoots: [],
      viewportPresets: [],
      projectViewportPresets: {},
      guides: {},
      previewTargets: {},
      projectCanvases: {},
      trustedRemoteOrigins: [],
    }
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
  writer.changed()
  prefsEvents.emit('change', cached)
}

/** At quit: a change the file doesn't hold yet is written before the process goes. */
export function flushPrefsSync() {
  writer.flushSync()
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

/**
 * Adds or updates a custom viewport preset globally (`projectRoot` null/omitted) or scoped to
 * `projectRoot`. Reports whether it was added, updated in place, and any evicted oldest preset.
 */
export function addViewportPreset(
  preset: ViewportPreset,
  projectRoot?: string | null,
): { added: boolean; updated: boolean; evicted: ViewportPreset | null } {
  const prefs = getPrefs()
  const scoped = projectRoot !== undefined && projectRoot !== null
  if (scoped && (PROTO_KEYS.has(projectRoot) || !isAbsolute(projectRoot))) {
    throw new Error('Project viewport preset root must be an absolute path.')
  }
  const current = scoped
    ? Object.hasOwn(prefs.projectViewportPresets, projectRoot)
      ? prefs.projectViewportPresets[projectRoot]
      : []
    : prefs.viewportPresets
  const updated = current.some((each) => each.viewport === preset.viewport)
  const evicted = !updated && current.length >= MAX_VIEWPORT_PRESETS ? (current[0] ?? null) : null
  const next = updated
    ? current.map((each) => (each.viewport === preset.viewport ? preset : each))
    : [...current, preset].slice(-MAX_VIEWPORT_PRESETS)
  if (scoped) {
    setPrefs({
      projectViewportPresets: { ...prefs.projectViewportPresets, [projectRoot]: next },
    })
  } else {
    setPrefs({ viewportPresets: next })
  }
  return { added: !updated, updated, evicted }
}

/** Deletes a viewport preset globally or from `projectRoot`, pruning empty project keys. */
export function deleteViewportPreset(viewport: string, projectRoot?: string | null): boolean {
  const prefs = getPrefs()
  if (projectRoot !== undefined && projectRoot !== null) {
    if (
      PROTO_KEYS.has(projectRoot) ||
      !isAbsolute(projectRoot) ||
      !Object.hasOwn(prefs.projectViewportPresets, projectRoot)
    ) {
      return false
    }
    const current = prefs.projectViewportPresets[projectRoot]
    if (!current.some((each) => each.viewport === viewport)) return false
    const next = current.filter((each) => each.viewport !== viewport)
    if (next.length === 0) {
      const { [projectRoot]: _removed, ...rest } = prefs.projectViewportPresets
      setPrefs({ projectViewportPresets: rest })
    } else {
      setPrefs({
        projectViewportPresets: { ...prefs.projectViewportPresets, [projectRoot]: next },
      })
    }
    return true
  }
  const current = prefs.viewportPresets
  if (!current.some((each) => each.viewport === viewport)) return false
  setPrefs({ viewportPresets: current.filter((each) => each.viewport !== viewport) })
  return true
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
