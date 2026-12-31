import { mock } from 'bun:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import * as fsSync from 'node:fs'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BoardFrameLayout, BoardManifest, BoardSection } from '../src/shared/board'
import { ELECTRON_EXPORTS } from './electron-stand-in'

// For scripts that run in a process of their own (tests/fast): a canvas in a real folder, written
// by Gui and by others. Only Electron's pictures and the watcher are stand-ins.

export const base = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'gui-canvas-on-disk-test-')))
mock.module('electron', () => ({
  ...ELECTRON_EXPORTS,
  app: { ...ELECTRON_EXPORTS.app, getPath: () => join(base, 'data') },
}))

const nativeFs = { ...fsSync }
/** What's in the canvas's folder, each by when it was written. */
function look(root: string) {
  const files = new Map<string, string>()
  const note = (file: string) => {
    const info = nativeFs.statSync(join(root, file), { throwIfNoEntry: false })
    if (info) files.set(file, `${info.ino} ${info.mtimeMs}`)
  }
  note('canvas.json')
  try {
    for (const file of nativeFs.readdirSync(join(root, 'frames'))) note(`frames/${file}`)
  } catch {}
  return files
}
// Bun's own watcher misses changes on a busy machine, most of all right after it starts. The
// app's is Electron's.
mock.module('node:fs', () => ({
  ...nativeFs,
  watch: ((root: string, _options: unknown, heard: (event: string, file: string) => void) => {
    let last = look(root)
    const timer = setInterval(() => {
      const now = look(root)
      for (const file of new Set([...last.keys(), ...now.keys()]))
        if (last.get(file) !== now.get(file)) heard('rename', file)
      last = now
    }, 30)
    return Object.assign(new EventEmitter(), { close: () => clearInterval(timer) })
  }) as unknown as typeof fsSync.watch,
}))
const picture = {
  getSize: () => ({ width: 400, height: 300 }),
  toJPEG: () => Buffer.from('jpeg'),
  resize: () => picture,
}
mock.module('../src/main/board-capture-renderer', () => ({
  OffscreenBoardRenderer: class {
    render = async () => picture
    dispose() {}
  },
}))
const { BoardSession } = await import('../src/main/board-session')
export type Board = InstanceType<typeof BoardSession>

export const frameName = (i: number, prefix = 'frame') => `${prefix}-${String(i).padStart(3, '0')}`

/** Phone pages in rows of 20, none where or as large as Gui puts a page without a place. */
export const layout = (count: number, prefix?: string): BoardFrameLayout[] =>
  Array.from({ length: count }, (_, i) => ({
    id: frameName(i, prefix),
    name: `Page ${i}`,
    x: (i % 20) * 480,
    y: Math.floor(i / 20) * 940,
    width: 390,
    height: 844,
  }))

export const section = (id: string, frames: readonly BoardFrameLayout[]): BoardSection => ({
  id,
  name: id,
  frames: frames.map((frame) => frame.id),
})

/**
 * The canvas `id` in a folder of its own, and what others do to it there: one in Gui's data, or in
 * a folder of the user's at `root`.
 */
export function canvasAt(id: string, folder: string | null = null) {
  const root = folder ?? join(base, id)
  const file = join(root, 'canvas.json')
  const page = (id: string) => join(root, 'frames', `${id}.html`)
  return {
    root,
    file,
    page,
    /** `canvas.json` as someone else writes it */
    save: (frames: BoardFrameLayout[], sections: BoardSection[] = [], more: object = {}) =>
      fs.writeFile(
        file,
        JSON.stringify({ version: 1, name: 'Canvas', createdAt: 1, frames, sections, ...more }),
      ),
    async pages(frames: readonly BoardFrameLayout[]) {
      await fs.mkdir(join(root, 'frames'), { recursive: true })
      await Promise.all(frames.map((frame) => fs.writeFile(page(frame.id), frame.name)))
    },
    /** `canvas.json` as it is */
    saved: async () => JSON.parse(await fs.readFile(file, 'utf8')) as BoardManifest,
    /** Open in Gui, for `run` */
    async open<T>(run: (board: Board) => T | Promise<T>) {
      const board = new BoardSession(root, id, {
        layouts: join(base, 'layouts', `${id}.json`),
        ...(folder ? { view: join(base, 'views', `${id}.json`) } : {}),
      })
      await board.open()
      try {
        return await run(board)
      } finally {
        await board.dispose()
      }
    },
  }
}

export const wait = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))

export async function until(condition: () => boolean | Promise<boolean>, within = 10_000) {
  const caller = new Error().stack
  const end = Date.now() + within
  while (!(await condition())) {
    assert.ok(Date.now() < end, `The canvas did not settle:\n${caller}`)
    await wait(5)
  }
}
