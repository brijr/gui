// Gui's own files while another program holds them: an antivirus scanner, a backup, a sync.
// A process of its own for each case, as a launch is: `moment` (the file can be read again at the
// third try) or `stays` (it can't be read until Gui quits).
import { mock } from 'bun:test'
import assert from 'node:assert/strict'
import * as fsSync from 'node:fs'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ELECTRON_EXPORTS } from '../electron-stand-in'

const moment = process.argv[2] === 'moment'
const real = { ...fs }
const realSync = { ...fsSync }
const userData = realSync.realpathSync(realSync.mkdtempSync(join(tmpdir(), 'gui-busy-files-')))

/** How many reads of a file fail from now on, by its path */
const held = new Map<string, number>()
let refused = 0
/** Reads of a file that go well before those */
const before = new Map<string, number>()
function refuse(path: unknown) {
  const good = before.get(String(path)) ?? 0
  if (good > 0) return void before.set(String(path), good - 1)
  const left = held.get(String(path)) ?? 0
  if (left === 0) return
  held.set(String(path), left - 1)
  refused++
  const code = refused % 2 ? 'EBUSY' : 'EPERM'
  throw Object.assign(new Error(`${code}: held, open '${path}'`), { code })
}
mock.module('node:fs', () => ({
  ...realSync,
  readFileSync: ((...args: Parameters<typeof fsSync.readFileSync>) => {
    refuse(args[0])
    return realSync.readFileSync(...args)
  }) as typeof fsSync.readFileSync,
}))
mock.module('node:fs/promises', () => ({
  ...real,
  readFile: (async (...args: Parameters<typeof fs.readFile>) => {
    refuse(args[0])
    return real.readFile(...args)
  }) as typeof fs.readFile,
}))
mock.module('electron', () => ({
  ...ELECTRON_EXPORTS,
  app: { ...ELECTRON_EXPORTS.app, getPath: () => userData, addRecentDocument() {} },
}))
const said: string[] = []
console.error = (...args: unknown[]) => said.push(args.map(String).join(' '))

const { flushPrefsSync, getPrefs, setPrefs } = await import('../../src/main/prefs')
const { isAutoApprove, setAutoApprove } = await import('../../src/main/auto-approve')
const { addRecent, loadRecent } = await import('../../src/main/recent')
const { isTrusted, NOTHING_AGREED, recordTrustedScripts, trust, trustedScripts, untrust } =
  await import('../../src/main/trust')
const { getStartCommand, saveStartCommand } = await import('../../src/main/start-commands')
const { loadCanvasFolders, rememberCanvasFolder } = await import('../../src/main/canvas-folders')
const { customAgentEntries, saveCustomAgent } = await import('../../src/main/agents')
const { openManifest } = await import('../../src/main/board-persistence')
const { isCanvasFolder } = await import('../../src/main/board')

/** Writes `value` as Gui left it, held by another program from now on. */
function hold(name: string, value: unknown) {
  const file = join(userData, name)
  const text = JSON.stringify(value)
  realSync.writeFileSync(file, text)
  const again = () => held.set(file, moment ? 2 : Number.POSITIVE_INFINITY)
  again()
  return { file, again, now: () => JSON.parse(realSync.readFileSync(file, 'utf8')), text }
}
const same = (kept: ReturnType<typeof hold>) =>
  assert.equal(realSync.readFileSync(kept.file, 'utf8'), kept.text, `${kept.file} was written over`)
/** A change goes in beside what's there, or is refused while nobody can say what is. */
async function change(kept: ReturnType<typeof hold>, run: () => Promise<unknown>) {
  kept.again()
  if (moment) return void (await run())
  await assert.rejects(run(), /can’t read .* right now/)
  same(kept)
}

const shop = join(userData, 'shop')
const blog = join(userData, 'blog')
for (const dir of [shop, blog]) realSync.mkdirSync(dir)

try {
  // Settings, read once as Gui starts.
  const prefs = hold('prefs.json', {
    agentId: 'codex',
    rulers: true,
    crashReports: true,
    shareUsage: true,
    askRoots: [shop],
  })
  const started = performance.now()
  assert.equal(getPrefs().rulers, moment)
  const waited = performance.now() - started
  assert.ok(moment || waited >= 140, `gave up after ${waited} ms`)
  assert.equal(getPrefs().agentId === 'codex', moment)
  // The project they switched Auto off in asks, whatever could be read.
  assert.equal(isAutoApprove(shop), false)
  assert.equal(isAutoApprove(blog), moment)
  assert.equal(getPrefs().crashReports, moment)
  assert.equal(getPrefs().shareUsage, moment)
  // What they change holds until Gui quits.
  setPrefs({ chatSidebarWidth: 444 })
  setAutoApprove(blog, true)
  assert.equal(getPrefs().chatSidebarWidth, 444)
  assert.equal(isAutoApprove(blog), true)
  setAutoApprove(blog, false)
  assert.equal(isAutoApprove(blog), false)
  held.clear()
  await new Promise((resolve) => setTimeout(resolve, 50))
  flushPrefsSync()
  if (moment) {
    assert.equal(prefs.now().chatSidebarWidth, 444)
    assert.deepEqual(prefs.now().askRoots, [shop, blog])
  } else same(prefs)
  // A save the flush overtook takes its temp file away when the disk is done with it.
  const besidePrefs = () =>
    realSync.readdirSync(userData).filter((name) => name.startsWith('prefs'))
  for (let tries = 0; tries < 500 && besidePrefs().includes('prefs.json.tmp'); tries++)
    await new Promise((resolve) => setTimeout(resolve, 10))
  const beside = besidePrefs()
  assert.deepEqual(beside, ['prefs.json'], 'a file that may be good isn’t set aside')

  // Recent projects.
  const listed = { root: shop, name: 'shop', openedAt: 1 }
  const recent = hold('recent-projects.json', [listed])
  assert.deepEqual(await loadRecent(), moment ? [listed] : [])
  await change(recent, () => addRecent({ root: blog, name: 'blog' }))
  if (moment)
    assert.deepEqual(
      recent.now().map((p: { root: string }) => p.root),
      [blog, shop],
    )

  // Trust: what can't be read is never a yes.
  const agreed = { starts: { '.': 'vite' }, hooks: { '.': '{}' }, installs: null }
  const trusted = hold('trusted-projects.json', [shop])
  const scripts = hold('trusted-scripts.json', { [shop]: agreed })
  assert.equal(await isTrusted(shop), moment)
  assert.equal(await isTrusted(blog), false)
  assert.deepEqual(await trustedScripts(shop), moment ? agreed : NOTHING_AGREED)
  await change(trusted, () => trust(blog))
  await change(scripts, () => recordTrustedScripts(blog, agreed))
  if (moment) {
    assert.deepEqual(trusted.now(), [shop, blog])
    assert.deepEqual(scripts.now(), { [shop]: agreed, [blog]: agreed })
  }
  await change(trusted, () => untrust(shop))
  if (moment) assert.deepEqual(trusted.now(), [blog])

  // Start commands. Connecting to a running server keeps the command it takes the place of.
  const command = { command: 'make dev', dir: null, url: null }
  const starts = hold('start-commands.json', { [shop]: command, [blog]: command })
  assert.deepEqual(await getStartCommand(shop), moment ? command : null)
  const attach = { mode: 'attach' as const, url: 'http://localhost:4000', logFile: null }
  await change(starts, () => saveStartCommand(shop, attach))
  if (moment)
    assert.deepEqual(starts.now(), { [blog]: command, [shop]: { ...attach, previous: command } })

  // Held only as it looks for that command, or only as it saves: kept, or nothing is saved.
  for (const good of [0, 1]) {
    held.clear()
    realSync.writeFileSync(starts.file, starts.text)
    before.set(starts.file, good)
    held.set(starts.file, 5)
    await saveStartCommand(shop, attach).catch(() => same(starts))
    const { [shop]: now } = starts.now()
    assert.deepEqual(now.previous ?? now, command)
  }
  before.clear()

  // Canvases in the user's folders: one opens all the same, and always under one id.
  const known = { id: 'aaaaaaaaaaaa', root: shop, openedAt: 1 }
  const canvases = hold('canvas-folders.json', [known])
  assert.deepEqual(await loadCanvasFolders(canvases.file), moment ? [known] : [])
  canvases.again()
  const { id } = await rememberCanvasFolder(canvases.file, blog, () => false)
  canvases.again()
  assert.equal((await rememberCanvasFolder(canvases.file, blog, () => false)).id, id)
  assert.match(id, /^[a-f0-9]{12}$/)
  if (moment)
    assert.deepEqual(
      canvases.now().map((entry: { root: string }) => entry.root),
      [blog, shop],
    )
  else same(canvases)

  // The user's own agents, which they may have typed in by hand.
  const agents = hold('agents.json', { Mine: { command: 'mine', args: [], env: { KEY: 'x' } } })
  const shown = await customAgentEntries()
  assert.equal(shown.entries.length, moment ? 1 : 0)
  assert.equal(shown.error === null, moment)
  const added = { name: 'New', command: 'new', args: [], env: {} }
  await change(agents, () => saveCustomAgent(null, added))
  if (moment) assert.deepEqual(Object.keys(agents.now()), ['Mine', 'New'])

  // A canvas's own file: where its frames are.
  const frame = { id: 'a', name: 'A', x: 1, y: 2, width: 400, height: 300 }
  const board = hold(join('shop', 'canvas.json'), {
    version: 1,
    name: 'Shop',
    createdAt: 1,
    frames: [frame],
    sections: [],
  })
  assert.equal(await isCanvasFolder(shop), moment)
  board.again()
  if (moment) assert.deepEqual((await openManifest(shop)).frames, [frame])
  else await assert.rejects(openManifest(shop), /can’t read canvas.json right now/)
  same(board)
  assert.deepEqual(realSync.readdirSync(shop), ['canvas.json'])

  // Only what stays unreadable is written about.
  if (moment) assert.deepEqual(said, [])
  else assert.ok(said.length > 0)
  assert.ok(refused > 0)

  // Really read and really damaged: a project asks again, and the next change writes a good file.
  held.clear()
  realSync.writeFileSync(scripts.file, '{"cut')
  assert.deepEqual(await trustedScripts(shop), NOTHING_AGREED)
  await recordTrustedScripts(shop, agreed)
  assert.deepEqual(scripts.now(), { [shop]: agreed })
  // None yet: a first start.
  for (const name of realSync.readdirSync(userData))
    if (name.endsWith('.json')) realSync.rmSync(join(userData, name))
  assert.equal(await trustedScripts(shop), null)
  assert.deepEqual(await loadRecent(), [])
  assert.equal((await addRecent({ root: shop, name: 'shop' })).length, 1)
  console.log(`Files held by another program passed (${process.argv[2]}).`)
} finally {
  realSync.rmSync(userData, { recursive: true, force: true })
}
