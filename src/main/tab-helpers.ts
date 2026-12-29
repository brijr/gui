import { lstat, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { app, dialog, type NativeImage, nativeImage } from 'electron'
import { FRAMES_DIR } from '../shared/board'
import { MAX_PNG_BYTES } from '../shared/bounded'
import { type DeviceRect, shotRectFromDevice } from '../shared/coords'
import {
  hasDevServerConfig,
  type ImageAttachment,
  isAttachedProject,
  type PreviewFrame,
  type ProjectInfo,
  type Rect,
} from '../shared/types'
import { encodeWithin, fitWithin } from './agent-image'
import { SENSITIVE_PATH } from './auto-approve'
import { isOutside, projectEditPath } from './chat-paths'
import { appEnding } from './crash-reports'
import type { DeveloperToolsStatus } from './developer-tools'
import { isLoopback } from './loopback'
import { mayHoldSecrets } from './secret-files'
import { firstCommandWord, type InstallTarget } from './setup'
import type { TabState } from './tab-host'

const ATTACH_EDGE = 1568
const ATTACH_THUMBNAIL_EDGE = 160

/** A source path the inspector found, relative to the repo, as a file to edit; null outside it. */
export function sourceInProject(root: string, file: string) {
  const path = resolve(root, file)
  const inside = relative(root, path)
  if (!inside || inside.startsWith('..') || isAbsolute(inside)) return null
  return inside.split(sep).includes('node_modules') ? null : path
}

/**
 * Resolves an inspector-reported source path before Gui writes a Design-mode inline text edit.
 * Rejects symlinks, hardlinks (`nlink > 1`), escapes outside the real project root, sensitive
 * configs/dotfiles, and secret files. Returns the canonical path of an existing regular file.
 */
export async function resolveEditableSource(
  root: string,
  file: string,
  options?: { home?: string; protectedDirs?: string[] },
): Promise<string | null> {
  if (!sourceInProject(root, file)) return null
  const realRoot = await realpath(root).catch(() => null)
  if (!realRoot) return null
  const home = options?.home ?? (await realpath(homedir()).catch(() => homedir()))
  let protectedDirs = options?.protectedDirs
  if (!protectedDirs) {
    protectedDirs = []
    try {
      const userData = app.getPath('userData')
      if (userData) protectedDirs.push(await realpath(userData).catch(() => userData))
    } catch {
      // Outside Electron (unit tests) there is no app userData path.
    }
  }
  const rel = await projectEditPath(file, { root, realRoot, home, protectedDirs })
  if (!rel || SENSITIVE_PATH.test(rel) || mayHoldSecrets(rel)) return null
  const candidate = join(realRoot, ...rel.split('/'))
  const info = await lstat(candidate).catch(() => null)
  if (!info?.isFile() || info.nlink > 1) return null
  return candidate
}

/**
 * Resolves an open canvas frame file before inline text editing: must be a regular non-symlink,
 * non-hardlinked file inside `<boardRoot>/frames/` with no symlink ancestors below `boardRoot`.
 */
export async function resolveBoardFrameFile(
  boardRoot: string,
  framePath: string,
): Promise<string | null> {
  const realRoot = await realpath(boardRoot).catch(() => null)
  if (!realRoot) return null
  const framesDir = join(realRoot, FRAMES_DIR)
  const framesInfo = await lstat(framesDir).catch(() => null)
  if (!framesInfo?.isDirectory() || framesInfo.isSymbolicLink()) return null
  const target = resolve(boardRoot, framePath)
  const rel = [boardRoot, realRoot]
    .map((base) => relative(join(base, FRAMES_DIR), target))
    .find((candidate) => candidate !== '' && !isOutside(candidate))
  if (!rel || rel.includes('\0') || rel.split(/[\\/]/).some((part) => part.startsWith('.')))
    return null
  const parts = rel.split(sep)
  let current = framesDir
  for (const [index, part] of parts.entries()) {
    current = join(current, part)
    const info = await lstat(current).catch(() => null)
    if (!info || info.isSymbolicLink()) return null
    const last = index === parts.length - 1
    if (last ? !info.isFile() || info.nlink > 1 : !info.isDirectory()) return null
  }
  const realTarget = await realpath(current).catch(() => null)
  if (!realTarget?.startsWith(framesDir + sep)) return null
  return realTarget
}

/**
 * Whether a preview subframe (or subframe redirect) may navigate to `url`: only web or inline
 * blank/srcdoc URLs. Remote preview tabs block loopback subframes unless they match the tab's own
 * approved `remoteOrigin` (so loopback `gui_open_url` tabs keep same-origin iframes working while
 * never reaching other local ports/services).
 */
export function isAllowedPreviewFrameUrl(url: string, remoteOrigin: string | null): boolean {
  const allowedScheme = /^https?:/i.test(url) || /^about:(blank|srcdoc)(?:[?#]|$)/i.test(url)
  if (!allowedScheme) return false
  if (remoteOrigin && isLoopback(url)) {
    return originOf(url) === remoteOrigin
  }
  return true
}

export { appRoot } from './project'

/** Nothing to start here yet, or only a page that isn't the index.html an app would have. */
export function waitsForApp(project: ProjectInfo) {
  return !hasDevServerConfig(project) && (!project.staticSite || !!project.staticPage)
}

/** Commands that run on Node.js. */
const NODE_TOOLS = new Set(['node', 'npm', 'npx', 'pnpm', 'pnpx', 'yarn', 'corepack'])

/**
 * Whether getting the project going needs Node.js: anything Gui detects or installs does,
 * and so does an empty project the agent will build. A plain static HTML project (with no
 * dependencies to install), a Bun project (when every install uses Bun too), or a start
 * command of the user's own that runs something else (`python manage.py runserver`) with
 * nothing to install, doesn't.
 */
export function needsNode(project: ProjectInfo, installs: InstallTarget[]) {
  if (isAttachedProject(project)) return false
  if (project.staticSite && installs.length === 0) return false
  if (
    !project.custom &&
    project.packageManager === 'bun' &&
    installs.every((target) => target.packageManager === 'bun')
  ) {
    return false
  }
  if (!project.custom || installs.length > 0) return true
  if (project.custom.mode === 'attach') return false
  return NODE_TOOLS.has(firstCommandWord(project.custom.command))
}

export function originOf(url: string) {
  try {
    return new URL(url).origin
  } catch {
    return null
  }
}

/** `rect` (window coordinates) in the canvas's own. */
export function inCanvas(rect: Rect, canvas: Rect): Rect {
  return { ...rect, x: rect.x - canvas.x, y: rect.y - canvas.y }
}

export function clamp(value: number, min: number, max: number) {
  return Math.min(Math.max(value, min), Math.max(min, max))
}

/**
 * Where the before image sits in a larger after image, when the element changed size
 * (page coordinates in, the after image's own coordinates out). Null when both show the
 * same area, or the after image doesn't cover the before one.
 */
export function previewFrame(before: Rect, after: Rect): PreviewFrame | null {
  const same =
    Math.abs(before.width - after.width) <= 1 && Math.abs(before.height - after.height) <= 1
  const covers =
    before.x >= after.x - 1 &&
    before.y >= after.y - 1 &&
    before.x + before.width <= after.x + after.width + 1 &&
    before.y + before.height <= after.y + after.height + 1
  if (same || !covers) return null
  return {
    width: after.width,
    height: after.height,
    before: { ...before, x: before.x - after.x, y: before.y - after.y },
  }
}

/** A picked area's picture is this wide at most, as the page's is (inspector.ts `capture`). */
const CROP_WIDTH = 1200

/** `area` of a screenshot of a phone's `screen`, small enough for the agent. */
export function cropScreen(
  png: Uint8Array,
  area: DeviceRect,
  screen: { width: number; height: number },
) {
  const image = nativeImage.createFromBuffer(Buffer.from(png))
  if (image.isEmpty()) throw new Error('the screen couldn’t be read')
  const { x, y, width, height } = shotRectFromDevice(area, image.getSize().width / screen.width)
  const cropped = image.crop({
    x: Math.round(x),
    y: Math.round(y),
    width: Math.max(1, Math.round(width)),
    height: Math.max(1, Math.round(height)),
  })
  const { data, mimeType } = encodeWithin(fitWithin(cropped, { width: CROP_WIDTH }))
  return { data: data.toString('base64'), mimeType }
}

/** "<project> 2026-10-03 at 14.05.09", the way macOS names screenshots. */
export function screenshotName(project: string, date = new Date()) {
  const pad = (value: number) => String(value).padStart(2, '0')
  const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
  const time = `${pad(date.getHours())}.${pad(date.getMinutes())}.${pad(date.getSeconds())}`
  const base =
    project
      .replace(/[\p{Cc}/\\:]/gu, '-')
      .trim()
      .slice(0, 100) || 'Screenshot'
  return `${base} ${day} at ${time}`
}

/**
 * A screenshot as the composer attaches images: downscaled for the agent, a PNG unless
 * that's photo-sized, plus a small thumbnail for the transcript.
 */
export function chatImage(source: NativeImage, name: string): ImageAttachment {
  const image = fitImage(source, ATTACH_EDGE)
  // guard-ok no-encoding-on-main: at most ATTACH_EDGE on its long side
  const png = image.toPNG()
  const jpeg = png.length > MAX_PNG_BYTES
  // guard-ok no-encoding-on-main: a thumbnail
  const thumbnail = fitImage(source, ATTACH_THUMBNAIL_EDGE).toPNG()
  return {
    name: `${name}.${jpeg ? 'jpg' : 'png'}`,
    mimeType: jpeg ? 'image/jpeg' : 'image/png',
    data: (jpeg ? image.toJPEG(85) : png).toString('base64'),
    thumbnail: `data:image/png;base64,${thumbnail.toString('base64')}`,
  }
}

/** Scales an image down so its long side is at most `edge`. */
export function fitImage(image: NativeImage, edge: number) {
  const { width, height } = image.getSize()
  const scale = Math.min(1, edge / Math.max(width, height))
  if (scale === 1) return image
  return image.resize({
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
    quality: 'best',
  })
}

/** What the window says about Apple's developer tools: nothing until they're found missing. */
export function shownTools(status: DeveloperToolsStatus): TabState['developerTools'] {
  return status === 'missing' || status === 'installing' ? status : null
}

/** Quitting stops an export halfway. That isn't news, and a box would hold Gui open until OK. */
export function frameError(error: unknown) {
  if (appEnding()) return
  dialog.showErrorBox(
    'Couldn’t export the frame',
    error instanceof Error ? error.message : String(error),
  )
}
