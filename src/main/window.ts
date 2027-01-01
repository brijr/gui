import { EventEmitter } from 'node:events'
import { BrowserWindow, nativeTheme, shell, type WebContents } from 'electron'
import { boardNews } from '../shared/board-feed'
import { type FindAction, type FindCommand, type FindContext, findArea } from '../shared/find'
import { Events, type StartForm } from '../shared/ipc'
import {
  DRAWER_HEIGHT,
  FOCUS_BAR_HEIGHT,
  FOCUS_TRAFFIC_LIGHTS,
  TAB_ROW_HEIGHT,
  TAB_ROW_TRAFFIC_LIGHTS,
  TOOLBAR_HEIGHT,
  TRAFFIC_LIGHTS,
} from '../shared/layout'
import { IS_LINUX, IS_MAC } from '../shared/platform'
import { type Place, placeIndex } from '../shared/shortcuts'
import type {
  BoardState,
  ComparisonView,
  RecentBoard,
  RecentProject,
  Rect,
  TabInfo,
  WindowNews,
  WindowState,
} from '../shared/types'
import { type ClosedTab, ClosedTabs, reopenIndex } from './closed-tabs'
import { windowChrome } from './os'
import { onScreen } from './page-capture'
import { PAGE_ANSWER_MS } from './page-script'
import { popupMenu } from './popup-menu'
import { getPrefs, setPrefs } from './prefs'
import { guardAppContents, loadRenderer, PRELOAD } from './renderer'
import { SheetStills } from './sheet-stills'
import { speechModel } from './speech-model'
import { ProjectTab, type TabHost } from './tab'
import { followSurface, surfaceColor } from './theme'
import { hideWindowTooltip } from './tooltip'
import { userActed } from './user-input'
import {
  focusWindow,
  showWindow,
  showWindowInactive,
  smallestWindow,
  whenPictured,
} from './window-presentation'
import { within } from './within'

export {
  focusWindow,
  keepInBackground,
  keepOnScreen,
  showWindow,
  showWindowInactive,
} from './window-presentation'

const windows = new Set<ProjectWindow>()
/** The window focused last, for opening a project while Gui is in the background. */
let lastFocused: ProjectWindow | null = null

/**
 * How long a sheet over the window (the shortcuts, a change's before and after) takes to fade
 * out (lib/dialog.tsx closes in --motion-pop, with or without reduced motion, in styles.css).
 * The tab's views wait it out, under their pictures (sheet-stills.ts).
 */
const SHEET_EXIT_MS = 160

/**
 * A window showed another tab, so menus that act on the active tab may now mean another; or
 * its tabs changed, which menus that act on its tabs follow; or its active tab changed in a
 * way menus may follow (a permission card came or went).
 */
export const windowEvents = new EventEmitter<{ activeTab: []; tabs: []; changed: [] }>()

/** The window a page belongs to: its chrome, or one of its tabs' chat panels. */
export function findWindow(sender: WebContents) {
  for (const win of windows) if (win.owns(sender)) return win
  return undefined
}

/** The tab a page acts on: a chat panel's own tab, or the active tab for a window's chrome. */
export function findTab(sender: WebContents) {
  return findWindow(sender)?.tabFor(sender)
}

/** The focused project window, counting its tab's popped-out chat as part of it. */
export function focusedWindow() {
  const focused = BrowserWindow.getFocusedWindow()
  if (!focused) return undefined
  for (const win of windows) {
    if (win.win === focused || win.tabs.some((tab) => tab.popoutWindow === focused)) return win
  }
  return undefined
}

/** The focused window, or the one focused last while Gui is in the background. */
export function lastFocusedWindow() {
  const last = lastFocused && windows.has(lastFocused) ? lastFocused : undefined
  return focusedWindow() ?? last ?? allWindows()[0]
}

export function allWindows() {
  return [...windows]
}

export function allTabs() {
  return allWindows().flatMap((win) => win.tabs)
}

/** The user's preview sizes changed (prefs): every window's viewport menu lists them. */
export function shareViewportPresets() {
  for (const win of windows) win.viewportPresetsChanged()
}

/** Every tab's start screen lists the canvases as they are now. */
export function shareBoards(boards: RecentBoard[]) {
  for (const tab of allTabs()) tab.setRecentBoards(boards)
}

/**
 * A Gui window: the chrome renderer (tab strip, toolbar, canvas, logs) and its tabs, each a
 * project with its own preview, chat, dev server and agent (tab.ts). The active tab's views
 * are in the window and the chrome shows its state; the other tabs keep running unseen.
 */
export class ProjectWindow implements TabHost {
  readonly win: BrowserWindow
  /** The chrome's canvas, reported by the renderer; the active tab lays out over it. */
  canvas: Rect = { x: 0, y: 0, width: 0, height: 0 }
  private list: ProjectTab[]
  private active: ProjectTab
  /** The tab strip as last sent to the chrome, so a tab's status change resends it once. */
  private sentTabs = ''
  /** The canvas as the chrome last heard of it: a message says only what changed since. */
  private sentBoard: BoardState | null = null
  /** How many messages about its state the chrome has been sent (WindowState.seq) */
  private seq = 0
  /** Where the traffic lights are: the toolbar's, the tab row's or focus mode's spot. */
  private lights: { x: number; y: number } = TRAFFIC_LIGHTS
  /** Focus mode (WindowState.focusMode). */
  private focus = false
  /**
   * The chrome's sheet open over the window: Keyboard Shortcuts (WindowState.shortcutsOpen),
   * Custom Size… (WindowState.viewportSheetOpen) or the speech model's (WindowState.speechSheet).
   */
  private sheet: 'shortcuts' | 'viewport' | 'speech' | null = null
  /** A change's before and after are open over the window (WindowState.comparison). */
  private comparison: ComparisonView | null = null
  private comparisons = 0
  /** A sheet has closed and is still fading out, with the tab's views kept hidden till then. */
  private sheetLeaving: NodeJS.Timeout | null = null
  /**
   * A sheet is open over the tab's views, or still fading out: they're hidden, and pictured
   * under it when they could be (`stills`).
   */
  private covered = false
  /** The page's view reaches past the canvas that clips it (`setPageOverChrome`). */
  private pageOverChrome = false
  /**
   * A sheet asked for waits on the pictures of the tab's views (`pictureViews`): it opens, and
   * the views hide, once they're drawn under where it will be. Till then the chrome isn't told.
   */
  private picturing = false
  /** The tab's views pictured under a sheet, in the chrome, while they're hidden */
  private readonly stills: SheetStills
  /** The appearance changed: pictures under a sheet no longer match the views */
  private readonly themeChanged = () => this.stills.drop(true)
  /** Tabs closed in this window, for File → Reopen Closed Tab */
  private closed = new ClosedTabs()
  private disposed = false

  /**
   * Opens with a start-screen tab, or with `tab`, moved here from another window. `inactive`:
   * it shows without taking the keyboard, for an agent outside Gui (outside-open.ts).
   */
  constructor(tab?: ProjectTab, { inactive = false }: { inactive?: boolean } = {}) {
    this.win = new BrowserWindow({
      width: 1440,
      height: 920,
      ...smallestWindow(),
      show: false,
      title: 'Gui',
      ...windowChrome(),
      backgroundColor: surfaceColor(),
      webPreferences: { preload: PRELOAD, sandbox: true, contextIsolation: true },
    })
    followSurface(this.win)
    guardAppContents(this.win.webContents)
    this.win.webContents.on('input-event', (_event, input) => {
      userActed()
      this.active?.touched(input.type)
    })
    this.stills = new SheetStills(this.win.webContents)
    nativeTheme.on('updated', this.themeChanged)
    this.win.on('resize', () => this.active.layout())
    // Full screen hides the traffic lights; the chrome takes back the room it kept for them.
    // Full screen hides the traffic lights: the chrome and the sidebar's header take back
    // the room they kept for them.
    this.win.on('enter-full-screen', () => {
      this.sendState()
      this.active.layout()
    })
    this.win.on('leave-full-screen', () => {
      this.sendState()
      this.active.layout()
    })
    this.win.on('maximize', () => {
      this.sendState()
      this.active.layout()
    })
    this.win.on('unmaximize', () => {
      this.sendState()
      this.active.layout()
    })
    // The title is the active tab's project, not the chrome page's own.
    this.win.on('page-title-updated', (event) => event.preventDefault())
    this.win.on('focus', () => {
      lastFocused = this
      // A branch switched in Terminal meanwhile shows in the toolbar.
      void this.active.refreshBranch(true)
    })
    // Minimized or hidden (⌘H), nobody sees the chat in it: its page rests until it's back.
    // (On macOS show and hide follow what's really on screen; focus, in case one is missed.)
    const shownChanged = () => {
      // Quitting takes the tabs away before the window. Then Settings going, or on Linux the
      // chat's own window, hands this one the keyboard, with no chat left to be told.
      if (this.disposed) return
      this.active.windowShownChanged()
      this.syncChromeDrawing()
    }
    this.win.on('show', shownChanged)
    this.win.on('hide', shownChanged)
    this.win.on('minimize', shownChanged)
    this.win.on('restore', shownChanged)
    this.win.on('focus', shownChanged)
    whenPictured(this.win, () => {
      if (inactive) showWindowInactive(this.win)
      else showWindow(this.win)
      // Shown by us: said now, whatever macOS reports of it (nothing, opened behind others).
      shownChanged()
    })
    this.win.on('closed', () => this.dispose())
    loadRenderer(this.win.webContents, 'index').catch((error) =>
      console.error('[gui] failed to load index', error),
    )

    tab?.moveTo(this)
    this.active = tab ?? new ProjectTab(this)
    this.list = [this.active]
    windows.add(this)
    this.active.activate()
    this.syncChrome()
  }

  owns(wc: WebContents) {
    return wc === this.win.webContents || this.list.some((tab) => tab.owns(wc))
  }

  /** A chat panel's own tab; for the chrome, the tab it shows. */
  tabFor(wc: WebContents) {
    if (wc === this.win.webContents) return this.active
    return this.list.find((tab) => tab.owns(wc))
  }

  get tabs(): readonly ProjectTab[] {
    return this.list
  }

  get activeTab() {
    return this.active
  }

  get chromeHeight() {
    if (this.focus) return FOCUS_BAR_HEIGHT
    return TOOLBAR_HEIGHT + (this.list.length > 1 ? TAB_ROW_HEIGHT : 0)
  }

  get focusMode() {
    return this.focus
  }

  /** Asked for, if still waiting on its pictures: ⌘/ again closes it. */
  get shortcutsOpen() {
    return this.sheet === 'shortcuts'
  }

  get sheetShown() {
    return this.covered
  }

  get sheetHasKeyboard() {
    return this.covered && this.sheetLeaving === null
  }

  isActive(tab: ProjectTab) {
    return tab === this.active && !this.disposed
  }

  setPageOverChrome(over: boolean) {
    if (over === this.pageOverChrome) return
    this.pageOverChrome = over
    this.syncChromeDrawing()
  }

  /**
   * On Linux, Chromium takes a zoomed-in page for covering the whole window: it sees the page's
   * view, not the clip that keeps it off the bars, and stops drawing them. So the chrome keeps
   * drawing until the page fits again, or nobody can see the window. Only the chrome: covered
   * by another window or behind a locked screen, the page and the chat still rest.
   */
  private syncChromeDrawing() {
    if (!IS_LINUX) return
    const chrome = this.win.webContents
    const rests = !this.pageOverChrome || this.win.isMinimized() || !this.win.isVisible()
    if (chrome.getBackgroundThrottling() !== rests) chrome.setBackgroundThrottling(rests)
  }

  /** The window's state, whole, for a page that asks: the next message it's sent builds on it. */
  getState(): WindowState {
    // A canvas changed since the last message goes in one first, for the page that had that.
    if (this.active.getState().board !== this.sentBoard) this.sendState()
    return this.currentState()
  }

  /** The active tab's state, with the tab strip. */
  private currentState(): WindowState {
    return {
      ...this.active.getState(),
      seq: this.seq,
      tabs: this.tabInfos(),
      activeTab: this.active.id,
      focusMode: this.focus,
      // A sheet waiting on its pictures isn't open yet.
      shortcutsOpen: this.sheet === 'shortcuts' && !this.picturing,
      comparison: this.picturing ? null : this.comparison,
      trafficLights: IS_MAC && !this.win.isFullScreen(),
      windowControls: IS_LINUX && !this.win.isFullScreen(),
      maximized: this.win.isMaximized(),
      drawerHeight: getPrefs().drawerHeight,
      viewportPresets: getPrefs().viewportPresets,
      viewportSheetOpen: this.sheet === 'viewport' && !this.picturing,
      speechSheet: this.sheet === 'speech' && !this.picturing ? speechModel.state : null,
    }
  }

  /** The user's preview sizes changed (prefs): this window's viewport menu lists them. */
  viewportPresetsChanged() {
    this.sendState()
  }

  setCanvasRect(rect: Rect) {
    this.canvas = rect
    this.active.layout()
  }

  /**
   * The user dragged the drawer's edge (or moved it with the keyboard): every window's drawer
   * is that tall from now on, as each next draws. This one's chrome already is.
   */
  setDrawerHeight(height: number) {
    // Any height a screen could show; each window draws it to fit (`drawerHeight`).
    const remembered = Math.round(Math.min(Math.max(height, DRAWER_HEIGHT.min), 10_000))
    if (remembered === getPrefs().drawerHeight) return
    setPrefs({ drawerHeight: remembered })
    this.sendState()
  }

  /**
   * ⌘\: only the preview, under a slim title bar, while there's a project to show. Nothing
   * else changes, so turning it off brings back what was showing. Anything that needs the
   * chat or the toolbar (⌘J, ⇧⌘L, a pick or a permission card) turns it off first.
   */
  setFocusMode(on: boolean) {
    const focus = on && this.active.getState().project !== null
    if (focus === this.focus) return
    hideWindowTooltip(this.win)
    // The preview grows into the window, or back, as the chrome slides away or returns.
    this.active.morphLayout('focus')
    this.focus = focus
    this.syncTrafficLights()
    this.active.layout()
    this.sendState()
    // The keys go to the page, where Esc ends focus mode; the chat that had them is hidden.
    if (focus && this.win.isFocused()) this.active.focusPreview()
    windowEvents.emit('changed')
  }

  /**
   * ⌘/: the chrome's Keyboard Shortcuts sheet, over the window. The preview and the chat are
   * views on top of the chrome, so they're hidden while it's open, pictured under it; it has
   * the keyboard.
   */
  setShortcutsOpen(open: boolean) {
    this.setSheet('shortcuts', open)
  }

  /** Custom Size…: the chrome's sheet that adds a preview size, over the window likewise. */
  setViewportSheetOpen(open: boolean) {
    this.setSheet('viewport', open)
  }

  /**
   * Record with Voice, without the speech model it needs: the chrome's sheet that offers it,
   * and shows it download. `closed` runs once the sheet is gone and the preview is back.
   */
  setSpeechSheetOpen(open: boolean, closed?: () => void) {
    this.setSheet('speech', open, closed)
  }

  /** The speech model's download got further, or ended. */
  speechModelChanged() {
    if (this.sheet === 'speech') this.sendState()
  }

  /** Opens `sheet` in place of any other, or closes it when it's the one open. */
  private setSheet(sheet: NonNullable<typeof this.sheet>, open: boolean, closed?: () => void) {
    const next = open ? sheet : this.sheet === sheet ? null : this.sheet
    if (next === this.sheet) return
    this.sheet = next
    // One sheet at a time: this one takes the other's place.
    if (next) this.comparison = null
    this.sheetChanged(next !== null, closed)
  }

  /**
   * A change's before and after, from a turn in the chat, over the window: larger than the
   * chat can show them, one at a time to flip between. Like the shortcuts sheet, it hides the
   * tab's views and has the keyboard while it's open.
   */
  openComparison(view: Omit<ComparisonView, 'id'>) {
    this.comparison = { ...view, id: ++this.comparisons }
    this.sheet = null
    // A chat popped out into its own window opened it: this window shows it.
    if (!this.win.isFocused()) focusWindow(this.win)
    this.sheetChanged(true)
  }

  /** Closes the before and after; the keyboard goes back to the chat, unless `refocus` is false. */
  closeComparison(refocus = true) {
    if (!this.comparison) return
    this.comparison = null
    this.sheetChanged(this.sheet !== null, refocus ? () => this.active.returnToChat() : undefined)
  }

  /**
   * A sheet opened or closed over the window. While one shows, the tab's views are hidden,
   * pictured under it (`pictureViews`); they come back once it has faded out, rather than
   * over it as it goes (then `closed`), and their pictures go once they've drawn again.
   */
  private sheetChanged(open: boolean, closed?: () => void) {
    hideWindowTooltip(this.win)
    if (open) {
      // Still waiting on the pictures: the sheet asked for by then is the one that opens.
      if (this.picturing) return
      if (!this.covered && this.pictureViews()) return
      this.coverViews()
      return
    }
    // Closed again before it opened (⌘/ twice): the views never left.
    if (this.picturing) {
      this.picturing = false
      this.stills.drop(false)
      closed?.()
      return
    }
    this.sendState()
    if (this.sheetLeaving) clearTimeout(this.sheetLeaving)
    this.sheetLeaving = setTimeout(() => {
      this.sheetLeaving = null
      if (this.disposed) return
      this.covered = false
      this.active.nameCardShown()
      this.active.layout()
      closed?.()
      void this.stills.dropUnder()
    }, SHEET_EXIT_MS)
  }

  /**
   * Pictures the tab's views for a sheet about to open, which opens once the pictures are
   * drawn where the views are, or without them if they aren't in time (as it would with none).
   * False, and it opens now, on a screen without views (start, setup), with one on its way
   * somewhere, or in a window out of sight: one hidden, minimized or covered doesn't wait.
   */
  private pictureViews() {
    const { win } = this
    if (!win.isVisible() || win.isMinimized() || !onScreen(win.webContents)) return false
    const views = this.active.stillViews()
    if (!views.length) return false
    this.picturing = true
    // Drawn or not (another tab showed meanwhile, which let them go), the sheet opens now.
    void this.stills.show(views).then(() => {
      // Closed again meanwhile (`sheetChanged`), or the window with it.
      if (!this.picturing || this.disposed) return
      this.picturing = false
      this.coverViews()
    })
    return true
  }

  /** The sheet shows: the views hide (over their pictures, if any) and it has the keyboard. */
  private coverViews() {
    this.sendState()
    // Opened again while it fades out: the views are still hidden.
    if (this.sheetLeaving) clearTimeout(this.sheetLeaving)
    this.sheetLeaving = null
    this.covered = true
    this.active.layout()
    this.win.webContents.focus()
  }

  // Shortcuts for the chrome's own controls (UiCommand)

  /** ⇧⌘L: the toolbar's address field, focused with its text selected. */
  focusAddress() {
    if (!this.active.getState().project) return shell.beep()
    this.setFocusMode(false)
    this.win.webContents.focus()
    this.send(Events.command, 'focusAddress')
  }

  /**
   * ⇧⌘S: the screenshot menu, under the toolbar's button, which shows what it did; in focus
   * mode, at the pointer.
   */
  screenshot() {
    if (!this.active.getState().project) return shell.beep()
    if (this.focus) void this.active.screenshotMenu()
    else this.send(Events.command, 'screenshot')
  }

  /**
   * ⌥⌘R: the toolbar's Record button, starting or stopping. Run as a user gesture, as a
   * click is: screen capture only starts from one. From Record's menu, `narrate` is the
   * choice made there (with your voice or not); ⌥⌘R starts the one chosen last.
   */
  recordPreview(narrate?: boolean) {
    const { project } = this.active.getState()
    if (!project || !this.active.canRecord || this.focus) return shell.beep()
    const detail = JSON.stringify(narrate === undefined ? null : { narrate })
    this.win.webContents
      .executeJavaScript(
        `window.dispatchEvent(new CustomEvent('gui:record', { detail: ${detail} }))`,
        true,
      )
      .catch(() => undefined)
  }

  /**
   * Edit → Find, Find Next or Find Previous (shared/find.ts): the find bar of the drawer's
   * terminal that has the keyboard, otherwise the preview's, under the toolbar. `focus` is the
   * page that had the keyboard when it was chosen.
   */
  async find(action: FindAction, focus: FindContext['focus']) {
    const inTerminal = focus === 'chrome' && (await this.terminalHasKeyboard())
    const previewShown = this.active.pageShown
    const area = findArea({ focus, inTerminal, previewShown })
    if (!area || this.disposed) return shell.beep()
    // The preview's find bar is under the toolbar, which focus mode hides.
    if (area === 'preview') this.setFocusMode(false)
    // Its field takes the keyboard. (Focusing web contents also raises its window.)
    if (action === 'show' && this.win.isFocused()) this.win.webContents.focus()
    const command: FindCommand = { action, area }
    this.send(Events.find, command)
  }

  /** Whether the keyboard is in one of the drawer's terminals, or its find bar. */
  private async terminalHasKeyboard() {
    const code = `!!document.activeElement?.closest('[data-find-scope="terminal"]')`
    return (await within(this.win.webContents.executeJavaScript(code), PAGE_ANSWER_MS)) === true
  }

  /**
   * ⇧⌘N and ⇧⌘O: the start screen's name or repo field, in this tab if it's a start screen
   * or a new one.
   */
  showStartForm(form: StartForm) {
    if (this.active.hasProject) this.newTab()
    this.setFocusMode(false)
    focusWindow(this.win)
    const { webContents } = this.win
    webContents.focus()
    this.active.keepLent()
    // A window just made has no page to tell yet.
    if (webContents.isLoading()) {
      webContents.once('did-finish-load', () => this.send(Events.command, form))
    } else this.send(Events.command, form)
  }

  // Tabs

  /** A start-screen tab at the end of the strip, shown. */
  newTab() {
    const tab = new ProjectTab(this)
    this.list.push(tab)
    this.showTab(tab)
    return tab
  }

  /** Whether File → Reopen Closed Tab has a tab to reopen. */
  get canReopenTab() {
    return this.closed.size > 0
  }

  /**
   * ⇧⌘T: the tab closed last, no longer remembered, with a start-screen tab where it was,
   * shown, to open its project in. Undefined when there's none to reopen.
   */
  reopenTab(): { closed: ClosedTab; tab: ProjectTab } | undefined {
    const closed = this.closed.pop()
    if (!closed) return undefined
    const tab = new ProjectTab(this)
    this.list.splice(reopenIndex(closed, this.list.length), 0, tab)
    this.showTab(tab)
    return { closed, tab }
  }

  /** Shows `tab`: its views go in the window and the chrome shows its state. */
  showTab(tab: ProjectTab) {
    if (!this.list.includes(tab)) return
    if (tab !== this.active) {
      hideWindowTooltip(this.win)
      // The before and after are the leaving tab's chat's, and under a sheet that stays,
      // the pictures are of its views.
      this.closeComparison(false)
      this.stills.drop(true)
      const previous = this.active
      this.active = tab
      previous.deactivate()
      // Typing goes to the chrome, not to a chat panel that just left the window. (Focusing
      // web contents also raises its window, which a background switch mustn't.)
      if (this.win.isFocused()) this.win.webContents.focus()
      // Focus mode shows a project; a start screen needs the toolbar.
      if (!tab.getState().project) this.setFocusMode(false)
      tab.activate()
      windowEvents.emit('activeTab')
    }
    this.syncChrome()
  }

  selectTab(id: string) {
    const tab = this.byId(id)
    if (tab) this.showTab(tab)
  }

  /** ⌘1 to ⌘8 show tabs 1 to 8, and ⌘9 the last; a number past the last tab does nothing. */
  showTabAt(place: Place) {
    const index = placeIndex(place, this.list.length)
    const tab = index === null ? undefined : this.list[index]
    if (tab) this.showTab(tab)
  }

  /** The next tab, or with `step` -1 the previous one, wrapping around. */
  showAdjacentTab(step: 1 | -1) {
    const count = this.list.length
    const next = this.list[(this.list.indexOf(this.active) + step + count) % count]
    if (next) this.showTab(next)
  }

  /**
   * Closes the tab like closing a window did: its agent and dev server stop without asking.
   * The last tab closes the window.
   */
  closeTab(id: string) {
    const tab = this.byId(id)
    if (!tab) return
    if (this.list.length === 1) {
      this.win.close()
      return
    }
    this.remember(tab)
    this.remove(tab)
    tab.dispose()
    this.syncChrome()
  }

  closeOtherTabs(id: string) {
    const keep = this.byId(id)
    if (!keep) return
    this.showTab(keep)
    const others = this.list.filter((tab) => tab !== keep)
    for (const tab of others) this.remember(tab)
    this.list = [keep]
    for (const tab of others) tab.dispose()
    this.syncChrome()
  }

  /** A tab about to close, to reopen later; a start screen has nothing to reopen. */
  private remember(tab: ProjectTab) {
    const root = tab.projectRoot
    if (!root) return
    const kind = tab.boardSession ? 'canvas' : 'project'
    this.closed.push({ kind, root, index: this.list.indexOf(tab) })
  }

  /** Puts the tab at `index` in the strip (dragging it there). */
  moveTab(id: string, index: number) {
    const tab = this.byId(id)
    if (!tab) return
    const rest = this.list.filter((other) => other !== tab)
    rest.splice(Math.max(0, Math.min(Math.round(index), rest.length)), 0, tab)
    this.list = rest
    this.syncChrome()
  }

  /** Gives the tab a window of its own; its agent and dev server carry on. */
  moveToNewWindow(id: string) {
    const tab = this.byId(id)
    if (!tab || this.list.length < 2) return
    this.remove(tab)
    this.syncChrome()
    return new ProjectWindow(tab)
  }

  showTabMenu(id: string, at?: { x: number; y: number }) {
    if (!this.byId(id)) return
    const others = this.list.length > 1
    popupMenu(
      [
        { label: 'Close Tab', click: () => this.closeTab(id) },
        { label: 'Close Other Tabs', enabled: others, click: () => this.closeOtherTabs(id) },
        { type: 'separator' },
        { label: 'Move Tab to New Window', enabled: others, click: () => this.moveToNewWindow(id) },
      ],
      { window: this.win, ...(at && { x: Math.round(at.x), y: Math.round(at.y) }) },
    )
  }

  /** Takes a tab out of the strip, showing its neighbor instead if it's the active one. */
  private remove(tab: ProjectTab) {
    const index = this.list.indexOf(tab)
    const neighbor = this.list[index + 1] ?? this.list[index - 1]
    this.list = this.list.filter((other) => other !== tab)
    if (tab === this.active && neighbor) this.showTab(neighbor)
  }

  // TabHost

  tabChanged(tab: ProjectTab, stateChanged: boolean) {
    if (this.disposed || !this.list.includes(tab)) return
    if (tab === this.active) {
      this.syncTitle()
      this.syncTrafficLights()
      windowEvents.emit('changed')
    }
    if (stateChanged && tab === this.active) {
      this.sendState()
      return
    }
    if (JSON.stringify(this.tabInfos()) !== this.sentTabs) this.sendState()
  }

  sendChrome(tab: ProjectTab, channel: string, payload: unknown) {
    if (tab === this.active) this.send(channel, payload)
  }

  shareRecent(recent: RecentProject[]) {
    for (const tab of allTabs()) tab.setRecent(recent)
  }

  shareBoards(boards: RecentBoard[]) {
    shareBoards(boards)
  }

  // Plumbing

  private tabInfos(): TabInfo[] {
    return this.list.map((tab) => ({
      id: tab.id,
      title: tab.title,
      kind: tab.kind,
      status: tab.status,
    }))
  }

  /** After the tabs changed: the traffic lights, the title and the chrome's state. */
  private syncChrome() {
    if (this.disposed) return
    this.syncTrafficLights()
    this.syncTitle()
    this.sendState()
    windowEvents.emit('tabs')
  }

  /**
   * In focus mode's title bar, the tab row's height while it shows (in the tab row, or the
   * chat sidebar's header, which is then as tall), or the toolbar's.
   */
  private syncTrafficLights() {
    if (!IS_MAC) return
    const tabbed = this.list.length > 1
    const lights = this.focus
      ? FOCUS_TRAFFIC_LIGHTS
      : tabbed
        ? TAB_ROW_TRAFFIC_LIGHTS
        : TRAFFIC_LIGHTS
    if (lights === this.lights) return
    this.lights = lights
    this.win.setWindowButtonPosition(lights)
  }

  /** The window is named like the active tab (its project), and is the project's proxy icon. */
  private syncTitle() {
    const title = this.active.title ?? 'Gui'
    if (this.win.getTitle() !== title) this.win.setTitle(title)
    const file = this.active.projectRoot ?? ''
    if (IS_MAC && this.win.getRepresentedFilename() !== file) this.win.setRepresentedFilename(file)
  }

  private sendState() {
    this.seq++
    const state = this.currentState()
    this.sentTabs = JSON.stringify(state.tabs)
    const news: WindowNews = { ...state, board: boardNews(this.sentBoard, state.board) }
    this.sentBoard = state.board
    this.send(Events.state, news)
  }

  private send(channel: string, payload: unknown) {
    if (!this.win.isDestroyed()) this.win.webContents.send(channel, payload)
  }

  private byId(id: string) {
    return this.list.find((tab) => tab.id === id)
  }

  private dispose() {
    if (this.disposed) return
    this.disposed = true
    if (this.sheetLeaving) clearTimeout(this.sheetLeaving)
    nativeTheme.off('updated', this.themeChanged)
    this.stills.drop(false)
    windows.delete(this)
    for (const tab of this.list) tab.dispose()
  }

  /** Synchronous teardown for app quit. */
  destroy() {
    this.dispose()
  }
}
