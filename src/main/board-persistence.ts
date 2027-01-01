import { lstat, realpath } from 'node:fs/promises'
import { basename, join, sep } from 'node:path'
import {
  BOARD_MANIFEST,
  type BoardManifest,
  isReadableManifest,
  parseManifest,
} from '../shared/board'
import { readKept, replaceFile } from './atomic-file'
import { manifestText } from './canvas-conflict'

/**
 * A canvas's manifest as it opens. A missing one is a new canvas. One git left a conflict in is
 * both its versions put together: git has them too, so nothing is kept aside, and the caller
 * saves it over the conflict. One that isn't a manifest (a bad hand edit, a damaged disk) is
 * moved aside to `canvas.json.broken-<time>` first, so rebuilding the board from its pages never
 * writes over the only copy of where its frames were, what they're called and its sections. One
 * that can't be read may well be good: it stays, and the canvas doesn't open.
 */
export async function openManifest(
  root: string,
  fallbackName = 'Untitled canvas',
): Promise<BoardManifest> {
  const path = join(root, BOARD_MANIFEST)
  const text = await readKept(path)
  if (text === null) return parseManifest(null, fallbackName)
  const good = manifestText(text) ?? text
  if (isReadableManifest(good)) return parseManifest(good, fallbackName)
  const aside = `${path}.broken-${Date.now()}`
  try {
    await replaceFile(path, aside)
  } catch (error) {
    // Rebuilt, it would be saved over the broken file: better the canvas doesn't open.
    throw new Error(`The canvas’s ${BOARD_MANIFEST} can’t be read or moved aside.`, {
      cause: error,
    })
  }
  console.warn(
    `[gui] ${path} couldn't be read; kept it as ${basename(aside)} and rebuilt the canvas from its pages`,
  )
  return parseManifest(null, fallbackName)
}

/**
 * Whether a link at `parts` in the canvas at `root` (its frames folder, a page in it) leads out
 * of the canvas, as one in a canvas from someone else can: what's there isn't the canvas's to
 * read, write or delete. The canvas itself may be behind any link, and nothing there is fine.
 */
export async function leadsOutside(root: string, ...parts: string[]): Promise<boolean> {
  let path = root
  for (const part of parts) {
    path = join(path, part)
    const info = await lstat(path).catch(() => null)
    if (!info) return false
    // A junction on Windows is one too.
    if (!info.isSymbolicLink()) continue
    const [real, realRoot] = await Promise.all([path, root].map((at) => realpath(at))).catch(
      () => [],
    )
    if (!real || (real !== realRoot && !real.startsWith(realRoot + sep))) return true
  }
  return false
}

/** Of a canvas's many pages, how many are read or written at the same time */
export const PAGES_AT_ONCE = 8

/** `each` of `items`, PAGES_AT_ONCE at a time; those begun are all over when it throws. */
export async function aFewAtOnce<T, R>(items: readonly T[], each: (item: T) => Promise<R>) {
  const results: R[] = []
  while (results.length < items.length) {
    const next = items.slice(results.length, results.length + PAGES_AT_ONCE)
    for (const made of await Promise.allSettled(next.map(each))) {
      if (made.status === 'rejected') throw made.reason
      results.push(made.value)
    }
  }
  return results
}

/** Before Gui writes or deletes in a canvas's `folder` (frames or assets) */
export async function requireOwnFolder(root: string, folder: string) {
  if (await leadsOutside(root, folder))
    throw new Error(
      `The canvas’s ${folder} folder is a link that leads out of the canvas, so Gui doesn’t change what’s in it.`,
    )
}

/** File-backed board operations share a lane with file watcher reconciliation. */
export class BoardMutations {
  private tail: Promise<unknown> = Promise.resolve()
  private closed = false

  run<T>(operation: () => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new Error('Canvas closed'))
    const result = this.tail.then(operation)
    // A failed operation must not prevent later operations, or final persistence.
    this.tail = result.catch(() => undefined)
    return result
  }

  close(): Promise<unknown> {
    this.closed = true
    return this.tail
  }
}

/**
 * A manifest as text to compare, whatever order its fields came in: Gui's own file is read back in
 * another than some of it was made in.
 */
const textOf = ({ name, large, camera, frames, sections }: BoardManifest) =>
  JSON.stringify([
    name,
    large,
    camera && [camera.x, camera.y, camera.zoom],
    frames.map(({ id, name, x, y, width, height }) => [id, name, x, y, width, height]),
    sections.map(({ id, name, frames }) => [id, name, frames]),
  ])

/**
 * A canvas's `canvas.json`. Git, the agent, a sync and another Gui write it too, so nothing is
 * saved over one that hasn't been read: `save` looks once more as it puts the new one in place.
 */
export class ManifestFile {
  private text = ''
  private manifest: BoardManifest = parseManifest(null, '')
  /** What's there isn't a manifest, or git left a conflict in it: a good copy goes over it. */
  private damaged = false
  /** None is there. */
  gone = false

  constructor(
    private readonly root: string,
    private readonly write: (
      manifest: BoardManifest,
      options: { shouldCommit: () => Promise<boolean> },
    ) => Promise<unknown>,
  ) {}

  /** As last read or saved */
  get known() {
    return this.manifest
  }

  /** `manifest` is what the file holds. */
  observe(manifest: BoardManifest) {
    this.manifest = manifest
    this.text = textOf(manifest)
  }

  holds(manifest: BoardManifest) {
    return !this.damaged && textOf(manifest) === this.text
  }

  /** What someone else wrote since; null when nobody did. Throws while it can't be read. */
  async read(): Promise<BoardManifest | null> {
    const text = await readKept(join(this.root, BOARD_MANIFEST))
    // Pulled into a conflict, both versions are on the board.
    const good = manifestText(text) ?? text
    this.gone = text === null
    this.damaged = good !== text || (good !== null && !isReadableManifest(good))
    if (good === null || !isReadableManifest(good)) return null
    const manifest = parseManifest(good, this.manifest.name)
    return textOf(manifest) === this.text ? null : manifest
  }

  /** False, with nothing saved, when someone else wrote it in the meantime. */
  async save(manifest: BoardManifest): Promise<boolean> {
    let theirs = false
    await this.write(manifest, {
      shouldCommit: async () => {
        theirs = (await this.read()) !== null
        return !theirs
      },
    })
    if (theirs) return false
    this.observe(manifest)
    this.gone = this.damaged = false
    return true
  }
}
