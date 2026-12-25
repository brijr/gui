/**
 * Design-token colors that native code needs, per appearance. They repeat values from
 * src/renderer/src/styles.css; keep the two in sync.
 */

/** --surface: window backgrounds, shown while a page loads and as the window resizes. */
export const SURFACE = { light: '#f8f8fa', dark: '#1e1e21' } as const

/** --accent: the element highlight in the preview. */
export const ACCENT = { light: '#0066ff', dark: '#5c9dff' } as const

/** --accent-soft: an accent area's fill, such as where the chat docks if let go. */
export const ACCENT_SOFT = {
  light: { r: 0, g: 102, b: 255, a: 0.1 },
  dark: { r: 92, g: 157, b: 255, a: 0.16 },
} as const

/** --fill: quiet neutral areas, such as the highlight's margin. */
export const FILL = {
  light: { r: 0, g: 0, b: 0, a: 0.06 },
  dark: { r: 255, g: 255, b: 255, a: 0.08 },
} as const

/**
 * Floating tooltip pill colors, matching --fg/--surface in light and --overlay/--fg in dark.
 * Dark `muted` is a step brighter than --subtle, for the shortcut on the pill.
 */
export const TOOLTIP = {
  light: {
    bg: '#18181a',
    fg: '#f8f8fa',
    muted: 'rgb(248 248 250 / 0.72)',
    border: 'rgb(255 255 255 / 0.1)',
    shadow: '0 4px 12px rgb(0 0 0 / 0.18), 0 1px 3px rgb(0 0 0 / 0.08)',
  },
  dark: {
    bg: '#2f2f34',
    fg: '#f0f0f2',
    muted: '#b4b4bc',
    border: 'rgb(255 255 255 / 0.14)',
    shadow: '0 6px 16px rgb(0 0 0 / 0.45), 0 1px 3px rgb(0 0 0 / 0.25)',
  },
} as const

/**
 * The Linux popup menu's colors (main/popup-menu.ts, a page of its own): --overlay, --fg,
 * --muted, --subtle, --selected, --line, --line-strong and --elevation-popover from
 * styles.css, the same values. Its frame and separators take --line, the scrollbar's thumb
 * --line-strong; on the selected row --subtle steps up to --muted, as in the app.
 */
export const POPUP_MENU = {
  light: {
    bg: '#ffffff',
    fg: '#18181a',
    muted: '#4d4d52',
    subtle: '#626267',
    selected: 'rgb(0 0 0 / 0.08)',
    line: 'rgb(0 0 0 / 0.08)',
    lineStrong: 'rgb(0 0 0 / 0.14)',
    shadow: '0 10px 28px rgb(0 0 0 / 0.12), 0 2px 6px rgb(0 0 0 / 0.06)',
  },
  dark: {
    bg: '#2f2f34',
    fg: '#f0f0f2',
    muted: '#b8b8bf',
    subtle: '#a0a0a8',
    selected: 'rgb(255 255 255 / 0.1)',
    line: 'rgb(255 255 255 / 0.08)',
    lineStrong: 'rgb(255 255 255 / 0.15)',
    shadow: '0 10px 28px rgb(0 0 0 / 0.5), 0 2px 6px rgb(0 0 0 / 0.3)',
  },
} as const
