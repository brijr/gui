import { execFileSync } from 'node:child_process'
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { loadavg, tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { deflateSync } from 'node:zlib'
import type { ElectronApplication, Page } from 'playwright'

/*
 * How quick canvases of many frames are, in a built Gui (`bun run build`), its windows hidden and
 * its data folder a new one. Numbers to compare two builds by, on one computer; no test.
 *
 *   node scripts/benchmark-canvas.ts --sizes 60,500 --kinds plain,heavy,images --repeats 3
 *   node scripts/benchmark-canvas.ts --app ../gui-before --label before
 *
 * Each run is two launches: the canvas opened for the first time, every thumbnail to make; and
 * opened again. Appended to results-canvas/<label>.jsonl, with how busy the computer was.
 */

const { values: options } = parseArgs({
  options: {
    app: { type: 'string', default: '.' },
    label: { type: 'string', default: 'now' },
    sizes: { type: 'string', default: '60,200,500,1000,2000' },
    kinds: { type: 'string', default: 'plain' },
    repeats: { type: 'string', default: '1' },
    /** Longest wait for every thumbnail, in seconds */
    cap: { type: 'string', default: '150' },
    /** A picture of the whole canvas as drawn, beside the numbers */
    shots: { type: 'boolean', default: false },
  },
})
const APP = resolve(options.app)
const RESULTS = resolve('results-canvas')
const CANVAS = 'benchmark0cv'
/** No run goes on with more than this in Gui's processes together, in MB. */
const MEMORY_CAP = 12_000

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))
const round = (value: number, places = 1) => Number(value.toFixed(places))
const at = (values: number[], share: number) =>
  [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * share))]
const spread = (values: number[]) =>
  values.length
    ? { median: round(at(values, 0.5)), p95: round(at(values, 0.95)), max: round(at(values, 1)) }
    : null

async function until<T>(check: () => Promise<T> | T, what: string, seconds: number, every = 50) {
  const end = Date.now() + seconds * 1000
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() > end) throw new Error(`Waited ${seconds} s for ${what}`)
    await sleep(every)
  }
}

// The canvases

/** A PNG photo's size in pixels, and about its weight: soft noise, a different one for each. */
function photo(seed: number, width = 1200, height = 800) {
  const rows = Buffer.alloc((width * 3 + 1) * height)
  let random = seed * 7919 + 1
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      random = (random * 1103515245 + 12345) & 0x7fffffff
      const i = y * (width * 3 + 1) + 1 + x * 3
      rows[i] = (x / 8 + seed * 40 + (random & 7)) & 255
      rows[i + 1] = (y / 6 + (random & 7)) & 255
      rows[i + 2] = ((x + y) / 10 + seed * 20) & 255
    }
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data])
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(body))
    const length = Buffer.alloc(4)
    length.writeUInt32BE(data.length)
    return Buffer.concat([length, body, crc])
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header.set([8, 2, 0, 0, 0], 8)
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows, { level: 1 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}
function crc32(data: Buffer) {
  let crc = -1
  for (const byte of data) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
  }
  return (crc ^ -1) >>> 0
}

const KINDS: Record<string, (i: number, hue: number) => string> = {
  plain: () => '',
  heavy: (_, hue) =>
    `<main>${Array.from({ length: 300 }, (_, card) => `<article style="background:hsl(${(hue + card) % 360} 70% 92%)"><h3>Card ${card}</h3><p>Booking details, a price and a short line about the class.</p><button>Reserve</button><i></i></article>`).join('')}</main>`,
  images: (i) =>
    `<main>${Array.from({ length: 6 }, (_, n) => `<img src="../assets/photo-${(i + n) % 12}.png" width="400" height="267">`).join('')}</main>`,
}
const page = (i: number, kind: string, words = `Frame ${i}`) => {
  const hue = (i * 37) % 360
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${words}</title><style>
body{margin:0;font:16px/1.5 system-ui,sans-serif;color:#1c1c1c;background:#fff}
header{padding:72px 64px;background:linear-gradient(135deg,hsl(${hue} 80% 55%),hsl(${(hue + 60) % 360} 80% 45%));color:#fff}
h1{margin:0 0 12px;font-size:56px}main{display:grid;grid-template-columns:repeat(3,1fr);gap:24px;padding:48px 64px}
article{padding:24px;border-radius:16px;box-shadow:0 8px 24px rgb(0 0 0/.08)}
</style></head><body><header><h1>${words}</h1><p>A booking app for pottery studios.</p></header>${KINDS[kind](i, hue)}</body></html>`
}

/** A canvas of `size` desktop frames in a grid as wide as it's tall, opening on its middle. */
function writeCanvas(data: string, size: number, kind: string) {
  const root = join(data, 'canvases', CANVAS)
  mkdirSync(join(root, 'frames'), { recursive: true })
  mkdirSync(join(root, 'assets'), { recursive: true })
  if (kind === 'images')
    for (let i = 0; i < 12; i++) writeFileSync(join(root, 'assets', `photo-${i}.png`), photo(i))
  const across = Math.ceil(Math.sqrt(size * 0.65))
  const frames = Array.from({ length: size }, (_, i) => ({
    id: `frame-${i}`,
    name: `Frame ${i}`,
    ...{ x: (i % across) * 1520, y: Math.floor(i / across) * 980, width: 1440, height: 900 },
  }))
  for (const [i, frame] of frames.entries())
    writeFileSync(join(root, 'frames', `${frame.id}.html`), page(i, kind))
  const middle = frames[Math.floor((Math.floor(size / across) / 2) | 0) * across + (across >> 1)]
  const sections = Array.from({ length: Math.floor(size / 20) }, (_, i) => ({
    id: `section-${i}`,
    name: `Section ${i}`,
    // Four beside one another, in every fifth row's place: some have their frames far apart.
    frames: frames.slice(i * 20, i * 20 + 4).map(({ id }) => id),
  }))
  const camera = { x: middle.x - 1000, y: middle.y - 600, zoom: 0.25 }
  const manifest = { version: 1, name: 'Benchmark', createdAt: 1, frames, sections, camera }
  writeFileSync(join(root, 'canvas.json'), JSON.stringify(manifest))
  return { root, middle: middle.id }
}

// The app

async function launch(base: string, size: number) {
  const require = createRequire(join(APP, 'package.json'))
  const { _electron } = require('playwright') as typeof import('playwright')
  const data = join(base, 'data')
  const homes: Record<string, string> = {}
  for (const [agent, name] of [
    ['claude', 'CLAUDE_CONFIG_DIR'],
    ['codex', 'CODEX_HOME'],
  ]) {
    homes[name] = join(base, agent)
    mkdirSync(homes[name], { recursive: true })
  }
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key, value]) =>
        value !== undefined && !['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS'].includes(key),
    ),
  ) as Record<string, string>
  const app = await _electron.launch({
    executablePath: require('electron') as unknown as string,
    args: [APP, `--user-data-dir=${data}`],
    env: {
      ...env,
      PATH: [env.PATH, join(base, 'bin')].join(delimiter),
      GUI_E2E_BACKGROUND: '1',
      GUI_E2E_HIDDEN: '1',
      GUI_ACCOUNT_REQUIRED: '0',
      GUI_AGENT_SWEEP: '0',
      GUI_AGENT_STAND_INS: join(base, 'stand-ins.json'),
      GUI_E2E_AGENT_ENV: JSON.stringify(homes),
      GUI_DEV_MAX_FRAMES: String(size),
      GUI_OPEN: '',
    },
    timeout: 60_000,
  })
  const find = (name: string) =>
    until(
      () =>
        app
          .context()
          .pages()
          .find((page) => page.url().endsWith(name)),
      name,
      45,
    ) as Promise<Page>
  const [board, chat] = [await find('/index.html'), await find('/chat.html')]
  await board.waitForFunction(() => 'gui' in window)
  await app.evaluate(countInMain)
  return { app, board, chat }
}

/** In Gui's main process: every `state` message, how long it was busy without a pause, and CPU. */
function countInMain({ webContents }: typeof import('electron')) {
  const { monitorEventLoopDelay } = process.getBuiltinModule('node:perf_hooks')
  const delay = monitorEventLoopDelay({ resolution: 2 })
  delay.enable()
  const seen = { messages: 0, bytes: 0, weigh: false, delay, cpu: process.cpuUsage() }
  const waiting = new Map<string, () => void>()
  Object.assign(globalThis, { seen, waiting })
  for (const contents of webContents.getAllWebContents()) {
    if (!contents.getURL().endsWith('/index.html')) continue
    const send = contents.send.bind(contents)
    contents.send = (channel: string, ...args: unknown[]) => {
      send(channel, ...args)
      if (channel !== 'state') return
      seen.messages++
      if (seen.weigh) seen.bytes += JSON.stringify(args).length
      if (!waiting.size) return
      type Frame = { id: string; rendering: boolean; captured: boolean }
      const board = (args[0] as { board?: { frames?: Frame[] } }).board
      for (const frame of board?.frames ?? [])
        if (frame.captured && !frame.rendering) waiting.get(frame.id)?.()
    }
  }
}
interface Seen {
  messages: number
  bytes: number
  weigh: boolean
  delay: { max: number; percentile(share: number): number; reset(): void }
  cpu: NodeJS.CpuUsage
}

/** What main did since the last time this was asked. */
const mainWork = (app: ElectronApplication) =>
  app.evaluate(() => {
    const { seen } = globalThis as unknown as { seen: Seen }
    const now = process.cpuUsage()
    const work = {
      messages: seen.messages,
      cpuMs: Math.round((now.user + now.system - seen.cpu.user - seen.cpu.system) / 1000),
      stallMaxMs: Math.round(seen.delay.max / 1e6),
      stallP99Ms: Math.round(seen.delay.percentile(99) / 1e6),
    }
    Object.assign(seen, { messages: 0, cpu: now })
    seen.delay.reset()
    return work
  })

/**
 * Opens the canvas; how long until its frames are there, and those in view have their pictures
 * (null when that took longer than the cap).
 */
const openCanvas = (board: Page) =>
  board.evaluate(
    async ({ id, longest }) => {
      const began = performance.now()
      window.gui.openBoard(id)
      let there = 0
      for (;;) {
        await new Promise((done) => setTimeout(done, 8))
        const now = performance.now() - began
        const tiles = [...document.querySelectorAll<HTMLElement>('[data-frame]')]
        if (tiles.length) there ||= now
        const { innerWidth, innerHeight } = window
        const inView = tiles.filter((tile) => {
          const box = tile.getBoundingClientRect()
          return box.right > 0 && box.bottom > 0 && box.left < innerWidth && box.top < innerHeight
        })
        if (inView.length && inView.every((tile) => Number(tile.dataset.thumb) > 0))
          return { framesMs: Math.round(there), picturesMs: Math.round(now), inView: inView.length }
        if (now > longest) return { framesMs: Math.round(there), picturesMs: null, inView: 0 }
      }
    },
    { id: CANVAS, longest: Number(options.cap) * 1000 },
  )

/** Runs `steps`, and says how evenly the page drew meanwhile and what each step cost it. */
async function drawn(board: Page, steps: () => Promise<number>) {
  const client = await board.context().newCDPSession(board)
  await client.send('Performance.enable')
  const busy = async () => {
    const { metrics } = await client.send('Performance.getMetrics')
    const of = (key: string) => (metrics.find(({ name }) => name === key)?.value ?? 0) * 1000
    return {
      all: of('TaskDuration'),
      script: of('ScriptDuration'),
      style: of('RecalcStyleDuration'),
      layout: of('LayoutDuration'),
    }
  }
  await board.evaluate(() => {
    const frames: number[] = []
    let last = performance.now()
    const next = () => {
      const now = performance.now()
      frames.push(now - last)
      last = now
      if (!stopped) requestAnimationFrame(next)
    }
    let stopped = false
    requestAnimationFrame(next)
    Object.assign(window, {
      framesDrawn: () => {
        stopped = true
        return frames.slice(1)
      },
    })
  })
  const before = await busy()
  const count = await steps()
  const after = await busy()
  const each = (key: keyof typeof before) => round((after[key] - before[key]) / count, 2)
  const frames = await board.evaluate(() =>
    (window as unknown as { framesDrawn: () => number[] }).framesDrawn(),
  )
  await client.detach()
  // What a step took of the page's one thread, and how much of that was which work.
  const work = { all: each('all'), script: each('script'), style: each('style') }
  return { frameMs: spread(frames), msPerStep: { ...work, layout: each('layout') } }
}

/** Where each frame is, as Gui saved it. */
function places(root: string) {
  const saved = JSON.parse(readFileSync(join(root, 'canvas.json'), 'utf8')) as {
    frames: { id: string; x: number; y: number }[]
  }
  return new Map(saved.frames.map(({ id, x, y }) => [id, `${x},${y}`]))
}

async function interactions(app: ElectronApplication, board: Page, root: string) {
  const box = await board.locator('[role="application"]').boundingBox()
  if (!box) throw new Error('No canvas')
  const [x, y] = [box.x + box.width * 0.4, box.y + box.height * 0.45]
  const wheel = (count: number, dx: number, dy: number, keys = false) =>
    drawn(board, async () => {
      if (keys) await board.keyboard.down('Meta')
      for (let i = 0; i < count; i++) {
        await board.mouse.wheel(i < count / 2 ? dx : -dx, i < count / 2 ? dy : -dy)
        await sleep(8)
      }
      if (keys) await board.keyboard.up('Meta')
      return count
    })
  const drag = (count: number, from: number[], to: number[], release = true) =>
    drawn(board, async () => {
      await board.mouse.move(from[0], from[1])
      await board.mouse.down()
      for (let i = 1; i <= count; i++) {
        const share = i / count
        await board.mouse.move(
          from[0] + (to[0] - from[0]) * share,
          from[1] + (to[1] - from[1]) * share,
        )
        await sleep(8)
      }
      if (release) await board.mouse.up()
      return count
    })
  await board.mouse.move(x, y)
  const pan = await wheel(80, 60, 40)
  const zoom = await wheel(80, 0, 60, true)
  // The whole canvas in sight, as far out as it goes.
  await board.keyboard.press('Shift+Digit1')
  await sleep(600)
  if (options.shots)
    await board.screenshot({ path: join(RESULTS, `${options.label}-whole.png`), scale: 'css' })
  const farPan = await wheel(80, 20, 20)
  const corner = [box.x + 6, box.y + box.height - 6]
  const marquee = await drag(60, corner, [box.x + box.width - 6, box.y + 60])
  await sleep(300)
  await board.keyboard.press('Meta+a')
  await sleep(500)
  // By a frame near the middle: not where a section's name lies over it, which drags the section.
  const grip = await board.evaluate(() => {
    const middle = [innerWidth / 2, innerHeight / 2]
    const free = [...document.querySelectorAll('[data-frame]')].flatMap((tile) => {
      const { x, y, width, height } = tile.getBoundingClientRect()
      const [atX, atY] = [x + width / 2, y + height / 2]
      if (document.elementFromPoint(atX, atY)?.closest('[data-frame]') !== tile) return []
      return [{ atX, atY, far: Math.hypot(atX - middle[0], atY - middle[1]) }]
    })
    const [nearest] = free.sort((one, other) => one.far - other.far)
    return nearest ? [nearest.atX, nearest.atY] : null
  })
  if (!grip) throw new Error('No frame to drag')
  const from = places(root)
  const moveAll = await drag(60, grip, [grip[0] + 60, grip[1] + 40])
  await sleep(1500)
  const count = (now: Map<string, string>) =>
    [...now].filter(([id, place]) => place !== from.get(id)).length
  const moved = count(places(root))
  // Undo is the menu's: a scripted ⌘Z never gets there.
  await app.evaluate(({ Menu }) => {
    const edit = Menu.getApplicationMenu()?.items.find((item) => item.label === 'Edit')
    edit?.submenu?.items.find((item) => item.label === 'Undo')?.click()
  })
  await sleep(1500)
  const leftMoved = count(places(root))
  await board.keyboard.press('Escape')
  return { pan, zoom, farPan, marquee, moveAll: { ...moveAll, moved, leftMoved } }
}

/** Types in the chat: how long from each key until the page has drawn after it. */
async function typing(chat: Page, count = 40) {
  const field = chat.locator('textarea, [contenteditable="true"]').first()
  await field.focus()
  const times: number[] = []
  for (let i = 0; i < count; i++) {
    const began = performance.now()
    await chat.keyboard.press('abcdefgh '[i % 9] === ' ' ? 'Space' : 'abcdefgh '[i % 9])
    await chat.evaluate(() => new Promise((done) => setTimeout(done, 0)))
    times.push(performance.now() - began)
    await sleep(60)
  }
  return spread(times)
}

/** An agent rewrites one frame's page: how long until the window has its new picture. */
async function edits(app: ElectronApplication, root: string, id: string, i: number, kind: string) {
  const times: number[] = []
  for (let n = 0; n < 5; n++) {
    times.push(
      await app.evaluate(
        async (_electron, { file, id, text }) => {
          const { waiting } = globalThis as unknown as { waiting: Map<string, () => void> }
          const began = performance.now()
          const shown = new Promise<void>((done, fail) => {
            waiting.set(id, done)
            setTimeout(() => fail(new Error('The edit never showed')), 30_000)
          })
          process.getBuiltinModule('node:fs').writeFileSync(file, text)
          await shown
          waiting.delete(id)
          return performance.now() - began
        },
        {
          file: join(root, 'frames', `${id}.html`),
          id,
          text: page(i, kind, `Edit ${n} ${Date.now()}`),
        },
      ),
    )
    await sleep(700)
  }
  return spread(times)
}

/** A process's memory in MB: on a Mac what Activity Monitor says, elsewhere what's in RAM. */
function memoryOf(pid: number, inRamKb: number) {
  if (process.platform !== 'darwin') return inRamKb / 1024
  const out = execFileSync('footprint', ['-f', 'bytes', '-p', String(pid)], { encoding: 'utf8' })
  return Number(/phys_footprint: (\d+)/.exec(out)?.[1] ?? 0) / 1048576
}

/** Memory of Gui's processes in MB, and how much of a processor each takes over three seconds. */
async function rest(app: ElectronApplication) {
  const metrics = () =>
    app.evaluate(({ app }) =>
      app.getAppMetrics().map(({ pid, type, name, cpu, memory }) => ({
        ...{ pid, type, name, cpu: cpu.cumulativeCPUUsage ?? 0, kb: memory.workingSetSize },
      })),
    )
  const before = new Map((await metrics()).map((process) => [process.pid, process.cpu]))
  await sleep(3000)
  const now = await metrics()
  const total = (key: string) =>
    now.filter(({ type }) => type === key).reduce((sum, { pid, kb }) => sum + memoryOf(pid, kb), 0)
  const cpu = now.reduce((sum, { pid, cpu }) => sum + cpu - (before.get(pid) ?? cpu), 0)
  return {
    mainMb: Math.round(total('Browser')),
    pagesMb: Math.round(total('Tab')),
    gpuMb: Math.round(total('GPU')),
    cpuShare: round((cpu / 3) * 100),
  }
}

const thumbs = (data: string) => {
  const folder = join(data, 'canvas-thumbnails', CANVAS)
  try {
    return readdirSync(folder).filter((file) => /^frame-\d+\.jpg$/.test(file)).length
  } catch {
    return 0
  }
}
const diskMb = (folder: string) =>
  round(Number(execFileSync('du', ['-sk', folder], { encoding: 'utf8' }).split('\t')[0]) / 1024)

async function run(size: number, kind: string, repeat: number) {
  const base = mkdtempSync(join(tmpdir(), 'gui-canvas-benchmark-'))
  const data = join(base, 'data')
  mkdirSync(join(base, 'bin'), { recursive: true })
  mkdirSync(data)
  writeFileSync(
    join(data, 'prefs.json'),
    JSON.stringify({ chatSidebar: false, chatCorner: { x: 'right', y: 'bottom' } }),
  )
  const { root, middle } = writeCanvas(data, size, kind)
  writeFileSync(join(data, 'trusted-projects.json'), JSON.stringify([root]))
  const load = round(loadavg()[0])
  const began = Date.now()
  let app: ElectronApplication | null = null
  try {
    let gui = await launch(base, size)
    app = gui.app
    await sleep(1500)
    await mainWork(app)
    const openedAt = Date.now()
    const first = await openCanvas(gui.board)
    const inViewDone = await mainWork(app)
    // While the rest are made: what typing feels like, and what a message holds.
    const typingBusy = thumbs(data) < size ? await typing(gui.chat) : null
    await app.evaluate(() => {
      const { seen } = globalThis as unknown as { seen: Seen }
      Object.assign(seen, { weigh: true, bytes: 0, messages: 0 })
    })
    await sleep(1500)
    const message = await app.evaluate(() => {
      const { seen } = globalThis as unknown as { seen: Seen }
      seen.weigh = false
      return seen.messages ? Math.round(seen.bytes / seen.messages) : null
    })
    await mainWork(app)
    const [madeBefore, from] = [thumbs(data), Date.now()]
    await until(() => thumbs(data) >= size, 'every thumbnail', Number(options.cap), 200).catch(
      () => undefined,
    )
    const made = thumbs(data) - madeBefore
    const capturing = made
      ? {
          made,
          msEach: round((Date.now() - from) / made),
          ...(await mainWork(app)),
          mainMb: Math.round(memoryOf(app.process().pid ?? 0, 0)),
          allMs: thumbs(data) >= size ? Date.now() - openedAt : null,
        }
      : null
    await sleep(1500)
    const typingRest = await typing(gui.chat)
    const edit = await edits(app, root, middle, 0, kind)
    await mainWork(app)
    const moves = await interactions(app, gui.board, root)
    const moving = await mainWork(app)
    // What moving took of memory is given back within seconds.
    await sleep(20_000)
    const resting = await rest(app)
    if (resting.mainMb + resting.pagesMb + resting.gpuMb > MEMORY_CAP)
      throw new Error(`Gui took over ${MEMORY_CAP} MB`)
    const disk = diskMb(join(data, 'canvas-thumbnails', CANVAS))
    await app.close()
    gui = await launch(base, size)
    app = gui.app
    await sleep(1500)
    await mainWork(app)
    const again = await openCanvas(gui.board)
    await sleep(2500)
    const againWork = await mainWork(app)
    return {
      ...{ label: options.label, size, kind, repeat, load, seconds: 0 },
      open: { ...first, main: inViewDone },
      messageBytes: message,
      capturing,
      typing: { whileCapturing: typingBusy, atRest: typingRest },
      edit,
      moves,
      moving,
      resting,
      diskMb: disk,
      again: { ...again, main: againWork },
      ...{ seconds: Math.round((Date.now() - began) / 1000) },
    }
  } finally {
    await app?.close().catch(() => undefined)
    rmSync(base, { recursive: true, force: true })
  }
}

mkdirSync(RESULTS, { recursive: true })
for (const size of options.sizes.split(',').map(Number))
  for (const kind of options.kinds.split(','))
    for (let repeat = 1; repeat <= Number(options.repeats); repeat++) {
      const result = await run(size, kind, repeat).catch((error: unknown) => ({
        ...{ label: options.label, size, kind, repeat, error: String(error) },
      }))
      appendFileSync(join(RESULTS, `${options.label}.jsonl`), `${JSON.stringify(result)}\n`)
      console.log(JSON.stringify(result))
    }
