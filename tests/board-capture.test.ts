import { afterEach, expect, test } from 'bun:test'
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
  const hooks: { during?: (id: string) => Promise<unknown>; fail?: string } = {}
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
        return hooks.fail === frame.id ? null : image(frame.id)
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
  // A frame that leaves the board takes its thumbnail with it.
  f.frames.delete('a')
  await second.forget('a')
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
