import type { BrowserWindow } from 'electron'
import type { ComparisonView, RecentBoard, RecentProject, Rect, WindowState } from '../shared/types'

export type TabState = Omit<
  WindowState,
  | 'tabs'
  | 'activeTab'
  | 'focusMode'
  | 'shortcutsOpen'
  | 'comparison'
  | 'trafficLights'
  | 'windowControls'
  | 'maximized'
  | 'drawerHeight'
  | 'viewportPresets'
  | 'viewportSheetOpen'
  | 'speechSheet'
  | 'seq'
>

/** The window a tab is in (window.ts), as the tab sees it. */
export interface TabHost {
  readonly win: BrowserWindow
  /** Where the chrome renderer's canvas is, which the active tab lays out over. */
  readonly canvas: Rect
  /** The window's chrome above the canvas: the toolbar, and the tab row while it shows. */
  readonly chromeHeight: number
  /** Focus mode: the preview alone, without the chat (WindowState.focusMode). */
  readonly focusMode: boolean
  /**
   * A sheet of the chrome's (the shortcuts, a change's before and after) is over the window,
   * open or still fading out, where the tab's views would hide it. Not while one waits on the
   * views' pictures (sheet-stills.ts): they stay on screen for those.
   */
  readonly sheetShown: boolean
  /**
   * The page is laid out larger than the canvas that clips it (zoomed in), or no longer is. On
   * Linux the chrome behind it has to be kept drawing meanwhile.
   */
  setPageOverChrome(over: boolean): void
  /** A sheet is open and has the keyboard, which nothing under it takes; fading out, it's free. */
  readonly sheetHasKeyboard: boolean
  setFocusMode(on: boolean): void
  /** Shows Custom Size…'s sheet over the window (WindowState.viewportSheetOpen). */
  setViewportSheetOpen(open: boolean): void
  /** Shows a change's before and after images over the window (WindowState.comparison). */
  openComparison(view: Omit<ComparisonView, 'id'>): void
  /** Shows the tab with this id, as clicking it in the strip does. */
  selectTab(id: string): void
  /** The tab whose views are in the window; only it lays out and talks to the chrome. */
  isActive(tab: { readonly id: string }): boolean
  /** The tab's state changed (`stateChanged`), or only what its tab in the strip shows. */
  tabChanged(tab: { readonly id: string }, stateChanged: boolean): void
  /** Main → the chrome renderer, dropped unless `tab` is the active tab. */
  sendChrome(tab: { readonly id: string }, channel: string, payload: unknown): void
  /** A project was added to the recent list: every tab's project menu lists it. */
  shareRecent(recent: RecentProject[]): void
  /** The canvases changed (one made, renamed or deleted): every start screen lists them. */
  shareBoards(boards: RecentBoard[]): void
}
