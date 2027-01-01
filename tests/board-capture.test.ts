import { afterEach, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { NativeImage } from 'electron'
import { boardAssetSignature } from '../src/main/board-assets'
import {
  type BoardCaptureRenderer,
  BoardCaptures,
  MissedPictureError,
  UnresponsiveFrameError,
} from '../src/main/board-capture'
import { BoardCaptureQueue, CAPTURE_PRIORITY } from '../src/main/board-capture-queue'
import { type BoardFrameLayout, FRAME_MAX } from '../src/shared/board'
import { MAX_GONE_PICTURE_BYTES } from '../src/shared/bounded'
import { type BoardRect, boardRect } from '../src/shared/coords'
import { CAN_SYMLINK_FILES, linkDir } from './symlinks'

const roots: string[] = []
const owners: BoardCaptures[] = []
afterEach(async () => {
  await Promise.all(owners.splice(0).map((owner) => owner.dispose()))
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

async function until(condition: () => boolean) {
  const end = Date.now() + 10_000
  while (!condition()) {
    if (Date.now() > end) throw new Error('Capture did not settle')
    await new Promise((done) => setTimeout(done, 1))
  }
}

const image = (text: string, width = 400): NativeImage =>
  ({
    getSize: () => ({ width, height: 300 }),
    toJPEG: () => Buffer.from(`${text}@${width}`.replace(/@400$/, '')),
    resize: (to: { width: number }) => image(text, to.width),
  }) as unknown as NativeImage

/** A renderer for thumbnails; its sharp regions are null unless a test gives them. */
type TestRenderer = Omit<BoardCaptureRenderer, 'region' | 'pdf'> & Partial<BoardCaptureRenderer>

async function fixture(ids = ['a', 'b']) {
  const base = await mkdtemp(join(tmpdir(), 'gui-capture-test-'))
  roots.push(base)
  const root = join(base, 'board')
  const thumbs = join(base, 'thumbs')
  await mkdir(join(root, 'frames'), { recursive: true })
  await mkdir(join(root, 'assets'))
  const frames = new Map<string, BoardFrameLayout>(
    ids.map((id) => [id, { id, name: id, x: 0, y: 0, width: 400, height: 300 }]),
  )
  for (const id of ids) await writeFile(join(root, 'frames', `${id}.html`), `<h1>${id}</h1>`)
  const changed: string[] = []
  /** The part of the board in the window; null when it isn't known */
  const seen: { view: BoardRect | null } = { view: null }
  const create = (renderer: TestRenderer, queue = new BoardCaptureQueue()) => {
    const owner = new BoardCaptures(
      {
        root,
        thumbs,
        frames: () => [...frames.values()],
        frame: (id) => frames.get(id) ?? null,
        url: (id) => `http://board/frames/${id}.html`,
        view: () => seen.view,
        changed: (id) => changed.push(id),
      },
      { region: async () => null, pdf: async () => null, ...renderer },
      queue,
    )
    owners.push(owner)
    return owner
  }
  return { root, thumbs, frames, changed, seen, create }
}

test('interactive screenshots overtake queued thumbnails and active stale results are discarded', async () => {
  const f = await fixture(['a', 'b', 'c'])
  const gate = deferred()
  const rendered: string[] = []
  const owner = f.create({
    render: async (frame, _url, scale) => {
      rendered.push(`${frame.id}:${scale}`)
      if (rendered.length === 1) await gate.promise
      return image(frame.id)
    },
    dispose: gate.resolve,
  })
  await owner.open()
  await until(() => rendered.length === 1)
  // Opening queues the thumbnails in whatever order their files are read, so hold whichever
  // went first and screenshot another.
  const first = rendered[0].split(':')[0]
  const other = ['a', 'b', 'c'].find((id) => id !== first) ?? ''
  const replacement = owner.thumbnail(first)
  const coalesced = owner.thumbnail(first)
  const shot = owner.screenshot(other, 1)
  gate.resolve()
  expect((await shot).toJPEG(82).toString()).toBe(other)
  // A frame narrower than THUMB_WIDTH is captured at 2×, for a Retina screen at 100%.
  expect(rendered.slice(0, 2)).toEqual([`${first}:2`, `${other}:1`])
  await Promise.all([replacement, coalesced])
  await until(() => f.changed.length === 3)
  expect(rendered.filter((value) => value === `${first}:2`)).toHaveLength(2)
  expect(f.changed.filter((id) => id === first)).toHaveLength(1)
})

test('thumbnails made at 1× before are made again at 2×, and frames wider than a desktop’s stay at 1×', async () => {
  const f = await fixture(['a', 'b'])
  const wide = f.frames.get('b')
  if (wide) wide.width = 2000
  const scales: string[] = []
  const renderer = (): TestRenderer => ({
    render: async (frame, _url, scale) => {
      scales.push(`${frame.id}:${scale}`)
      return image(frame.id)
    },
    dispose: () => undefined,
  })
  const first = f.create(renderer())
  await first.open()
  await until(() => f.changed.length === 2)
  expect(scales.sort()).toEqual(['a:2', 'b:1'])
  await first.dispose()
  // A cache from before thumbnails had a density: every frame is captured again.
  const cachePath = join(f.thumbs, 'cache.json')
  const cache = JSON.parse(await readFile(cachePath, 'utf8'))
  for (const entry of Object.values(cache)) delete (entry as { density?: number }).density
  await writeFile(cachePath, JSON.stringify(cache))
  scales.length = 0
  const second = f.create(renderer())
  await second.open()
  await until(() => scales.length === 2)
})

test('a frame rewritten by someone else says it is rendering until its new thumbnail is in', async () => {
  const f = await fixture(['a'])
  let gate = deferred()
  gate.resolve()
  const owner = f.create({
    render: async (frame) => {
      await gate.promise
      return image(frame.id)
    },
    dispose: () => undefined,
  })
  await owner.open()
  await until(() => owner.status('a').captured)
  // A first thumbnail isn't a re-render: the board already says "Rendering…" without one.
  expect(owner.status('a').rendering).toBe(false)
  gate = deferred()
  const refreshed = owner.refresh('a')
  expect(owner.status('a').rendering).toBe(true)
  gate.resolve()
  await refreshed
  expect(owner.status('a').rendering).toBe(false)
  // Nor does it stay when the capture fails.
  const failing = f.create({
    render: async () => null,
    dispose: () => undefined,
  })
  await failing.open()
  await failing.refresh('a')
  expect(failing.status('a').rendering).toBe(false)
})

test('the shared capture budget is bounded and waiting visible work can be promoted', async () => {
  const queue = new BoardCaptureQueue(1)
  const gate = deferred()
  const events: string[] = []
  let active = 0
  let peak = 0
  const run =
    (name: string, wait = false) =>
    async () => {
      active++
      peak = Math.max(peak, active)
      events.push(name)
      if (wait) await gate.promise
      active--
    }
  const first = queue.schedule(CAPTURE_PRIORITY.background, run('board one', true))
  await until(() => events.length === 1)
  const background = queue.schedule(CAPTURE_PRIORITY.background, run('board two'))
  const visible = queue.schedule(CAPTURE_PRIORITY.background, run('visible'))
  visible.promote(CAPTURE_PRIORITY.visible)
  const cancelled = queue.schedule(CAPTURE_PRIORITY.interactive, run('cancelled'))
  cancelled.cancel()
  const interactive = queue.schedule(CAPTURE_PRIORITY.interactive, run('screenshot'))
  gate.resolve()
  await Promise.all([first.done, background.done, visible.done, cancelled.done, interactive.done])
  expect(peak).toBe(1)
  expect(events).toEqual(['board one', 'screenshot', 'visible', 'board two'])
  expect(await cancelled.done).toBeNull()
})

test('thumbnails in view come first, then a page just rewritten, then the rest by how near', async () => {
  const ids = Array.from({ length: 12 }, (_, i) => `f${i}`)
  const f = await fixture(ids)
  for (const [i, id] of ids.entries()) {
    const frame = f.frames.get(id)
    if (frame) frame.x = i * 500
  }
  const rendered: string[] = []
  let gate = deferred()
  gate.resolve()
  const owner = f.create({
    render: async (frame) => {
      rendered.push(frame.id)
      await gate.promise
      return image(frame.id)
    },
    dispose: () => gate.resolve(),
  })
  // Looking at f6 and f7; the first is picked before anything moves.
  f.seen.view = boardRect(2950, 0, 1000, 600)
  await owner.open()
  await until(() => f.changed.length === 12)
  expect(rendered).toEqual([
    'f6',
    'f7',
    'f5',
    'f8',
    'f4',
    'f9',
    'f3',
    'f10',
    'f2',
    'f11',
    'f1',
    'f0',
  ])

  // Where the user looks as each is picked counts, not where they looked as it was asked for.
  rendered.length = 0
  gate = deferred()
  for (const id of ids) void owner.thumbnail(id)
  await until(() => rendered.length === 1)
  void owner.refresh('f11')
  f.seen.view = boardRect(0, 0, 450, 600)
  gate.resolve()
  await until(() => rendered.length === 12)
  expect(rendered.slice(1, 5)).toEqual(['f0', 'f11', 'f1', 'f2'])
})

test('a thumbnail nobody is looking at waits while the user is doing something', async () => {
  const f = await fixture(['near', 'far'])
  const far = f.frames.get('far')
  if (far) far.x = 9000
  f.seen.view = boardRect(0, 0, 800, 600)
  let quietIn = 20
  const rendered: string[] = []
  const owner = f.create(
    {
      render: async (frame) => {
        rendered.push(frame.id)
        return image(frame.id)
      },
      dispose: () => undefined,
    },
    new BoardCaptureQueue(1, () => quietIn),
  )
  await owner.open()
  await until(() => f.changed.length === 1)
  await new Promise((done) => setTimeout(done, 50))
  expect(rendered).toEqual(['near'])
  // What they ask for doesn't wait.
  await owner.screenshot('near')
  expect(rendered).toEqual(['near', 'near'])
  quietIn = 0
  await until(() => rendered.includes('far'))
})

/** A renderer whose pages in `waiting` lack a photo; what's asked of it is kept, `+` when patient. */
function photos(waiting: Set<string>) {
  const asked: string[] = []
  /** Patient renders wait here, as on a line that never answers */
  const slow = { held: null as Promise<void> | null, aborted: 0 }
  const renderer: TestRenderer = {
    render: async (...[frame, , , signal, , late]) => {
      asked.push(late?.patient ? `${frame.id}+` : frame.id)
      if (late?.patient && slow.held) {
        const abort = new Promise<void>((done) => signal.addEventListener('abort', () => done()))
        await Promise.race([slow.held, abort])
        if (signal.aborted) {
          slow.aborted++
          return null
        }
      }
      if (!waiting.has(frame.id)) return image('whole')
      if (!late) return null
      late.unfinished()
      return image('lacking')
    },
    dispose: () => undefined,
  }
  return { asked, slow, renderer }
}

test('a page still waiting for a file has its picture without it, and one more try after the others', async () => {
  const f = await fixture(['a', 'b'])
  const waiting = new Set(['a'])
  const { asked, slow, renderer } = photos(waiting)
  const line = deferred()
  slow.held = line.promise
  const shown = () => readFile(join(f.thumbs, 'a.jpg'), 'utf8').catch(() => null)
  const first = f.create(renderer)
  await first.open()
  await until(() => asked.length === 3)
  expect(await shown()).toBe('lacking')
  expect(await first.shows('a')).toBe(false)
  // The photo was only slow.
  waiting.clear()
  line.resolve()
  await until(() => f.changed.length === 3)
  expect(asked).toEqual(['a', 'b', 'a+'])
  expect(await shown()).toBe('whole')
  expect(await first.shows('a')).toBe(true)
  // An export asks for the whole page; the agent says it can do without.
  waiting.add('a')
  await expect(first.screenshot('a')).rejects.toThrow('Couldn’t render frame a.')
  let told = 0
  await first.screenshot('a', 1, () => told++)
  expect(told).toBe(1)
}, 30_000)

test('a photo that never arrives costs one more try for each version of its page, also once Gui opens again', async () => {
  const f = await fixture(['a'])
  const { asked, renderer } = photos(new Set(['a']))
  const settled = async (count: number) => {
    await until(() => asked.length === count)
    await new Promise((done) => setTimeout(done, 20))
    expect(asked).toHaveLength(count)
  }
  const first = f.create(renderer)
  await first.open()
  await settled(2)
  await writeFile(join(f.root, 'frames', 'a.html'), '<h1>Another</h1>')
  await first.thumbnail('a')
  await settled(4)
  await first.dispose()
  const second = f.create(renderer)
  await second.open()
  await settled(5)
  expect(asked).toEqual(['a', 'a+', 'a', 'a+', 'a'])
}, 30_000)

test('the other try of a page that lacks a file gives way to the agent, a new page and an edit of it', async () => {
  const f = await fixture(['a', 'b'])
  const { asked, slow, renderer } = photos(new Set(['a']))
  const line = deferred()
  slow.held = line.promise
  const owner = f.create(renderer)
  await owner.open()
  await until(() => asked.length === 3)
  expect(asked).toEqual(['a', 'b', 'a+'])
  await owner.screenshot('b')
  await until(() => asked.length === 5)
  expect(asked.slice(3)).toEqual(['b', 'a+'])
  await owner.thumbnail('b')
  await until(() => asked.length === 7)
  expect(asked.slice(5)).toEqual(['b', 'a+'])
  expect(slow.aborted).toBe(2)
  // Edited: that page has its own two.
  await writeFile(join(f.root, 'frames', 'a.html'), '<h1>Another</h1>')
  await owner.thumbnail('a')
  await until(() => asked.length === 9)
  expect(asked.slice(7)).toEqual(['a', 'a+'])
  expect(slow.aborted).toBe(3)
  line.resolve()
  await until(() => f.changed.length === 5)
  await new Promise((done) => setTimeout(done, 20))
  expect(asked).toHaveLength(9)
}, 30_000)

test('pages in view that lack a photo are tried twice each, the second time after those out of view', async () => {
  const ids = ['a', 'b', 'c', 'far', 'farther']
  const f = await fixture(ids)
  for (const [i, id] of ['far', 'farther'].entries())
    f.frames.set(id, { id, name: id, x: 50_000 * (i + 1), y: 0, width: 400, height: 300 })
  f.seen.view = boardRect(0, 0, 500, 400)
  const { asked, slow, renderer } = photos(new Set(['a', 'b', 'c']))
  const line = deferred()
  slow.held = line.promise
  const owner = f.create(renderer)
  await owner.open()
  await until(() => asked.length === 6)
  expect(asked).toEqual([...ids, 'a+'])
  // One edited as its other try waits is made at once, ahead of theirs.
  await writeFile(join(f.root, 'frames', 'c.html'), '<h1>Another</h1>')
  void owner.thumbnail('c')
  await until(() => asked.length === 8)
  expect(asked[6]).toBe('c')
  slow.held = null
  line.resolve()
  await until(() => f.changed.length === 9)
  await new Promise((done) => setTimeout(done, 20))
  expect(slow.aborted).toBe(1)
  expect(asked.filter((id) => id.endsWith('+'))).toHaveLength(3 + slow.aborted)
}, 30_000)

test('a page written again just as it was keeps its thumbnail, also once Gui opens again', async () => {
  const b = await using({ a: [], b: [] })
  await b.open()
  await b.captured()
  const again = async (id: string, text: string) => {
    await new Promise((done) => setTimeout(done, 5))
    await b.put(`frames/${id}.html`, text)
  }
  await again('a', '<h1>a</h1>')
  expect(await b.owner().shows('a')).toBe(true)
  await again('b', '<h1>Another</h1>')
  expect(await b.owner().shows('b')).toBe(false)
  await b.owner().dispose()
  await again('a', '<h1>a</h1>')
  await b.open()
  expect(await b.captured()).toEqual(['b'])
})

test('the list of thumbnails is written a few times, not once for each of them', async () => {
  const ids = Array.from({ length: 40 }, (_, i) => `f${i}`)
  const f = await fixture(ids)
  const cachePath = join(f.thumbs, 'cache.json')
  const written = new Set<string>()
  const owner = f.create({
    render: async (frame) => {
      // Slower than the list's own debounce would let 40 writes merge into one.
      await new Promise((done) => setTimeout(done, 15))
      const text = await readFile(cachePath, 'utf8').catch(() => null)
      if (text) written.add(text)
      return image(frame.id)
    },
    dispose: () => undefined,
  })
  await owner.open()
  await until(() => f.changed.length === 40)
  expect(written.size).toBe(0)
  await owner.dispose()
  expect(Object.keys(JSON.parse(await readFile(cachePath, 'utf8')))).toHaveLength(40)
})

test('shared CSS edits invalidate the thumbnails of all pages that use it and cache metadata remains fresh across reopen', async () => {
  const f = await fixture()
  const css = join(f.root, 'assets', 'style.css')
  await writeFile(css, 'body { color: red }')
  const rendered: string[] = []
  const renderer = () => ({
    render: async (frame: BoardFrameLayout) => {
      rendered.push(frame.id)
      owner.served('assets/style.css', 'style')
      return image(await readFile(css, 'utf8').catch(() => 'removed'))
    },
    dispose: () => undefined,
  })
  let owner: BoardCaptures
  const first = f.create(renderer())
  owner = first
  await first.open()
  await until(() => f.changed.length === 2)
  await writeFile(css, 'body { color: blue }')
  expect(await first.invalidateAssets()).toBe(true)
  expect(await first.invalidateAssets()).toBe(false)
  await until(() => f.changed.length === 4)
  expect((await readFile(first.path('a'), 'utf8')).includes('blue')).toBe(true)
  await first.dispose()
  rendered.length = 0
  const reused = f.create(renderer())
  owner = reused
  await reused.open()
  expect(reused.status('a').captured).toBe(true)
  await new Promise((done) => setTimeout(done, 10))
  expect(rendered).toEqual([])
  await reused.dispose()
  await rm(css)
  const reopened = f.create(renderer())
  owner = reopened
  await reopened.open()
  await until(() => rendered.length === 2 && f.changed.length === 6)
  expect(await readFile(reopened.path('a'), 'utf8')).toBe('removed')
})

/** A board whose pages ask for the files `asks` lists by frame; `idle` waits out its captures. */
async function using(asks: Record<string, [path: string, dest?: string][]>) {
  const f = await fixture(Object.keys(asks))
  const rendered: string[] = []
  const hooks: {
    during?: (id: string) => Promise<unknown>
    fail?: string
    image?: () => NativeImage
  } = {}
  let owner!: BoardCaptures
  let running = 0
  const open = async () => {
    await owner?.dispose()
    owner = f.create({
      render: async (frame) => {
        running++
        rendered.push(frame.id)
        await hooks.during?.(frame.id)
        for (const [path, dest = 'image'] of asks[frame.id]) owner.served(path, dest)
        running--
        return hooks.fail === frame.id ? null : (hooks.image?.() ?? image(frame.id))
      },
      dispose: () => undefined,
    })
    await owner.open()
  }
  /** What was captured again since last asked, once nothing more is. */
  const captured = async () => {
    for (let still = 0; still < 10; still++) {
      await new Promise((done) => setTimeout(done, 2))
      const { jobs } = owner as unknown as { jobs: Set<unknown> }
      if (running || jobs.size) still = 0
    }
    return rendered.splice(0).sort()
  }
  const change = async () => {
    const changed = await owner.invalidateAssets()
    return changed ? captured() : null
  }
  const put = (path: string, text = path) => writeFile(join(f.root, path), text)
  return { ...f, hooks, open, captured, change, put, owner: () => owner }
}

test('a changed file has only the pages that asked for it captured again, there or not', async () => {
  const b = await using({
    hero: [['assets/hero.svg']],
    later: [['assets/Later%.PNG']],
    windows: [['assets\\icons\\a.svg']],
    none: [],
  })
  await b.put('assets/hero.svg')
  await b.open()
  expect(await b.captured()).toEqual(['hero', 'later', 'none', 'windows'])

  await b.put('assets/attached.jpg')
  expect(await b.change()).toEqual([])
  await b.put('assets/hero.svg', 'changed')
  expect(await b.change()).toEqual(['hero'])
  // Missing when it was asked for, and named in another case than the page has it.
  await b.put('assets/later%.png')
  expect(await b.change()).toEqual(['later'])
  await mkdir(join(b.root, 'assets/icons'))
  await b.put('assets/icons/a.svg')
  expect(await b.change()).toEqual(['windows'])
  await rename(join(b.root, 'assets/icons'), join(b.root, 'assets/old'))
  expect(await b.change()).toEqual(['windows'])
  await rm(join(b.root, 'assets/hero.svg'))
  expect(await b.change()).toEqual(['hero'])

  // Hidden files are never served, so they change nothing.
  await b.put('.DS_Store')
  await mkdir(join(b.root, '.cache'))
  await b.put('.cache/hero.svg')
  expect(await b.change()).toBeNull()

  // The same once the canvas is opened again.
  await b.owner().dispose()
  await b.put('assets/late.jpg')
  await b.put('assets/hero.svg', 'back')
  await b.open()
  expect(await b.captured()).toEqual(['hero'])
  await b.open()
  expect(await b.captured()).toEqual([])
})

type Using = Awaited<ReturnType<typeof using>>

/** Frames off the board and their pages deleted, as Gui does; gives what undoes it. */
async function away(b: Using, ...ids: string[]) {
  const pages = new Map<string, { frame: BoardFrameLayout; text: string }>()
  for (const id of ids) {
    const frame = b.frames.get(id)
    if (!frame) throw new Error(`No frame ${id}`)
    const path = join(b.root, 'frames', `${id}.html`)
    pages.set(id, { frame, text: await readFile(path, 'utf8') })
    b.frames.delete(id)
    await rm(path)
    await b.owner().forget(id)
  }
  return async (other: Record<string, { text?: string; width?: number }> = {}) => {
    for (const [id, { frame, text }] of pages) {
      await b.put(`frames/${id}.html`, other[id]?.text ?? text)
      b.frames.set(id, { ...frame, width: other[id]?.width ?? frame.width })
    }
    for (const id of ids) void b.owner().thumbnail(id)
  }
}

/** Looks at the pictures of frames that came back wait at the shared files, until the gate opens. */
function holdLooks(b: Using) {
  const gate = deferred()
  const looks = b.owner() as unknown as { assetsNow(): Promise<unknown> }
  const { assetsNow } = looks
  const made = new Set<Promise<unknown>>()
  looks.assetsNow = async () => {
    const names = assetsNow.call(looks)
    made.add(names)
    await gate.promise
    return names
  }
  return { made, open: gate.resolve }
}

test('frames that come back as they were have their pictures at once, and none is made again', async () => {
  const ids = Array.from({ length: 30 }, (_, i) => `f${i}`)
  const b = await using(Object.fromEntries(ids.map((id) => [id, [['assets/shared.css']]])))
  await b.put('assets/shared.css')
  await b.open()
  await b.captured()
  const gone = ids.slice(5)
  const versions = gone.map((id) => b.owner().status(id).version)
  for (let round = 0; round < 2; round++) {
    const back = await away(b, ...gone)
    b.changed.length = 0
    expect(gone.some((id) => b.owner().status(id).captured)).toBe(false)
    await back()
    // The watcher tells of the pages Gui wrote, looked at by then or not.
    for (const id of gone) await b.owner().written(id)
    expect(await b.captured()).toEqual([])
    expect(gone.every((id) => b.owner().status(id).captured)).toBe(true)
    // The board is told of them together.
    await until(() => b.changed.length > 0)
    expect(b.changed.length).toBeLessThan(gone.length / 2)
    expect(gone.map((id) => b.owner().status(id).version)).toEqual(versions)
    expect(await readFile(b.owner().path('f9'), 'utf8')).toBe('f9')
  }
  // Seen as they were next time too, whatever was saved while they were gone.
  const back = await away(b, ...gone)
  void b.owner().thumbnail('f0')
  expect(await b.captured()).toEqual(['f0'])
  const saved = () => readFile(join(b.thumbs, 'cache.json'), 'utf8').catch(() => '"f9"')
  while ((await saved()).includes('"f9"')) await new Promise((done) => setTimeout(done, 5))
  // The shared files are looked at once for all of them.
  const looks = holdLooks(b)
  await back()
  looks.open()
  expect(await b.captured()).toEqual([])
  expect(looks.made.size).toBe(1)
  await b.open()
  expect(await b.captured()).toEqual([])
  // From here on they're as the others.
  await b.put('assets/shared.css', 'changed')
  expect(await b.change()).toEqual([...ids].sort())
  await b.open()
  expect(await b.captured()).toEqual([])
})

test('a frame that comes back as anything but what it was has a new picture', async () => {
  const b = await using({
    same: [['assets/a.css']],
    page: [['assets/a.css']],
    size: [['assets/a.css']],
    file: [['assets/b.svg']],
    missing: [['assets/not-yet.png']],
    lost: [],
    // May have used any file, another frame's page too, which nothing looks at.
    any: [['frames/same.html']],
  })
  await b.put('assets/a.css')
  await b.put('assets/b.svg')
  await b.open()
  await b.captured()
  const all = [...b.frames.keys()]
  const back = await away(b, ...all)
  await rm(join(b.thumbs, 'lost.small.jpg'))
  await back({ page: { text: '<h1>Rewritten</h1>' }, size: { width: 390 } })
  expect(await b.captured()).toEqual(['any', 'lost', 'page', 'size'])

  // Shared files changed while they were gone: the watcher told of it, or hasn't yet.
  for (const told of [true, false]) {
    const again = await away(b, ...all)
    await b.put('assets/b.svg', `changed ${told}`)
    if (told) await b.owner().invalidateAssets()
    await again()
    const made = await b.captured()
    expect(made).toContain('file')
    expect(made).toContain('any')
    expect(made).not.toContain('same')
    await b.change()
    await b.captured()
  }
  const last = await away(b, 'missing', 'same')
  await b.put('assets/not-yet.png')
  await b.owner().invalidateAssets()
  await last()
  const made = await b.captured()
  expect(made).toContain('missing')
  expect(made).not.toContain('same')
})

test('the watcher telling of a frame that came back waits for the look at its picture', async () => {
  const b = await using({ a: [], b: [] })
  await b.open()
  await b.captured()
  const back = await away(b, 'a', 'b')
  const looks = holdLooks(b)
  await back()
  const told = [b.owner().written('a'), b.owner().shows('b')]
  await new Promise((done) => setTimeout(done, 20))
  looks.open()
  expect(await Promise.all(told)).toEqual([undefined, true])
  expect(await b.captured()).toEqual([])
})

test('a picture that is no longer right is deleted before a new one is made', async () => {
  const b = await using({ a: [] })
  await b.open()
  await b.captured()
  const gate = deferred()
  b.hooks.during = () => gate.promise
  await (await away(b, 'a'))({ a: { text: '<h1>Other</h1>' } })
  await until(() => !existsSync(b.owner().path('a')))
  expect(b.owner().status('a').captured).toBe(false)
  gate.resolve()
  expect(await b.captured()).toEqual(['a'])
})

test('a file a page stored before it was gone still counts', async () => {
  const asks: Parameters<typeof using>[0] = { a: [['assets/a.css']] }
  const b = await using(asks)
  await b.put('assets/a.css')
  await b.open()
  await b.captured()
  await (await away(b, 'a'))()
  await b.captured()
  asks.a = []
  void b.owner().thumbnail('a')
  await b.captured()
  await b.put('assets/a.css', 'changed')
  expect(await b.change()).toEqual(['a'])
})

test('what happens to a frame while its picture is looked at counts', async () => {
  const b = await using({ a: [['assets/a.css']], b: [] })
  await b.put('assets/a.css')
  await b.open()
  await b.captured()
  // Rewritten, as the watcher tells, with its old page read already.
  const before = await away(b, 'a')
  const looks = holdLooks(b)
  await before()
  await new Promise((done) => setTimeout(done, 20))
  await b.put('frames/a.html', '<h1>Someone else</h1>')
  void b.owner().refresh('a')
  looks.open()
  expect(await b.captured()).toEqual(['a'])
  // A shared file changed.
  await (await away(b, 'a'))()
  await b.put('assets/a.css', 'changed')
  await b.owner().invalidateAssets()
  // Twice when the first had begun by the time the watcher told.
  expect(new Set(await b.captured())).toEqual(new Set(['a']))
  // Deleted again: it's still there for the next time.
  await (await away(b, 'a'))()
  const back = await away(b, 'a')
  await b.captured()
  await back()
  expect(await b.captured()).toEqual([])
  expect(b.owner().status('a').captured).toBe(true)
  // One being made again isn't kept.
  const gate = deferred()
  b.hooks.during = () => gate.promise
  void b.owner().thumbnail('a')
  const other = await away(b, 'a')
  gate.resolve()
  await b.captured()
  await other()
  expect(await b.captured()).toEqual(['a'])
})

test('pictures of frames that are gone are bounded, and deleted as the canvas closes or opens', async () => {
  const b = await using({ a: [], b: [], c: [] })
  await b.open()
  await b.captured()
  const { cache } = b.owner() as unknown as { cache: Record<string, { bytes?: number }> }
  expect(cache.a.bytes).toBe('a'.length + 'a@360'.length)
  cache.a.bytes = MAX_GONE_PICTURE_BYTES / 2
  cache.b.bytes = MAX_GONE_PICTURE_BYTES / 2
  // An older Gui didn't say.
  delete cache.c.bytes
  const back = await away(b, 'a', 'b', 'c')
  await until(() => !existsSync(b.owner().path('a')))
  expect((await readdir(b.thumbs)).filter((name) => name.endsWith('.jpg')).sort()).toEqual([
    'b.jpg',
    'b.small.jpg',
    'c.jpg',
    'c.small.jpg',
  ])
  await back()
  expect(await b.captured()).toEqual(['a'])

  await away(b, 'b')
  await b.owner().dispose()
  expect(await readdir(b.thumbs)).not.toContain('b.jpg')
  // Gui ended without closing it.
  await writeFile(join(b.thumbs, 'b.jpg'), 'left behind')
  await b.open()
  expect(await readdir(b.thumbs)).not.toContain('b.jpg')
})

test('on a full disk, pictures of frames that are gone make room for one that is made', async () => {
  const b = await using({ a: [], b: [] })
  await b.open()
  await b.captured()
  await away(b, 'a')
  const kept = b.owner().path('a')
  const toJPEG = () => {
    // Stands in for a write: it fails for as long as the other picture is there.
    if (existsSync(kept)) throw Object.assign(new Error('ENOSPC: no space'), { code: 'ENOSPC' })
    return Buffer.from('made')
  }
  b.hooks.image = () => ({ ...image('b'), toJPEG }) as unknown as NativeImage
  await b.put('frames/b.html', '<h1>Changed</h1>')
  await b.owner().refresh('b')
  await b.captured()
  expect(existsSync(kept)).toBe(false)
  expect(await readFile(b.owner().path('b'), 'utf8')).toBe('made')
})

test.skipIf(!CAN_SYMLINK_FILES)('files reached through links count as used', async () => {
  const b = await using({
    // As the server tells of them: the path asked for, then the file it came from.
    file: [['assets/link.svg'], ['shared/v1/real.svg']],
    folder: [['assets/current/hero.svg'], ['shared/v1/hero.svg']],
    broken: [['assets/current/deep/missing.svg']],
    none: [],
  })
  await mkdir(join(b.root, 'shared/v1/deep'), { recursive: true })
  await mkdir(join(b.root, 'shared/v2'))
  await b.put('shared/v1/real.svg')
  await b.put('shared/v1/hero.svg')
  await symlink(join(b.root, 'shared/v1/real.svg'), join(b.root, 'assets/link.svg'))
  await linkDir(join(b.root, 'shared/v1'), join(b.root, 'assets/current'))
  await b.open()
  await b.captured()
  await b.put('shared/v1/real.svg', 'changed')
  expect(await b.change()).toEqual(['file'])
  await b.put('shared/v1/hero.svg', 'changed')
  expect(await b.change()).toEqual(['folder'])
  await b.put('shared/v1/deep/missing.svg')
  expect(await b.change()).toEqual(['broken'])
  await rm(join(b.root, 'assets/current'), { recursive: true })
  await linkDir(join(b.root, 'shared/v2'), join(b.root, 'assets/current'))
  expect(await b.change()).toEqual(['broken', 'folder'])
})

test('a page that may have used anything is captured again whatever changed', async () => {
  const many = Array.from({ length: 600 }, (_, i): [string] => [`assets/${i}.png`])
  const b = await using({
    many,
    none: [['frames/none.html', 'document']],
    embeds: [['frames/none.html', 'iframe']],
  })
  await b.open()
  await b.captured()
  await b.put('assets/attached.jpg')
  expect(await b.change()).toEqual(['embeds', 'many'])
  await b.owner().dispose()
  // An entry from before the lists: once more, and then it has one.
  const cachePath = join(b.thumbs, 'cache.json')
  const cache = JSON.parse(await readFile(cachePath, 'utf8'))
  expect(cache.many.uses).toBeUndefined()
  delete cache.none.uses
  cache.none.assets = 'the whole folder as it was'
  await writeFile(cachePath, JSON.stringify(cache))
  await b.open()
  expect(await b.captured()).toEqual(['none'])
  await b.put('assets/another.jpg')
  expect(await b.change()).toEqual(['embeds', 'many'])
})

test('what a page may have stored for later still counts when it is not asked for again', async () => {
  const asks: Record<string, [string, string?][]> = {
    a: [['assets/once.svg'], ['assets/data.json', 'empty']],
    b: [],
  }
  const b = await using(asks)
  await b.open()
  await b.captured()
  // Captured again, neither page asks: `a` had the image, a script had the data.
  asks.a = []
  await Promise.all([b.owner().thumbnail('a'), b.owner().thumbnail('b')])
  await b.captured()
  await b.put('assets/once.svg')
  expect(await b.change()).toEqual(['a'])
  await b.put('assets/data.json')
  expect(await b.change()).toEqual(['a', 'b'])
  // A service worker can answer every later page itself.
  b.owner().served('frames/worker.js', 'serviceworker')
  await Promise.all([b.owner().thumbnail('a'), b.owner().thumbnail('b')])
  await b.captured()
  await b.put('assets/attached.jpg')
  expect(await b.change()).toEqual(['a', 'b'])
})

test('a file that changes during a capture starts it again, asked for yet or not', async () => {
  const b = await using({ a: [['assets/hero.svg']], b: [] })
  await b.open()
  await b.captured()
  b.hooks.during = async (id) => {
    if (id !== 'a') return
    b.hooks.during = undefined
    await b.put('assets/hero.svg', 'changed')
    await b.owner().invalidateAssets()
  }
  void b.owner().thumbnail('a')
  expect(await b.captured()).toEqual(['a', 'a'])
  await b.open()
  expect(await b.captured()).toEqual([])
})

test('a frame whose capture failed is tried again when any file changes', async () => {
  const b = await using({ a: [], b: [] })
  await b.open()
  await b.captured()
  b.hooks.fail = 'a'
  await b.owner().thumbnail('a')
  await b.captured()
  await b.put('assets/one.jpg')
  expect(await b.change()).toEqual(['a'])
  b.hooks.fail = undefined
  await b.put('assets/two.jpg')
  expect(await b.change()).toEqual(['a'])
  await b.put('assets/three.jpg')
  expect(await b.change()).toEqual([])
})

test('a page Gui wrote is captured once, and again only if that failed or was of another', async () => {
  const b = await using({ a: [] })
  await b.open()
  await b.captured()
  // The watcher tells of it while it waits, while it's captured, and after.
  let told = b.owner().thumbnail('a')
  await b.owner().written('a')
  await told
  await b.owner().written('a')
  expect(await b.captured()).toEqual(['a'])
  b.hooks.during = () => b.owner().written('a')
  await b.owner().thumbnail('a')
  expect(await b.captured()).toEqual(['a'])
  // The one it was told of failed: once more, not for ever.
  b.hooks.fail = 'a'
  told = b.owner().thumbnail('a')
  await told
  b.hooks.during = undefined
  expect(await b.captured()).toEqual(['a', 'a'])
  b.hooks.fail = undefined
  await b.owner().written('a')
  expect(await b.captured()).toEqual(['a'])
  await b.put('frames/a.html', '<h1>Another page</h1>')
  await b.owner().written('a')
  expect(await b.captured()).toEqual(['a'])
})

test('removing a frame during capture cannot publish or persist its obsolete thumbnail', async () => {
  const f = await fixture(['a'])
  const gate = deferred()
  let started = false
  const owner = f.create({
    render: async () => {
      started = true
      await gate.promise
      return image('obsolete')
    },
    dispose: gate.resolve,
  })
  await owner.open()
  await until(() => started)
  f.frames.delete('a')
  owner.forget('a')
  gate.resolve()
  await owner.dispose()
  expect(f.changed).toEqual([])
  expect(owner.status('a').captured).toBe(false)
  expect(await readFile(owner.path('a')).catch(() => null)).toBeNull()
})

test('asset signatures include nested shared files and deletions but exclude board bookkeeping', async () => {
  const f = await fixture(['a'])
  const before = await boardAssetSignature(f.root)
  await writeFile(join(f.root, 'canvas.json'), '{"name":"Changed"}')
  await writeFile(join(f.root, 'canvas.json.temp.tmp'), 'Pending')
  await writeFile(join(f.root, 'frames', 'a.html'), '<h1>Changed</h1>')
  await mkdir(join(f.root, '.git'))
  await writeFile(join(f.root, '.git', 'HEAD'), 'bookkeeping')
  await writeFile(join(f.root, '.DS_Store'), 'Finder')
  expect(await boardAssetSignature(f.root)).toBe(before)
  await mkdir(join(f.root, 'assets', 'nested'))
  const shared = join(f.root, 'assets', 'nested', 'script.js')
  await writeFile(shared, 'window.shared = true')
  const added = await boardAssetSignature(f.root)
  expect(added).not.toBe(before)
  await rm(shared)
  expect(await boardAssetSignature(f.root)).not.toBe(added)
})

test('a frame whose picture did not come gets one more try, after the others', async () => {
  const f = await fixture(['a', 'b', 'c'])
  const rendered: string[] = []
  // At a first start, the first pictures don't come; c's never does.
  let busy = 1
  const owner = f.create({
    render: async (frame) => {
      rendered.push(frame.id)
      if (busy-- > 0 || frame.id === 'c') throw new MissedPictureError(frame.id)
      return image(frame.id)
    },
    dispose: () => undefined,
  })
  await owner.open()
  await until(() => f.changed.length === 2 && rendered.length === 5)
  expect(rendered).toEqual(['a', 'b', 'c', 'a', 'c'])
  expect(owner.status('a').captured).toBe(true)
  await new Promise((done) => setTimeout(done, 20))
  expect(rendered).toHaveLength(5)
  // Its page changed: that one gets as many.
  await writeFile(join(f.root, 'frames', 'c.html'), '<h1>Another</h1>')
  await owner.thumbnail('c')
  await until(() => rendered.length === 7)
  // The agent is told at once, as before.
  await expect(owner.screenshot('c')).rejects.toThrow('Couldn’t render frame c.')
  expect(rendered).toHaveLength(8)
}, 30_000)

test('a frame whose page hangs is stopped once, not retried until its page changes', async () => {
  const f = await fixture(['a', 'b'])
  const rendered: string[] = []
  const heights: number[] = []
  const owner = f.create({
    render: async (frame, _url, _scale, _signal, maxHeight) => {
      rendered.push(frame.id)
      heights.push(maxHeight)
      if (frame.id === 'a') throw new UnresponsiveFrameError(frame.id)
      return image(frame.id)
    },
    dispose: () => undefined,
  })
  const warn = console.warn
  console.warn = () => undefined
  try {
    await owner.open()
    await until(() => f.changed.includes('b'))
    await owner.thumbnail('a')
    await owner.thumbnail('a', true)
    expect(rendered.filter((id) => id === 'a')).toHaveLength(1)
    expect(owner.status('a').captured).toBe(false)
    // Screenshots always try, and say why they failed.
    await expect(owner.screenshot('a')).rejects.toThrow(/didn't respond/)
    // Thumbnails stop at a height; screenshots and exports show the whole frame.
    expect(heights.at(-1)).toBe(FRAME_MAX)
    expect(Math.max(...heights.slice(0, -1))).toBeLessThan(FRAME_MAX)
    await new Promise((done) => setTimeout(done, 5))
    await writeFile(join(f.root, 'frames', 'a.html'), '<h1>Fixed</h1>')
    await owner.thumbnail('a')
    expect(rendered.filter((id) => id === 'a')).toHaveLength(3)
  } finally {
    console.warn = warn
  }
})

test('thumbnail versions never repeat across openings, and stale thumbnails are deleted', async () => {
  const f = await fixture(['a'])
  const renderer = () => ({
    render: async (frame: BoardFrameLayout) => image(frame.id),
    dispose: () => undefined,
  })
  const first = f.create(renderer())
  await first.open()
  await until(() => f.changed.length === 1)
  const seen = first.status('a').version
  await first.dispose()
  await new Promise((done) => setTimeout(done, 5))
  // Deleted while the canvas was closed, and a write that never finished.
  await writeFile(join(f.thumbs, 'gone.jpg'), 'old')
  await writeFile(join(f.thumbs, 'gone.small.jpg'), 'old')
  await writeFile(join(f.thumbs, 'a.jpg.123.tmp'), 'partial')
  const second = f.create(renderer())
  await second.open()
  expect(second.status('a').version).toBeGreaterThan(seen)
  expect(await readFile(join(f.thumbs, 'gone.jpg')).catch(() => null)).toBeNull()
  expect(await readFile(join(f.thumbs, 'gone.small.jpg')).catch(() => null)).toBeNull()
  expect(await readFile(join(f.thumbs, 'a.jpg.123.tmp')).catch(() => null)).toBeNull()
  expect(await readFile(second.path('a'), 'utf8')).toBe('a')
  // With the small copy the board shows zoomed out.
  expect(await readFile(join(f.thumbs, 'a.small.jpg'), 'utf8')).toBe('a@360')
  // A frame that leaves the board takes its thumbnail with it, once it can't come back.
  f.frames.delete('a')
  await second.forget('a')
  await second.dispose()
  expect(await readFile(second.path('a')).catch(() => null)).toBeNull()
  expect(await readFile(join(f.thumbs, 'a.small.jpg')).catch(() => null)).toBeNull()
})

test('a sharp region is laid out in its thumbnail’s worker, at the zoom asked, and never saved', async () => {
  const f = await fixture(['a', 'b'])
  const broad = f.frames.get('b')
  if (broad) broad.width = 2000
  const regions: string[] = []
  const owner = f.create({
    render: async (frame) => image(frame.id),
    region: async (frame, _url, scale, clip, zoom, _signal, maxHeight) => {
      regions.push(`${frame.id}:${scale}x${zoom}:${clip.x},${clip.y},${clip.width}:${maxHeight}`)
      return Buffer.from(`png ${frame.id}`)
    },
    dispose: () => undefined,
  })
  await owner.open()
  await until(() => f.changed.length === 2)
  const rect = { x: 10, y: 20, width: 100, height: 50 }
  // A 400-wide frame's worker is at 2×, a 2000-wide one's at 1×: 4× is twice the one, 4× the other.
  const narrow = owner.sharpen({ id: 'a', rect, scale: 4 })
  const wide = owner.sharpen({ id: 'b', rect, scale: 4 })
  expect((await narrow?.done)?.toString()).toBe('png a')
  expect((await wide?.done)?.toString()).toBe('png b')
  expect(regions).toEqual(['a:2x2:10,20,100:3000', 'b:1x4:10,20,100:3000'])
  // Asked for before the frame shrank under it: nothing.
  const frame = f.frames.get('a')
  if (frame) frame.width = 50
  expect(await owner.sharpen({ id: 'a', rect, scale: 4 })?.done).toBeNull()
  expect(regions).toHaveLength(2)
  expect((await readdir(f.thumbs)).filter((name) => !/\.(jpg|json)$/.test(name))).toEqual([])
})

test('a thumbnail wider than the middle copy has one; a frame narrowed since loses it', async () => {
  const f = await fixture(['a'])
  const frame = f.frames.get('a')
  if (frame) frame.width = 1440
  const owner = f.create({
    // Captured at 2×, as the worker would.
    render: async (frame, _url, scale) => image(frame.id, frame.width * scale),
    dispose: () => undefined,
  })
  await owner.open()
  await until(() => f.changed.length === 1)
  expect(await readFile(owner.path('a'), 'utf8')).toBe('a@2880')
  expect(await readFile(join(f.thumbs, 'a.mid.jpg'), 'utf8')).toBe('a@1440')
  expect(await readFile(join(f.thumbs, 'a.small.jpg'), 'utf8')).toBe('a@360')
  if (frame) frame.width = 390
  await owner.thumbnail('a')
  expect(await readFile(owner.path('a'), 'utf8')).toBe('a@780')
  expect(await readFile(join(f.thumbs, 'a.mid.jpg')).catch(() => null)).toBeNull()
  // Deleted while the canvas was closed: opened again, the frame is captured again for it.
  if (frame) frame.width = 1440
  await owner.thumbnail('a')
  await owner.dispose()
  await rm(join(f.thumbs, 'a.mid.jpg'))
  let renders = 0
  const again = f.create({
    render: async (frame, _url, scale) => {
      renders++
      return image(frame.id, frame.width * scale)
    },
    dispose: () => undefined,
  })
  await again.open()
  await until(() => renders === 1)
  await again.thumbnail('a')
  expect(await readFile(join(f.thumbs, 'a.mid.jpg'), 'utf8')).toBe('a@1440')
})

test("pdf returns the renderer's bytes", async () => {
  const f = await fixture()
  const owner = f.create({
    render: async () => null,
    pdf: async () => Buffer.from('%PDF'),
    dispose: () => undefined,
  })
  expect(await owner.pdf('a')).toEqual(Buffer.from('%PDF'))
})

test("pdf throws when the frame couldn't be rendered", async () => {
  const f = await fixture()
  const owner = f.create({
    render: async () => null,
    pdf: async () => null,
    dispose: () => undefined,
  })
  await expect(owner.pdf('a')).rejects.toThrow('Couldn’t render frame a.')
})
