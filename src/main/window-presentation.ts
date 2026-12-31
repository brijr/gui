import { app, type BrowserWindow, type Display, screen } from 'electron'

/**
 * Unpackaged builds launched with GUI_E2E_BACKGROUND=1 (the end-to-end tests) show their
 * windows without activating Gui, so a test run doesn't take the keyboard from the app the
 * user is working in.
 */
const inBackground = !app.isPackaged && process.env.GUI_E2E_BACKGROUND === '1'

/**
 * GUI_E2E_HIDDEN=1 as well (a walkthrough's screenshots, a run beside someone's work): windows
 * are see-through and let clicks pass, so nothing shows on screen while pages still render.
 */
const hidden = inBackground && process.env.GUI_E2E_HIDDEN === '1'

/**
 * In the background, macOS isn't let bring Gui to the front at all, whatever shows a window
 * or a sheet, and it keeps out of the Dock and ⌘Tab.
 */
export function keepInBackground() {
  if (inBackground && process.platform === 'darwin') app.setActivationPolicy('prohibited')
  // A view shown under the real pointer still hears it (macOS, as the window lets it
  // through): leaving would drop the hover the tests' own pointer just made, and moving would
  // hover whatever the user's pointer is over. The pick overlay takes only the tests' moves,
  // which mark themselves with `guiE2eInput` (e2e/helpers/session.ts) as they send them.
  if (hidden)
    app.on('web-contents-created', (_event, contents) =>
      contents.on('before-mouse-event', (event, mouse) => {
        if (mouse.type === 'mouseEnter' || mouse.type === 'mouseLeave') event.preventDefault()
        else if (
          mouse.type === 'mouseMove' &&
          !(globalThis as { guiE2eInput?: boolean }).guiE2eInput &&
          contents.getURL().endsWith('/pick.html')
        )
          event.preventDefault()
      }),
    )
}

/** Desktops on Wayland that have no minimizing: a window that asks for it stays where it is. */
const NEVER_MINIMIZE = new Set(['sway', 'hyprland', 'niri'])

/**
 * Whether the desktop Gui runs on is one of those. They go by name, as nothing else tells: Chromium
 * takes a window it asked to minimize for minimized, everything looks the same to Gui from then
 * on, and what a desktop says it can do (`wm_capabilities`) isn't passed on, nor said by older ones.
 */
function neverMinimizes(env: Readonly<Record<string, string | undefined>>) {
  const names = env.XDG_CURRENT_DESKTOP
  if (names) return names.split(':').some((name) => NEVER_MINIMIZE.has(name.trim().toLowerCase()))
  // sway started from a console has no name, but what it starts gets its socket. In a desktop
  // with a name, one may be left over from an earlier session.
  return Boolean(env.SWAYSOCK && env.WAYLAND_DISPLAY)
}

/**
 * Where nothing is ever minimized, Minimize (its button, the menu, a shortcut) does nothing. The
 * window would stay on screen, but Chromium and Gui would let it rest, and it would hear no click
 * and no key until the desktop happened to resize it.
 */
export function keepOnScreen(platform = process.platform, env = process.env) {
  if (platform !== 'linux' || !neverMinimizes(env)) return
  app.on('browser-window-created', (_event, win) => {
    win.minimize = () => {}
  })
}

/**
 * How long a loaded window waits for its first picture on Linux before it shows anyway. Where
 * the picture is coming it nearly always has by then, and Settings on Wayland waits this long
 * every time.
 */
export const PICTURE_MS = 150

/**
 * Calls `show`, once, when a new window has its first picture (`ready-to-show`), so it doesn't
 * open empty. On Wayland a window that isn't shown yet sometimes never draws that picture
 * (electron/electron#48859), and Gui would run with no window at all. So on Linux a loaded page
 * is enough, a moment later: shown, it draws.
 */
export function whenPictured(win: BrowserWindow, show: () => void, platform = process.platform) {
  const linux = platform === 'linux'
  let done = false
  const once = () => {
    if (done || win.isDestroyed()) return
    done = true
    // Shown meanwhile, by opening Gui or Settings again: showing it twice would take the
    // keyboard back from wherever the user went.
    if (!linux || !win.isVisible()) show()
  }
  win.once('ready-to-show', once)
  // Loaded or failed to: either way there's nothing more to wait for.
  if (linux) win.webContents.once('did-stop-loading', () => setTimeout(once, PICTURE_MS))
}

/** The smallest Gui's window gets on a screen with room for it. */
const SMALLEST = { width: 960, height: 640 }

/**
 * The smallest Gui's window gets: on a small laptop, no larger than the screen without its
 * taskbar. Windows makes a window as large as its smallest, though it doesn't fit, so on
 * 1366 × 768 at 125% the message box and Send were under the taskbar. Of all screens, as the
 * window can be moved to any of them.
 */
export function smallestWindow(screens: Pick<Display, 'workArea'>[] = screen.getAllDisplays()) {
  return {
    minWidth: Math.min(SMALLEST.width, ...screens.map(({ workArea }) => workArea.width)),
    minHeight: Math.min(SMALLEST.height, ...screens.map(({ workArea }) => workArea.height)),
  }
}

/** Shows a window, in front and with the keyboard unless Gui runs in the background. */
export function showWindow(win: BrowserWindow) {
  if (hidden) {
    win.setOpacity(0)
    win.setIgnoreMouseEvents(true)
  }
  if (inBackground) win.showInactive()
  else win.show()
}

/**
 * Shows a window without taking the keyboard or bringing Gui to the front: an agent outside
 * Gui opened something in it while the user types in another app.
 */
export function showWindowInactive(win: BrowserWindow) {
  if (hidden) {
    win.setOpacity(0)
    win.setIgnoreMouseEvents(true)
  }
  if (!win.isVisible()) win.showInactive()
}

/** Brings a window to the front with the keyboard, unless Gui runs in the background. */
export function focusWindow(win: BrowserWindow, { steal = false } = {}) {
  if (inBackground) return
  if (steal && process.platform === 'darwin') app.focus({ steal: true })
  win.focus()
}
