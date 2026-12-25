import {
  app,
  type BrowserWindow,
  Menu,
  type MenuItem,
  type MenuItemConstructorOptions,
  screen,
  type WebContents,
  WebContentsView,
  webContents,
} from 'electron'
import { IS_LINUX, IS_MAC, REVEAL_IN_FILES } from '../shared/platform'
import { acceleratorKeys } from '../shared/shortcuts'
import { POPUP_MENU } from '../shared/theme'
import { viewportCategoryForSize } from '../shared/types'
import { hideWindowTooltip } from './tooltip'

export interface PopupMenuOptions {
  window: BrowserWindow
  x?: number
  y?: number
  callback?: () => void
}

/** Serializable menu entry passed to the Linux overlay view. */
export type SerializedMenuItem =
  | { type: 'separator' }
  | {
      type: 'item'
      id: number
      label: string
      sublabel?: string
      icon?: MenuIconName
      enabled: boolean
      checked: boolean
      checkable: boolean
      shortcut: string
      submenu?: SerializedMenuItem[]
    }

/** Monochrome Lucide-style icons rendered in Linux popup menus. */
export type MenuIconName =
  | 'archive'
  | 'arrow-left'
  | 'arrow-right'
  | 'bot'
  | 'camera'
  | 'clipboard'
  | 'close'
  | 'copy'
  | 'crop'
  | 'download'
  | 'external'
  | 'eye'
  | 'file'
  | 'folder'
  | 'folder-open'
  | 'folder-plus'
  | 'git'
  | 'globe'
  | 'help'
  | 'info'
  | 'keyboard'
  | 'laptop'
  | 'logout'
  | 'mail'
  | 'maximize'
  | 'message'
  | 'mic'
  | 'minimize'
  | 'mobile'
  | 'monitor'
  | 'paperclip'
  | 'pencil'
  | 'play'
  | 'plus'
  | 'pointer'
  | 'popout'
  | 'redo'
  | 'refresh'
  | 'rotate'
  | 'ruler'
  | 'save'
  | 'scissors'
  | 'search'
  | 'settings'
  | 'shapes'
  | 'sidebar'
  | 'square'
  | 'tablet'
  | 'terminal'
  | 'trash'
  | 'undo'
  | 'video'
  | 'window'
  | 'zoom-in'
  | 'zoom-out'

/** What the overlay view resolves with when the user picks an item or dismisses the menu. */
type MenuResult = { action: 'select'; id: number } | { action: 'dismiss' }

/** Formats an Electron accelerator string for menus (`CmdOrCtrl+Shift+V` → `Ctrl+Shift+V`). */
export function formatMenuAccelerator(accelerator?: string): string {
  if (!accelerator) return ''
  return acceleratorKeys(accelerator).join(IS_MAC ? '' : '+')
}

/**
 * Picks a subtle monochrome icon for a Linux menu entry from its role, label, or shape.
 * Exported for unit tests.
 */
export function menuIconFor({
  label,
  role = '',
  sublabel,
}: {
  label: string
  role?: string
  sublabel?: string
}): MenuIconName | undefined {
  const r = role.toLowerCase()
  if (r === 'quit') return 'logout'
  if (r === 'close') return 'close'
  if (r === 'minimize') return 'minimize'
  if (r === 'cut') return 'scissors'
  if (r === 'copy') return 'copy'
  if (r === 'paste' || r === 'pasteandmatchstyle') return 'clipboard'
  if (r === 'delete') return 'trash'
  if (r === 'toggledevtools') return 'terminal'
  if (r === 'about') return 'info'

  const lower = label.trim().toLowerCase()
  if (!lower) return undefined

  // Top-level application menu groups
  if (lower === 'gui') return 'shapes'
  if (lower === 'file') return 'file'
  if (lower === 'edit') return 'pencil'
  if (lower === 'view') return 'eye'
  if (lower === 'agent') return 'bot'
  if (lower === 'window') return 'window'
  if (lower === 'help') return 'help'

  // Viewport & device choices
  if (lower === 'desktop' || lower.startsWith('desktop ')) return 'monitor'
  if (lower === 'laptop' || lower.startsWith('laptop ')) return 'laptop'
  if (lower === 'tablet' || lower.startsWith('tablet ')) return 'tablet'
  if (lower === 'mobile' || lower.startsWith('mobile ')) return 'mobile'
  if (lower === 'iphone' || lower === 'android') return 'mobile'
  if (
    lower === 'rotate viewport' ||
    lower.startsWith('switch to landscape') ||
    lower.startsWith('switch to portrait')
  )
    return 'rotate'
  if (lower.startsWith('custom size')) return 'crop'
  if (/\b(ipad|tablet|surface\s+pro|galaxy\s+tab|tab\s+s\d|unfolded|inner)\b/.test(lower))
    return 'tablet'
  if (
    /\b(iphone|android|pixel|galaxy|phone|oneplus|xperia|xiaomi|redmi|moto|motorola|razr|nothing|sony|oppo|vivo|huawei|fold|flip)\b/.test(
      lower,
    )
  )
    return 'mobile'
  if (/\b(macbook|laptop|chromebook|thinkpad|notebook)\b/.test(lower)) return 'laptop'
  if (
    /\b(desktop|imac|monitor|display|4k|5k|qhd|fhd|full\s+hd|1080p|1440p|ultrawide|tv)\b/.test(
      lower,
    )
  )
    return 'monitor'
  const dims = /^(\d+)\s*[×x]\s*(\d+)$/.exec(lower)
  if (dims) {
    const category = viewportCategoryForSize(Number(dims[1]), Number(dims[2]))
    return category === 'desktop' ? 'monitor' : category
  }

  // Recent projects carry their path as sublabel
  if (sublabel) return 'folder'

  // Common actions
  if (lower.startsWith('open project') || lower === 'open') return 'folder-open'
  if (lower.startsWith('new project') || lower.startsWith('turn into project')) return 'folder-plus'
  if (lower.startsWith('new canvas') || lower.startsWith('open existing canvas')) return 'shapes'
  if (lower.startsWith('new tab') || lower.startsWith('new chat') || lower.startsWith('add '))
    return 'plus'
  if (lower.startsWith('new window') || lower.startsWith('move tab to new window')) return 'window'
  if (lower.startsWith('clone') || lower.startsWith('commit to git')) return 'git'
  if (lower.startsWith('settings') || lower.startsWith('preferences')) return 'settings'
  if (lower.startsWith('check for updates') || lower.startsWith('restart to update'))
    return 'download'
  if (lower.startsWith('reload') || lower.startsWith('restart') || lower.startsWith('hard reload'))
    return 'refresh'
  if (lower.startsWith('start dev')) return 'play'
  if (lower.startsWith('stop')) return 'square'
  if (
    lower.includes('terminal') ||
    lower.includes('logs') ||
    lower.includes('gui’ command') ||
    lower.includes("'gui' command") ||
    lower.includes('devtools') ||
    lower.includes('developer tools')
  )
    return 'terminal'
  if (lower.startsWith('open in browser') || lower.startsWith('gui website')) return 'external'
  if (
    lower.startsWith('show in folder') ||
    lower === REVEAL_IN_FILES.toLowerCase() ||
    lower.startsWith('switch project')
  )
    return 'folder-open'
  if (lower.startsWith('copy')) return 'copy'
  if (lower.startsWith('save')) return 'save'
  if (lower.startsWith('attach')) return 'paperclip'
  if (lower.startsWith('screenshot')) return 'camera'
  if (lower.startsWith('record with voice') || lower.startsWith('voice mode')) return 'mic'
  if (lower.startsWith('record')) return 'video'
  if (lower.startsWith('rulers')) return 'ruler'
  if (lower.startsWith('design mode')) return 'pointer'
  if (lower.startsWith('focus mode')) return 'eye'
  if (
    lower.startsWith('hide chat') ||
    lower.startsWith('show chat') ||
    lower.startsWith('focus message')
  )
    return 'message'
  if (lower.startsWith('chat as sidebar') || lower.startsWith('float chat')) return 'sidebar'
  if (lower.startsWith('focus next') || lower === 'forward') return 'arrow-right'
  if (lower.startsWith('focus previous') || lower === 'back') return 'arrow-left'
  if (lower.startsWith('focus address')) return 'globe'
  if (lower.startsWith('zoom in')) return 'zoom-in'
  if (lower.startsWith('zoom out')) return 'zoom-out'
  if (lower.startsWith('actual size')) return 'maximize'
  if (lower.startsWith('reopen closed')) return 'undo'
  if (lower.startsWith('archived')) return 'archive'
  if (lower.startsWith('pop out') || lower.startsWith('back to window') || lower.startsWith('dock'))
    return 'popout'
  if (lower.startsWith('export')) return 'download'
  if (lower.startsWith('rename')) return 'pencil'
  if (lower.startsWith('delete') || lower.startsWith('remove')) return 'trash'
  if (lower.startsWith('close')) return 'close'
  if (lower.startsWith('undo')) return 'undo'
  if (lower.startsWith('redo')) return 'redo'
  if (lower.startsWith('find')) return 'search'
  if (lower.startsWith('keyboard shortcuts')) return 'keyboard'
  if (lower.startsWith('contact support')) return 'mail'
  if (lower.startsWith('privacy') || lower.startsWith('terms')) return 'globe'
  if (lower.startsWith('about')) return 'info'
  if (lower.startsWith('quit')) return 'logout'
  return undefined
}

/** Default display labels for standard Electron menu roles when a template omits `label`. */
const ROLE_LABELS: Record<string, string> = {
  about: 'About',
  close: 'Close Window',
  copy: 'Copy',
  cut: 'Cut',
  delete: 'Delete',
  minimize: 'Minimize',
  paste: 'Paste',
  pasteandmatchstyle: 'Paste and Match Style',
  quit: 'Quit',
  selectall: 'Select All',
  toggledevtools: 'Toggle Developer Tools',
}

/** Default Linux accelerators for standard Electron roles when not set explicitly on the item. */
const ROLE_ACCELERATORS: Record<string, string> = {
  copy: 'Ctrl+C',
  cut: 'Ctrl+X',
  paste: 'Ctrl+V',
  quit: 'Ctrl+Q',
  selectall: 'Ctrl+A',
}

/** Runs an Electron built-in role action on `win` or the previously focused `WebContents`. */
function runRoleAction(role: string, win: BrowserWindow, focused: WebContents | null) {
  const wc = focused && !focused.isDestroyed() ? focused : win.webContents
  switch (role.toLowerCase()) {
    case 'quit':
      app.quit()
      break
    case 'close':
      if (!win.isDestroyed()) win.close()
      break
    case 'minimize':
      if (!win.isDestroyed()) win.minimize()
      break
    case 'toggledevtools':
      if (!win.isDestroyed()) win.webContents.toggleDevTools()
      break
    case 'cut':
      if (!wc.isDestroyed()) wc.cut()
      break
    case 'copy':
      if (!wc.isDestroyed()) wc.copy()
      break
    case 'paste':
      if (!wc.isDestroyed()) wc.paste()
      break
    case 'pasteandmatchstyle':
      if (!wc.isDestroyed()) wc.pasteAndMatchStyle()
      break
    case 'delete':
      if (!wc.isDestroyed()) wc.delete()
      break
    case 'selectall':
      if (!wc.isDestroyed()) wc.selectAll()
      break
    case 'about':
      app.showAboutPanel()
      break
  }
}

/** Removes leading, trailing, and duplicate separators so menus never show stray hairlines. */
export function cleanSeparators(items: SerializedMenuItem[]): SerializedMenuItem[] {
  const cleaned: SerializedMenuItem[] = []
  for (const item of items) {
    if (item.type === 'separator') {
      if (cleaned.length === 0 || cleaned.at(-1)?.type === 'separator') continue
    }
    cleaned.push(item)
  }
  while (cleaned.at(-1)?.type === 'separator') cleaned.pop()
  return cleaned
}

/**
 * Adds logical separators when presenting the top-level application menu bar (`Gui | File / Edit /
 * View / Agent / Window | Help`) as a vertical popup menu on Linux.
 */
export function groupAppMenuItems(items: SerializedMenuItem[]): SerializedMenuItem[] {
  const grouped: SerializedMenuItem[] = []
  for (const item of items) {
    if (item.type === 'item' && item.label === 'Help' && grouped.length > 0) {
      grouped.push({ type: 'separator' })
    }
    grouped.push(item)
    if (item.type === 'item' && item.label === 'Gui') {
      grouped.push({ type: 'separator' })
    }
  }
  return cleanSeparators(grouped)
}

/**
 * Converts Electron `MenuItemConstructorOptions[]` into serializable menu rows and an action
 * registry. Exported for cross-platform unit tests.
 */
export function serializeTemplate(
  template: readonly MenuItemConstructorOptions[],
  win: BrowserWindow,
  focused: WebContents | null,
  actions = new Map<number, () => void>(),
  counter = { next: 1 },
): { items: SerializedMenuItem[]; actions: Map<number, () => void> } {
  const raw: SerializedMenuItem[] = []
  for (const entry of template) {
    if (entry.visible === false) continue
    if (entry.type === 'separator') {
      raw.push({ type: 'separator' })
      continue
    }
    const role = typeof entry.role === 'string' ? entry.role.toLowerCase() : ''
    // Linux has no native recentDocuments list populated by Electron.
    if (role === 'recentdocuments' || role === 'clearrecentdocuments') continue
    const id = counter.next++
    const rawSubmenu = Array.isArray(entry.submenu)
      ? serializeTemplate(entry.submenu, win, focused, actions, counter).items
      : entry.submenu
        ? serializeBuiltItems(entry.submenu.items, win, focused, actions, counter).items
        : undefined
    const submenu = rawSubmenu && rawSubmenu.length > 0 ? rawSubmenu : undefined
    const label = entry.label ?? ROLE_LABELS[role] ?? ''
    if (!label && !submenu) continue
    const enabled = entry.enabled !== false
    const checkable = entry.type === 'checkbox' || entry.type === 'radio'
    const checked = checkable && entry.checked === true
    const shortcut = entry.accelerator
      ? formatMenuAccelerator(entry.accelerator)
      : (ROLE_ACCELERATORS[role] ?? '')
    const sublabel = entry.sublabel || undefined
    const icon = menuIconFor({ label, role, sublabel })
    if (!submenu && enabled) {
      if (entry.click) {
        const click = entry.click
        actions.set(id, () =>
          click(
            {
              ...entry,
              checked: entry.type === 'checkbox' ? !checked : checked,
            } as unknown as MenuItem,
            win,
            {} as Electron.KeyboardEvent,
          ),
        )
      } else if (role) {
        actions.set(id, () => runRoleAction(role, win, focused))
      }
    }
    raw.push({
      type: 'item',
      id,
      label,
      ...(sublabel && { sublabel }),
      ...(icon && { icon }),
      enabled,
      checked,
      checkable,
      shortcut,
      submenu,
    })
  }
  return { items: cleanSeparators(raw), actions }
}

/** Converts a built Electron `Menu`'s live `MenuItem[]` (e.g. `Menu.getApplicationMenu()`). */
export function serializeBuiltItems(
  menuItems: readonly MenuItem[],
  win: BrowserWindow,
  focused: WebContents | null,
  actions = new Map<number, () => void>(),
  counter = { next: 1 },
): { items: SerializedMenuItem[]; actions: Map<number, () => void> } {
  const raw: SerializedMenuItem[] = []
  for (const entry of menuItems) {
    if (entry.visible === false) continue
    if (entry.type === 'separator') {
      raw.push({ type: 'separator' })
      continue
    }
    const role = typeof entry.role === 'string' ? entry.role.toLowerCase() : ''
    if (role === 'recentdocuments' || role === 'clearrecentdocuments') continue
    const id = counter.next++
    const rawSubmenu = entry.submenu
      ? serializeBuiltItems(entry.submenu.items, win, focused, actions, counter).items
      : undefined
    const submenu = rawSubmenu && rawSubmenu.length > 0 ? rawSubmenu : undefined
    const label = entry.label || ROLE_LABELS[role] || ''
    if (!label && !submenu) continue
    const enabled = entry.enabled !== false
    const checkable = entry.type === 'checkbox' || entry.type === 'radio'
    const checked = checkable && entry.checked === true
    const shortcut = entry.accelerator
      ? formatMenuAccelerator(entry.accelerator)
      : (ROLE_ACCELERATORS[role] ?? '')
    const sublabel = entry.sublabel || undefined
    const icon = menuIconFor({ label, role, sublabel })
    if (!submenu && enabled) {
      if (typeof entry.click === 'function' && !role) {
        actions.set(id, () => entry.click(entry, win, {} as Electron.KeyboardEvent))
      } else if (role) {
        actions.set(id, () => runRoleAction(role, win, focused))
      } else if (typeof entry.click === 'function') {
        actions.set(id, () => entry.click(entry, win, {} as Electron.KeyboardEvent))
      }
    }
    raw.push({
      type: 'item',
      id,
      label,
      ...(sublabel && { sublabel }),
      ...(icon && { icon }),
      enabled,
      checked,
      checkable,
      shortcut,
      submenu,
    })
  }
  return { items: cleanSeparators(raw), actions }
}

/**
 * Clean 24×24 stroke paths (Lucide style) for Linux popup menu icons. Rendered strictly via
 * `document.createElementNS` inside the sandboxed overlay view.
 */
const ICON_PATHS: Record<MenuIconName, readonly string[]> = {
  archive: ['M3 4h18v4H3z', 'M5 8v11a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8', 'M10 12h4'],
  'arrow-left': ['M19 12H5', 'M12 19l-7-7 7-7'],
  'arrow-right': ['M5 12h14', 'M12 5l7 7-7 7'],
  bot: ['M12 8V4H8', 'M4 8h16v10a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8z', 'M9 13v2', 'M15 13v2'],
  camera: [
    'M4 7h3l2-2h6l2 2h3a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2z',
    'M12 10a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
  ],
  clipboard: [
    'M9 3h6v4H9z',
    'M9 5H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-3',
  ],
  close: ['M18 6L6 18', 'M6 6l12 12'],
  copy: ['M9 9h11v11H9z', 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1'],
  crop: ['M6 2v14a2 2 0 0 0 2 2h14', 'M18 22V8a2 2 0 0 0-2-2H2'],
  download: ['M12 3v12', 'M7 10l5 5 5-5', 'M5 20h14'],
  external: [
    'M15 3h6v6',
    'M10 14L21 3',
    'M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6',
  ],
  eye: ['M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6z', 'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z'],
  file: ['M6 2h8l6 6v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2z', 'M14 2v6h6'],
  folder: ['M3 6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6z'],
  'folder-open': ['M3 6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v2H5l-2 9V6z', 'M3 19l2-9h16l-2 9H3z'],
  'folder-plus': [
    'M3 6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6z',
    'M12 10v6',
    'M9 13h6',
  ],
  git: [
    'M6 3v12',
    'M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
    'M6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
    'M18 9a9 9 0 0 1-9 9',
  ],
  globe: [
    'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20z',
    'M2 12h20',
    'M12 2a15 15 0 0 1 0 20 15 15 0 0 1 0-20z',
  ],
  help: [
    'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20z',
    'M9.5 9a2.5 2.5 0 0 1 5 .8c0 1.7-2.5 2.2-2.5 3.7',
    'M12 17h.01',
  ],
  info: ['M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20z', 'M12 16v-4', 'M12 8h.01'],
  keyboard: [
    'M3 6h18a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2z',
    'M6 10h.01',
    'M10 10h.01',
    'M14 10h.01',
    'M18 10h.01',
    'M7 14h10',
  ],
  laptop: ['M4 6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v10H4V6z', 'M2 19h20'],
  logout: ['M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4', 'M16 17l5-5-5-5', 'M21 12H9'],
  mail: ['M3 6h18v12H3z', 'M3 7l9 6 9-6'],
  maximize: [
    'M8 3H5a2 2 0 0 0-2 2v3',
    'M21 8V5a2 2 0 0 0-2-2h-3',
    'M3 16v3a2 2 0 0 0 2 2h3',
    'M16 21h3a2 2 0 0 0 2-2v-3',
  ],
  message: [
    'M21 11.5a8.5 8.5 0 0 1-8.5 8.5 8.4 8.4 0 0 1-3.8-.9L3 21l1.9-5.7A8.4 8.4 0 0 1 4 11.5 8.5 8.5 0 0 1 12.5 3 8.5 8.5 0 0 1 21 11.5z',
  ],
  mic: [
    'M12 3a3 3 0 0 0-3 3v5a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3z',
    'M19 11a7 7 0 0 1-14 0',
    'M12 18v3',
  ],
  minimize: ['M5 12h14'],
  mobile: ['M7 2h10a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2z', 'M12 18h.01'],
  monitor: [
    'M3 4h18a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1z',
    'M8 21h8',
    'M12 17v4',
  ],
  paperclip: [
    'M21 11.5l-9.2 9.2a5 5 0 0 1-7.1-7.1l9.2-9.2a3.3 3.3 0 0 1 4.7 4.7l-9.2 9.2a1.7 1.7 0 0 1-2.4-2.4l8.5-8.5',
  ],
  pencil: ['M17 3a2.8 2.8 0 0 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z'],
  play: ['M6 4l14 8-14 8V4z'],
  plus: ['M12 5v14', 'M5 12h14'],
  pointer: ['M4 4l7 17 2.5-7.5L21 11 4 4z'],
  popout: ['M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6', 'M15 3h6v6', 'M10 14L21 3'],
  redo: ['M21 7v6h-6', 'M3 17a9 9 0 0 1 15-6.7L21 13'],
  refresh: ['M21 12a9 9 0 1 1-3-6.7L21 8', 'M21 3v5h-5'],
  rotate: [
    'M20 10V7a2 2 0 0 0-2-2h-5',
    'M16 2l-3 3 3 3',
    'M4 13v6a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-6',
  ],
  ruler: ['M3 7h18v10H3z', 'M7 7v4', 'M11 7v3', 'M15 7v4', 'M19 7v3'],
  save: ['M5 3h11l4 4v14H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z', 'M7 21v-7h10v7', 'M7 3v5h8'],
  scissors: [
    'M6 6a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
    'M6 12a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
    'M20 4L8.5 15.5',
    'M8.5 8.5L20 20',
  ],
  search: ['M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14z', 'M20 20l-4-4'],
  settings: [
    'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
    'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.08a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.08a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z',
  ],
  shapes: ['M12 3l4.5 7.5h-9L12 3z', 'M4 14h6v6H4z', 'M17 14a3 3 0 1 0 0 6 3 3 0 0 0 0-6z'],
  sidebar: ['M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5z', 'M15 3v18'],
  square: ['M5 5h14v14H5z'],
  tablet: ['M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z', 'M12 17h.01'],
  terminal: ['M4 6l6 6-6 6', 'M12 18h8'],
  trash: ['M3 6h18', 'M8 6V4h8v2', 'M6 6l1 14h10l1-14'],
  undo: ['M3 7v6h6', 'M21 17a9 9 0 0 0-15-6.7L3 13'],
  video: [
    'M3 7h12a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2z',
    'M17 10l5-3v10l-5-3v-4z',
  ],
  window: ['M3 4h18a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1z', 'M2 9h20'],
  'zoom-in': ['M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14z', 'M20 20l-4-4', 'M11 8v6', 'M8 11h6'],
  'zoom-out': ['M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14z', 'M20 20l-4-4', 'M8 11h6'],
}

/** How far a panel's rows sit in from its border, as in Gui's own popovers (POPOVER_LIST). */
const ROW_INSET = 6

/**
 * The custom popup menu's own sandboxed document on Linux, a page of its own with Gui's popover
 * look written out for light and dark (POPUP_MENU): nested submenus whose first row lines up
 * with the row they open from, checks in a column of their own, monochrome icons, separators,
 * shortcuts at the end, a list that scrolls inside its frame, edge clamping, and full keyboard
 * navigation. All text is inserted via `.textContent` only.
 */
const PAGE = `<!doctype html><meta charset="utf-8"><style>
:root {
  color-scheme: light dark;
  --bg: ${POPUP_MENU.light.bg};
  --fg: ${POPUP_MENU.light.fg};
  --muted: ${POPUP_MENU.light.muted};
  --subtle: ${POPUP_MENU.light.subtle};
  --selected: ${POPUP_MENU.light.selected};
  --line: ${POPUP_MENU.light.line};
  --line-strong: ${POPUP_MENU.light.lineStrong};
  --shadow: ${POPUP_MENU.light.shadow};
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: ${POPUP_MENU.dark.bg};
    --fg: ${POPUP_MENU.dark.fg};
    --muted: ${POPUP_MENU.dark.muted};
    --subtle: ${POPUP_MENU.dark.subtle};
    --selected: ${POPUP_MENU.dark.selected};
    --line: ${POPUP_MENU.dark.line};
    --line-strong: ${POPUP_MENU.dark.lineStrong};
    --shadow: ${POPUP_MENU.dark.shadow};
  }
}
* { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  width: 100%;
  height: 100%;
  overflow: hidden;
  background: transparent;
  user-select: none;
  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif;
  font-synthesis: none;
  -webkit-font-smoothing: antialiased;
}
#root {
  position: fixed;
  inset: 0;
}
/* A panel: the frame of Gui's popovers, its rows in a list that scrolls inside it. */
.menu {
  position: fixed;
  display: flex;
  flex-direction: column;
  min-width: 184px;
  max-width: 320px;
  max-height: calc(100vh - 16px);
  overflow: hidden;
  border-radius: 12px;
  border: 1px solid var(--line);
  background: var(--bg);
  color: var(--fg);
  box-shadow: var(--shadow);
  outline: none;
  opacity: 0;
  transform: translateY(-2px) scale(0.99);
  transition: opacity 90ms cubic-bezier(0.23, 1, 0.32, 1), transform 90ms cubic-bezier(0.23, 1, 0.32, 1);
}
.menu.open {
  opacity: 1;
  transform: translateY(0) scale(1);
}
/*
 * The rows, ${ROW_INSET}px in from the frame, with a 6px scrollbar in the gutter on the right that
 * leaves them there, and an edge that fades out over 16px where there's more to scroll to
 * (POPOVER_LIST, scrollbar-slim and scroll-fade in the app). A row the arrows reach scrolls
 * clear of the fade.
 */
@property --fade-top {
  syntax: "<length>";
  inherits: false;
  initial-value: 0px;
}
@property --fade-bottom {
  syntax: "<length>";
  inherits: false;
  initial-value: 0px;
}
@keyframes fade-top {
  from { --fade-top: 0px; }
  to { --fade-top: 16px; }
}
@keyframes fade-bottom {
  from { --fade-bottom: 16px; }
  to { --fade-bottom: 0px; }
}
.list {
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-gutter: stable;
  padding: ${ROW_INSET}px 0 ${ROW_INSET}px ${ROW_INSET}px;
  scroll-padding-block: 16px;
  mask-image: linear-gradient(
    to bottom,
    transparent,
    #000 var(--fade-top),
    #000 calc(100% - var(--fade-bottom)),
    transparent
  );
  animation: fade-top linear both, fade-bottom linear both;
  animation-timeline: scroll(self), scroll(self);
  animation-range: 0 24px, calc(100% - 24px) 100%;
}
.list::-webkit-scrollbar {
  width: 6px;
  height: 6px;
  background: transparent;
}
.list::-webkit-scrollbar-track,
.list::-webkit-scrollbar-corner {
  background: transparent;
}
.list::-webkit-scrollbar-button {
  display: none;
}
.list::-webkit-scrollbar-thumb {
  border: 1px solid transparent;
  border-radius: 9999px;
  background-clip: padding-box;
  background-color: transparent;
}
.list:hover::-webkit-scrollbar-thumb {
  background-color: var(--line-strong);
}
.list::-webkit-scrollbar-thumb:hover,
.list::-webkit-scrollbar-thumb:active {
  background-color: var(--subtle);
}
@media (prefers-reduced-motion: reduce) {
  .menu {
    transform: none;
    transition: opacity 70ms linear;
  }
}
.sep {
  height: 1px;
  margin: 5px 8px;
  background: var(--line);
}
/* A row as Gui's MenuRow draws one: 28px, its text 8px in, 12px. */
.row {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-height: 28px;
  padding: 4px 8px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--fg);
  font: inherit;
  font-size: 12px;
  line-height: 16px;
  text-align: left;
  cursor: default;
  outline: none;
}
/* Under the pointer or the arrow keys: the selected fill, and nothing on it left subtle. */
.row.active {
  background: var(--selected);
}
.row.active .icon,
.row.active .sublabel,
.row.active .shortcut,
.row.active .chevron {
  color: var(--muted);
}
.row.disabled {
  opacity: 0.5;
  pointer-events: none;
}
/* The check, in a column of its own before the icons, in a panel where something's checked */
.check {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 12px;
  height: 12px;
  flex-shrink: 0;
  color: var(--fg);
}
.icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 14px;
  flex-shrink: 0;
  color: var(--subtle);
}
.text {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-width: 0;
}
.label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sublabel {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11px;
  line-height: 14px;
  color: var(--subtle);
}
.shortcut {
  flex-shrink: 0;
  margin-left: 16px;
  font-size: 11px;
  line-height: 16px;
  font-weight: 500;
  color: var(--subtle);
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}
.chevron {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 12px;
  height: 12px;
  margin-left: 8px;
  flex-shrink: 0;
  color: var(--subtle);
}
</style><body><div id="root"></div><script>
(() => {
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const ICONS = ${JSON.stringify(ICON_PATHS)};
  const PAD = 8;
  const SUB_GAP = 0;
  const root = document.getElementById('root');
  let settle = null;
  let panels = [];
  let closeTimer = null;

  function cancelClose() {
    if (closeTimer) {
      clearTimeout(closeTimer);
      closeTimer = null;
    }
  }

  function svgPaths(paths, viewBox, size, strokeWidth) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', viewBox);
    svg.setAttribute('fill', 'none');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('aria-hidden', 'true');
    for (const d of paths) {
      const path = document.createElementNS(SVG_NS, 'path');
      path.setAttribute('d', d);
      path.setAttribute('stroke', 'currentColor');
      path.setAttribute('stroke-width', String(strokeWidth));
      path.setAttribute('stroke-linecap', 'round');
      path.setAttribute('stroke-linejoin', 'round');
      svg.appendChild(path);
    }
    return svg;
  }

  function finish(result) {
    cancelClose();
    const done = settle;
    settle = null;
    root.replaceChildren();
    panels = [];
    if (done) done(result);
  }

  function closeFrom(depth) {
    while (panels.length > depth) {
      const removed = panels.pop();
      removed.el.remove();
    }
  }

  // The row under the pointer is where it is; one the arrows reach scrolls clear of the faded
  // edges (the list's scroll-padding), never under a resting pointer.
  function highlight(panel, idx, keys) {
    panel.rows.forEach((r, i) => r.el.classList.toggle('active', i === idx));
    panel.active = idx;
    if (keys && idx >= 0 && panel.rows[idx]) {
      panel.rows[idx].el.scrollIntoView({ block: 'nearest' });
    }
  }

  function openPanel(items, depth, anchor) {
    cancelClose();
    closeFrom(depth);
    const el = document.createElement('div');
    el.className = 'menu';
    el.setAttribute('role', 'menu');
    el.dataset.guiPopupMenu = String(depth);

    const list = document.createElement('div');
    list.className = 'list';
    el.appendChild(list);
    const hasCheck = items.some((it) => it.type === 'item' && it.checked);
    const hasIcon = items.some((it) => it.type === 'item' && Boolean(it.icon));
    const rows = [];
    const panel = { el, rows, active: -1, depth };

    el.addEventListener('pointerenter', () => cancelClose());

    items.forEach((item) => {
      if (item.type === 'separator') {
        const sep = document.createElement('div');
        sep.className = 'sep';
        sep.setAttribute('role', 'separator');
        list.appendChild(sep);
        return;
      }
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = item.enabled ? 'row' : 'row disabled';
      btn.setAttribute('role', item.checkable ? 'menuitemcheckbox' : 'menuitem');
      if (item.checkable) btn.setAttribute('aria-checked', String(item.checked));
      if (!item.enabled) btn.setAttribute('aria-disabled', 'true');
      if (item.submenu) btn.setAttribute('aria-haspopup', 'menu');

      if (hasCheck) {
        const check = document.createElement('span');
        check.className = 'check';
        if (item.checked) {
          check.appendChild(svgPaths(['M2.5 6.2L5 8.7L9.5 3.5'], '0 0 12 12', 12, 1.7));
        }
        btn.appendChild(check);
      }
      if (hasIcon) {
        const icon = document.createElement('span');
        icon.className = 'icon';
        if (item.icon && ICONS[item.icon]) {
          icon.appendChild(svgPaths(ICONS[item.icon], '0 0 24 24', 13.5, 1.75));
        }
        btn.appendChild(icon);
      }

      const textWrap = document.createElement('span');
      textWrap.className = 'text';
      const label = document.createElement('span');
      label.className = 'label';
      label.textContent = item.label;
      textWrap.appendChild(label);
      if (item.sublabel) {
        const sub = document.createElement('span');
        sub.className = 'sublabel';
        sub.textContent = item.sublabel;
        textWrap.appendChild(sub);
      }
      btn.appendChild(textWrap);

      if (item.shortcut && !item.submenu) {
        const shortcut = document.createElement('span');
        shortcut.className = 'shortcut';
        shortcut.textContent = item.shortcut;
        btn.appendChild(shortcut);
      }

      if (item.submenu) {
        const chevron = document.createElement('span');
        chevron.className = 'chevron';
        chevron.appendChild(svgPaths(['M4.5 2.5L8 6L4.5 9.5'], '0 0 12 12', 11, 1.5));
        btn.appendChild(chevron);
      }

      const rowIndex = rows.length;
      const entry = { el: btn, item };
      rows.push(entry);

      if (item.enabled) {
        btn.addEventListener('pointerenter', () => {
          cancelClose();
          highlight(panel, rowIndex);
          if (item.submenu) {
            openPanel(item.submenu, depth + 1, {
              parentRect: btn.getBoundingClientRect(),
              panelRect: el.getBoundingClientRect(),
            });
          } else if (panels.length > depth + 1) {
            closeTimer = setTimeout(() => {
              closeTimer = null;
              closeFrom(depth + 1);
            }, 110);
          }
        });
        btn.addEventListener('pointerdown', (event) => {
          event.stopPropagation();
        });
        btn.addEventListener('click', (event) => {
          event.stopPropagation();
          if (item.submenu) {
            openPanel(item.submenu, depth + 1, {
              parentRect: btn.getBoundingClientRect(),
              panelRect: el.getBoundingClientRect(),
            });
            return;
          }
          finish({ action: 'select', id: item.id });
        });
      }

      list.appendChild(btn);
    });

    root.appendChild(el);
    panels.push(panel);

    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const rect = el.getBoundingClientRect();
    let x = PAD;
    let y = PAD;
    if (anchor.parentRect && anchor.panelRect) {
      x = anchor.panelRect.right + SUB_GAP;
      if (x + rect.width > vw - PAD) {
        x = Math.max(PAD, anchor.panelRect.left - rect.width - SUB_GAP);
      }
      // Its first row level with the row it opens from: up by its border and its list's inset.
      y = Math.max(PAD, anchor.parentRect.top - ${ROW_INSET + 1});
      if (y + rect.height > vh - PAD) {
        y = Math.max(PAD, vh - rect.height - PAD);
      }
    } else {
      x = Math.max(PAD, anchor.x);
      y = Math.max(PAD, anchor.y);
      if (x + rect.width > vw - PAD) x = Math.max(PAD, vw - rect.width - PAD);
      if (y + rect.height > vh - PAD) {
        const above = anchor.y - rect.height;
        y = above >= PAD ? above : Math.max(PAD, vh - rect.height - PAD);
      }
    }
    el.style.left = Math.round(x) + 'px';
    el.style.top = Math.round(y) + 'px';
    requestAnimationFrame(() => el.classList.add('open'));
    return panel;
  }

  function move(panel, step) {
    const enabled = panel.rows
      .map((r, i) => (r.item.enabled ? i : -1))
      .filter((i) => i >= 0);
    if (!enabled.length) return;
    const current = enabled.indexOf(panel.active);
    const next =
      current === -1
        ? step > 0
          ? enabled[0]
          : enabled[enabled.length - 1]
        : enabled[(current + step + enabled.length) % enabled.length];
    highlight(panel, next, true);
  }

  root.addEventListener('pointerdown', (event) => {
    if (event.target === root) finish({ action: 'dismiss' });
  });

  window.addEventListener('keydown', (event) => {
    if (!panels.length) return;
    const top = panels[panels.length - 1];
    if (event.key === 'Escape') {
      event.preventDefault();
      if (panels.length > 1) closeFrom(panels.length - 1);
      else finish({ action: 'dismiss' });
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      move(top, 1);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      move(top, -1);
    } else if (event.key === 'ArrowRight') {
      const current = top.active >= 0 ? top.rows[top.active] : null;
      if (current?.item.submenu) {
        event.preventDefault();
        const sub = openPanel(current.item.submenu, top.depth + 1, {
          parentRect: current.el.getBoundingClientRect(),
          panelRect: top.el.getBoundingClientRect(),
        });
        move(sub, 1);
      }
    } else if (event.key === 'ArrowLeft') {
      if (panels.length > 1) {
        event.preventDefault();
        closeFrom(panels.length - 1);
      }
    } else if (event.key === 'Enter' || event.key === ' ') {
      const current = top.active >= 0 ? top.rows[top.active] : null;
      if (!current || !current.item.enabled) return;
      event.preventDefault();
      if (current.item.submenu) {
        const sub = openPanel(current.item.submenu, top.depth + 1, {
          parentRect: current.el.getBoundingClientRect(),
          panelRect: top.el.getBoundingClientRect(),
        });
        move(sub, 1);
      } else {
        finish({ action: 'select', id: current.item.id });
      }
    }
  });

  window.__closeMenu = () => finish({ action: 'dismiss' });
  window.__openMenu = (data) => {
    finish({ action: 'dismiss' });
    return new Promise((resolve) => {
      settle = resolve;
      openPanel(data.items, 0, { x: data.x, y: data.y });
    });
  };
})();
</script></body>`

/**
 * Per-window transparent overlay that renders Gui's styled popup menus on Linux above native
 * child views (the preview, picker, guides, and chat views). Lazily created on first popup,
 * detached whenever closed, and dismissed cleanly on blur, resize, move, or window close.
 */
class WindowPopupMenu {
  private readonly view = new WebContentsView({
    webPreferences: { sandbox: true, contextIsolation: true, javascript: true },
  })
  private ready = false
  private seq = 0
  private active: { seq: number; callback?: () => void } | null = null
  private pending: {
    seq: number
    items: SerializedMenuItem[]
    actions: Map<number, () => void>
    x: number
    y: number
    focused: WebContents | null
    callback?: () => void
  } | null = null
  private disposed = false

  constructor(private readonly win: BrowserWindow) {
    this.view.setBackgroundColor('#00000000')
    this.view.setVisible(false)
    const wc = this.view.webContents
    wc.on('will-navigate', (event) => event.preventDefault())
    wc.setWindowOpenHandler(() => ({ action: 'deny' }))
    wc.on('did-finish-load', () => {
      this.ready = true
      const next = this.pending
      if (next && next.seq === this.seq) {
        this.pending = null
        void this.present(
          next.seq,
          next.items,
          next.actions,
          next.x,
          next.y,
          next.focused,
          next.callback,
        )
      }
    })
    wc.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(PAGE)}`).catch(() => undefined)
  }

  show(
    items: SerializedMenuItem[],
    actions: Map<number, () => void>,
    x: number,
    y: number,
    focused: WebContents | null,
    callback?: () => void,
  ) {
    if (this.disposed || this.win.isDestroyed() || items.length === 0) {
      callback?.()
      return
    }
    this.dismiss()
    const seq = ++this.seq
    if (!this.ready) {
      this.pending = { seq, items, actions, x, y, focused, callback }
      return
    }
    this.pending = null
    void this.present(seq, items, actions, x, y, focused, callback)
  }

  dismiss() {
    const previous = this.active
    const queued = this.pending
    this.active = null
    this.pending = null
    this.seq += 1
    this.detach()
    if (this.ready && !this.disposed && !this.view.webContents.isDestroyed()) {
      void this.view.webContents.executeJavaScript('window.__closeMenu?.()').catch(() => undefined)
    }
    queued?.callback?.()
    previous?.callback?.()
  }

  private detach() {
    if (this.disposed || this.win.isDestroyed()) return
    this.view.setVisible(false)
    const { contentView } = this.win
    if (contentView.children.includes(this.view)) contentView.removeChildView(this.view)
  }

  private async present(
    seq: number,
    items: SerializedMenuItem[],
    actions: Map<number, () => void>,
    x: number,
    y: number,
    focused: WebContents | null,
    callback?: () => void,
  ) {
    const wc = this.view.webContents
    if (this.disposed || this.win.isDestroyed() || wc.isDestroyed()) {
      callback?.()
      return
    }
    const [width = 0, height = 0] = this.win.getContentSize()
    if (width <= 0 || height <= 0) {
      callback?.()
      return
    }
    this.active = { seq, callback }
    this.view.setBounds({ x: 0, y: 0, width, height })
    const { contentView } = this.win
    const at = contentView.children.indexOf(this.view)
    if (at !== contentView.children.length - 1) {
      if (at !== -1) contentView.removeChildView(this.view)
      contentView.addChildView(this.view)
    }
    this.view.setVisible(true)
    wc.focus()

    let result: MenuResult = { action: 'dismiss' }
    try {
      const payload = JSON.stringify({ items, x: Math.round(x), y: Math.round(y) }).replace(
        /[\u2028\u2029]/g,
        (ch) => (ch === '\u2028' ? '\\u2028' : '\\u2029'),
      )
      const reply = (await wc.executeJavaScript(`window.__openMenu(${payload})`)) as
        | MenuResult
        | undefined
      if (reply && (reply.action === 'select' || reply.action === 'dismiss')) result = reply
    } catch {
      result = { action: 'dismiss' }
    }

    if (this.active?.seq !== seq) return
    this.active = null
    this.detach()
    if (focused && !focused.isDestroyed() && !this.win.isDestroyed()) focused.focus()
    // Match Electron's Menu.popup order: run the chosen item's click handler before callback.
    if (result.action === 'select') actions.get(result.id)?.()
    callback?.()
  }

  destroy() {
    if (this.disposed) return
    this.dismiss()
    this.disposed = true
    if (!this.view.webContents.isDestroyed()) this.view.webContents.close()
  }
}

const menus = new WeakMap<BrowserWindow, WindowPopupMenu>()

function windowPopupMenu(win: BrowserWindow): WindowPopupMenu {
  let overlay = menus.get(win)
  if (!overlay) {
    const made = new WindowPopupMenu(win)
    overlay = made
    menus.set(win, made)
    const dismiss = () => made.dismiss()
    win.on('blur', dismiss)
    win.on('hide', dismiss)
    win.on('minimize', dismiss)
    win.on('resize', dismiss)
    win.on('move', dismiss)
    win.on('enter-full-screen', dismiss)
    win.on('leave-full-screen', dismiss)
    win.once('closed', () => {
      menus.delete(win)
      made.destroy()
    })
  }
  return overlay
}

/**
 * Computes window-relative popup coordinates from an explicit anchor or the OS cursor.
 * When no anchor is passed and the cursor isn't usable (such as `{0, 0}` on Wayland or outside the
 * window when opened from a keyboard shortcut), falls back to a centered spot below the toolbar.
 */
export function resolveMenuOrigin({
  x,
  y,
  cursor,
  bounds,
}: {
  x?: number
  y?: number
  cursor: { x: number; y: number }
  bounds: { x: number; y: number; width: number; height: number }
}): { x: number; y: number } {
  if (typeof x === 'number' && typeof y === 'number' && Number.isFinite(x) && Number.isFinite(y)) {
    return { x: Math.round(x), y: Math.round(y) }
  }
  const inside =
    !(cursor.x === 0 && cursor.y === 0) &&
    cursor.x >= bounds.x &&
    cursor.x <= bounds.x + bounds.width &&
    cursor.y >= bounds.y &&
    cursor.y <= bounds.y + bounds.height
  if (inside) {
    return {
      x: Math.round(cursor.x - bounds.x),
      y: Math.round(cursor.y - bounds.y),
    }
  }
  return {
    x: Math.max(8, Math.round(bounds.width / 2 - 110)),
    y: 48,
  }
}

function menuOrigin(win: BrowserWindow, x?: number, y?: number): { x: number; y: number } {
  return resolveMenuOrigin({
    x,
    y,
    cursor: screen.getCursorScreenPoint(),
    bounds: win.getContentBounds(),
  })
}

/** A name as a menu item's label: in native menus a lone "&" marks a key and isn't drawn. */
export const menuLabel = (name: string) => (IS_LINUX ? name : name.replaceAll('&', '&&'))

/**
 * Shows a popup menu from `template`. On macOS and Windows this delegates directly to Electron's
 * native `Menu.buildFromTemplate(template).popup(...)`; on Linux it opens Gui's styled popup
 * menu overlay above the window's native views.
 */
export function popupMenu(template: MenuItemConstructorOptions[], options: PopupMenuOptions) {
  hideWindowTooltip(options.window)
  if (!IS_LINUX) {
    Menu.buildFromTemplate(template).popup(options)
    return
  }
  const focused = webContents.getFocusedWebContents()
  const { items, actions } = serializeTemplate(template, options.window, focused)
  const { x, y } = menuOrigin(options.window, options.x, options.y)
  windowPopupMenu(options.window).show(items, actions, x, y, focused, options.callback)
}

/**
 * Shows an already-built Electron `Menu` (such as `Menu.getApplicationMenu()`). On macOS and
 * Windows this delegates directly to `menu.popup(...)`; on Linux it opens Gui's styled overlay.
 */
export function popupBuiltMenu(menu: Menu, options: PopupMenuOptions) {
  hideWindowTooltip(options.window)
  if (!IS_LINUX) {
    menu.popup(options)
    return
  }
  const focused = webContents.getFocusedWebContents()
  const { items, actions } = serializeBuiltItems(menu.items, options.window, focused)
  const grouped = groupAppMenuItems(items)
  const { x, y } = menuOrigin(options.window, options.x, options.y)
  windowPopupMenu(options.window).show(grouped, actions, x, y, focused, options.callback)
}
