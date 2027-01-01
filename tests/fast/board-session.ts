// Isolated process: Electron/platform stubs must not replace modules used by other fast tests.
import { mock } from 'bun:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import * as fsSync from 'node:fs'
import * as fs from 'node:fs/promises'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeFileAtomic } from '../../src/main/atomic-file'
import { type BoardManifest, FRAME_GAP, MAX_FRAMES, sectionBounds } from '../../src/shared/board'
import { CAN_SYMLINK_FILES, linkDir } from '../symlinks'

const nativeFs = { ...fs }
const nativeFsSync = { ...fsSync }
type WatchCallback = (event: string, file: string | null) => void
const watchers = new Map<string, Set<WatchCallback>>()
const base = await fs.mkdtemp(join(tmpdir(), 'gui-board-session-test-'))
const openBoards: { dispose(): Promise<void> }[] = []
let frameRead: { directory: string; gate: Promise<void>; calls: number } | null = null
let manifestRead: { root: string; gate: Promise<void> } | null = null
/** Reads of a manifest that fail, after `skip` that don't */
let heldManifest: { path: string; reads: number; skip?: number } | null = null
let writing: ((root: string, manifest: BoardManifest) => Promise<void>) | null = null
let competingPage: { path: string; html: string } | null = null
let failedPage: string | null = null
/** A page that can't be read, and how many files were being read at once at most */
let unreadablePage: string | null = null
const reads = { now: 0, most: 0 }
/** A page's write that waits; ⌘Z writes it to a temp file beside it first */
let frameWrite: { path: string; gate: Promise<void>; calls: number } | null = null
let unreadableFrames: string | null = null
/** Stands in for a page being captured; null is one that couldn't be */
let rendering: ((frame: string, url: string) => Promise<unknown>) | null = null

// The interleaving probe controls delivery; real recursive watcher delivery is covered in Electron.
mock.module('node:fs', () => ({
  ...nativeFsSync,
  watch: ((root: string, _options: unknown, callback: WatchCallback) => {
    const listeners = watchers.get(root) ?? new Set<WatchCallback>()
    watchers.set(root, listeners)
    listeners.add(callback)
    return Object.assign(new EventEmitter(), {
      close() {
        listeners.delete(callback)
        if (!listeners.size) watchers.delete(root)
      },
    })
  }) as typeof fsSync.watch,
}))

function emitWatch(root: string, file: string) {
  const listeners = watchers.get(root)
  assert.ok(listeners?.size, 'The board must register its watcher')
  for (const callback of listeners) callback('change', file)
}

mock.module('node:fs/promises', () => ({
  ...nativeFs,
  readdir: (async (...args: Parameters<typeof fs.readdir>) => {
    const [path] = args
    if (path === unreadableFrames)
      throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
    if (frameRead && path === frameRead.directory) {
      frameRead.calls++
      await frameRead.gate
    }
    return nativeFs.readdir(...args)
  }) as typeof fs.readdir,
  readFile: (async (...args: Parameters<typeof fs.readFile>) => {
    const [path] = args
    if (heldManifest?.skip && path === heldManifest.path) heldManifest.skip--
    else if (heldManifest && path === heldManifest.path && heldManifest.reads > 0) {
      heldManifest.reads--
      throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
    }
    if (manifestRead && path === join(manifestRead.root, 'canvas.json')) await manifestRead.gate
    if (path === unreadablePage)
      throw Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' })
    reads.most = Math.max(reads.most, ++reads.now)
    return nativeFs.readFile(...args).finally(() => {
      reads.now--
    })
  }) as typeof fs.readFile,
  writeFile: (async (path, data, options) => {
    if (frameWrite && (frameWrite.path === path || /[\\/]\.gui-\w+\.tmp$/.test(String(path)))) {
      frameWrite.calls++
      await frameWrite.gate
    }
    if (path === failedPage) throw new Error('Page write failed')
    if (competingPage && path === competingPage.path) {
      const external = competingPage
      competingPage = null
      await nativeFs.writeFile(external.path, external.html)
    }
    return nativeFs.writeFile(path, data, options)
  }) as typeof fs.writeFile,
}))
mock.module('../../src/main/board', () => ({
  writeManifest: (root: string, manifest: BoardManifest) =>
    writing
      ? writing(root, manifest)
      : writeFileAtomic(join(root, 'canvas.json'), JSON.stringify(manifest)),
  thumbsDir: (id: string) => join(base, 'thumbs', id),
  thumbsUrl: (id: string) => `gui-thumb://${id}`,
}))
mock.module('../../src/main/board-capture-renderer', () => ({
  OffscreenBoardRenderer: class {
    render(frame: { id: string }, url: string) {
      return rendering ? rendering(frame.id, url) : Promise.resolve(null)
    }
    dispose() {}
  },
}))

const { BoardSession, canvasHost } = await import('../../src/main/board-session')
const { createBoardTools } = await import('../../src/main/board-tool-workflow')
const manifest = (frames: BoardManifest['frames'] = []): BoardManifest => ({
  version: 1,
  name: 'Canvas',
  createdAt: 1,
  frames,
  sections: [],
  camera: null,
})
function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
async function until(condition: () => boolean | Promise<boolean>) {
  const caller = new Error().stack
  const deadline = Date.now() + 2000
  while (!(await condition())) {
    assert.ok(Date.now() < deadline, `Board operation did not settle:\n${caller}`)
    await new Promise((done) => setTimeout(done, 1))
  }
}
async function board(id: string, frames: BoardManifest['frames'] = [], open = true) {
  const root = join(base, id)
  await nativeFs.mkdir(join(root, 'frames'), { recursive: true })
  await nativeFs.mkdir(join(root, 'assets'))
  for (const frame of frames)
    await nativeFs.writeFile(join(root, 'frames', `${frame.id}.html`), '<h1>Saved</h1>')
  await nativeFs.writeFile(join(root, 'canvas.json'), JSON.stringify(manifest(frames)))
  const value = new BoardSession(root, id)
  openBoards.push(value)
  if (open) await value.open()
  return value
}
const persisted = async (root: string) =>
  JSON.parse(await nativeFs.readFile(join(root, 'canvas.json'), 'utf8')) as BoardManifest
const toolsFor = (value: InstanceType<typeof BoardSession>) =>
  createBoardTools(value, {
    prompt: () => null,
    open: async () => {},
    live: () => true,
    closed: new AbortController().signal,
  })
/** Runs `task` with console warnings and errors kept, not printed (the harness wants none). */
async function quietly<T>(task: (logged: string[]) => Promise<T>) {
  const logged: string[] = []
  const { warn, error } = console
  console.warn = (...args: unknown[]) => logged.push(args.map(String).join(' '))
  console.error = console.warn
  try {
    return { result: await task(logged), logged }
  } finally {
    console.warn = warn
    console.error = error
  }
}
const exists = (path: string) =>
  nativeFs.access(path).then(
    () => true,
    () => false,
  )

try {
  // Hold the allocator's actual directory read, forcing overlapping user requests.
  const simultaneous = await board('simultaneous')
  const readGate = deferred()
  frameRead = { directory: join(simultaneous.root, 'frames'), gate: readGate.promise, calls: 0 }
  const first = simultaneous.create({ name: 'Same', width: 400, height: 300, html: 'First' })
  const second = simultaneous.create({ name: 'Same', width: 400, height: 300, html: 'Second' })
  await until(() => frameRead?.calls === 1)
  await new Promise((done) => setTimeout(done, 5))
  assert.equal(frameRead.calls, 1, 'Concurrent creation must share the allocation lane')
  readGate.resolve()
  const made = await Promise.all([first, second])
  frameRead = null
  assert.deepEqual(
    made.map((frame) => frame.id),
    ['same', 'same-2'],
  )
  assert.equal(await nativeFs.readFile(simultaneous.framePath('same'), 'utf8'), 'First')
  assert.equal(await nativeFs.readFile(simultaneous.framePath('same-2'), 'utf8'), 'Second')
  assert.ok(made[1].x >= made[0].x + made[0].width)
  await simultaneous.dispose()
  assert.equal((await persisted(simultaneous.root)).frames.length, 2)

  const externalPage = await board('external-page')
  competingPage = { path: externalPage.framePath('taken'), html: 'External page' }
  const unique = await externalPage.create({
    name: 'Taken',
    width: 400,
    height: 300,
    html: 'Our page',
  })
  assert.equal(unique.id, 'taken-2')
  assert.equal(await nativeFs.readFile(externalPage.framePath('taken'), 'utf8'), 'External page')
  assert.equal(await nativeFs.readFile(externalPage.framePath('taken-2'), 'utf8'), 'Our page')
  failedPage = externalPage.framePath('failed')
  await assert.rejects(
    externalPage.create({ name: 'Failed', width: 400, height: 300 }),
    /Page write failed/,
  )
  assert.equal(
    externalPage.has('failed'),
    false,
    'A failed page write cannot leave a phantom frame',
  )
  failedPage = null
  await externalPage.dispose()

  const almostFull = Array.from({ length: MAX_FRAMES - 1 }, (_, i) => ({
    id: `frame-${i}`,
    name: 'Frame',
    x: i * 480,
    y: 0,
    width: 400,
    height: 300,
  }))
  const limited = await board('limited', almostFull)
  const finalSlot = await Promise.allSettled([
    limited.create({ name: 'Last', width: 400, height: 300 }),
    limited.create({ name: 'Last', width: 400, height: 300 }),
  ])
  assert.equal(finalSlot.filter((result) => result.status === 'fulfilled').length, 1)
  assert.equal(finalSlot.filter((result) => result.status === 'rejected').length, 1)
  assert.equal(limited.frames.length, MAX_FRAMES)
  await limited.dispose()

  // Layout and section requests accepted during an undo's file restore run after it.
  const orderedLayout = await board('ordered-layout', [
    { id: 'a', name: 'A', x: 0, y: 0, width: 400, height: 300 },
    { id: 'b', name: 'B', x: 480, y: 0, width: 400, height: 300 },
  ])
  const originalSection = await orderedLayout.addSection(['a', 'b'], 'Original')
  assert.ok(originalSection)
  await orderedLayout.remove(['a'])
  const undoGate = deferred()
  frameWrite = { path: orderedLayout.framePath('a'), gate: undoGate.promise, calls: 0 }
  const undoing = orderedLayout.undo()
  await until(() => frameWrite?.calls === 1)
  const arranging = orderedLayout.arrange([{ id: 'b', x: 999, y: 0 }])
  const sectioning = orderedLayout.addSection(['a'], 'Restored')
  const renamingSection = orderedLayout.updateSection(originalSection.id, { name: 'Renamed' })
  const removingSection = orderedLayout.removeSection(originalSection.id)
  const layoutDuringUndo = orderedLayout.frame('b')?.x
  undoGate.resolve()
  assert.equal(await undoing, true)
  await Promise.all([arranging, renamingSection, removingSection])
  const restoredSection = await sectioning
  assert.equal(layoutDuringUndo, 480, 'Layout must wait for the active file mutation')
  assert.ok(restoredSection, 'A section can refer to a frame restored by an earlier undo')
  assert.equal(orderedLayout.frame('b')?.x, 999)
  assert.equal(orderedLayout.section(originalSection.id), null)
  assert.deepEqual(orderedLayout.sections, [restoredSection])
  frameWrite = null
  await orderedLayout.dispose()
  const orderedState = await persisted(orderedLayout.root)
  assert.equal(orderedState.frames.find((frame) => frame.id === 'b')?.x, 999)
  assert.deepEqual(orderedState.sections, [restoredSection])

  // An agent edit and its undo boundary are one lane entry, even behind a user file write.
  const agentBoundary = await board('agent-boundary', [
    { id: 'b', name: 'B', x: 480, y: 0, width: 400, height: 300 },
  ])
  const pendingGate = deferred()
  frameWrite = { path: agentBoundary.framePath('pending'), gate: pendingGate.promise, calls: 0 }
  const userCreating = agentBoundary.create({ name: 'Pending', width: 400, height: 300 })
  await until(() => frameWrite?.calls === 1)
  const tools = createBoardTools(agentBoundary, {
    prompt: () => null,
    open: async () => {},
    live: () => true,
    closed: new AbortController().signal,
  })
  const agentCreating = tools.create({ name: 'Agent', width: 400, height: 300 })
  const userArranging = agentBoundary.arrange([{ id: 'b', x: 999, y: 0 }])
  pendingGate.resolve()
  await Promise.all([userCreating, agentCreating, userArranging])
  frameWrite = null
  assert.equal(agentBoundary.frame('b')?.x, 999)
  assert.equal(await agentBoundary.undo(), true)
  assert.equal(agentBoundary.frame('b')?.x, 480)
  assert.deepEqual(
    agentBoundary.frames.map((frame) => frame.id),
    ['b', 'pending', 'agent'],
    'Undoing a later user edit must preserve the preceding agent frame',
  )
  assert.equal(await agentBoundary.undo(), false, 'User undo cannot cross the agent edit')
  await agentBoundary.dispose()

  const deleted = await board('deleted')
  await deleted.create({ name: 'Gone', width: 400, height: 300 })
  writing = async () => {
    throw new Error('Removal save failed')
  }
  await assert.rejects(deleted.remove(['gone']), /Removal save failed/)
  assert.equal(await nativeFs.stat(deleted.framePath('gone')).catch(() => null), null)
  writing = null
  await deleted.save()
  await deleted.dispose()
  const restored = new BoardSession(deleted.root, 'deleted')
  openBoards.push(restored)
  await restored.open()
  assert.equal(
    restored.frames.length,
    0,
    'An unchanged retry must not resurrect a removed page on reopen',
  )
  await restored.dispose()

  const saved = await board('saved')
  const writeGate = deferred()
  const snapshots: BoardManifest[] = []
  writing = async (root, snapshot) => {
    snapshots.push(snapshot)
    if (snapshots.length === 1) await writeGate.promise
    await writeFileAtomic(join(root, 'canvas.json'), JSON.stringify(snapshot))
  }
  saved.setCamera({ x: 1, y: 1, zoom: 1 })
  const oldSave = saved.save()
  await until(() => snapshots.length === 1)
  saved.setCamera({ x: 2, y: 2, zoom: 1 })
  const latestSave = saved.save()
  assert.equal(snapshots.length, 1)
  writeGate.resolve()
  await Promise.all([oldSave, latestSave])
  assert.equal((await persisted(saved.root)).camera?.x, 2)
  assert.equal(snapshots.length, 2)
  let retries = 0
  writing = async (root, snapshot) => {
    if (++retries === 1) throw new Error('Disk failed')
    await writeFileAtomic(join(root, 'canvas.json'), JSON.stringify(snapshot))
  }
  saved.setCamera({ x: 3, y: 3, zoom: 1 })
  await assert.rejects(saved.save(), /Disk failed/)
  await saved.save()
  assert.equal(retries, 2)
  writing = null
  competingPage = null
  failedPage = null
  frameWrite = null
  assert.equal((await persisted(saved.root)).camera?.x, 3)
  const external = { ...(await persisted(saved.root)), name: 'External', camera: null }
  await nativeFs.writeFile(join(saved.root, 'canvas.json'), JSON.stringify(external))
  emitWatch(saved.root, 'canvas.json')
  await until(() => saved.name === 'External')
  await saved.save()
  assert.equal(
    (await persisted(saved.root)).camera?.x,
    3,
    'Preserved camera must be saved, not just marked written',
  )
  await nativeFs.rm(join(saved.root, 'canvas.json'))
  emitWatch(saved.root, 'canvas.json')
  await until(() =>
    nativeFs.access(join(saved.root, 'canvas.json')).then(
      () => true,
      () => false,
    ),
  )
  assert.equal((await persisted(saved.root)).name, 'External')
  // One the agent just wrote that a virus scanner still holds: taken as it is once it can be
  // read, and never written over while it can't.
  const path = join(saved.root, 'canvas.json')
  const byHand = async (name: string, reads: number) => {
    await nativeFs.writeFile(path, JSON.stringify({ ...external, name }))
    heldManifest = { path, reads }
    emitWatch(saved.root, 'canvas.json')
  }
  await byHand('Held a moment', 2)
  await until(() => saved.name === 'Held a moment')
  // The board's own save of it, with where it was looking.
  await saved.save()
  const { logged } = await quietly(async () => {
    await byHand('Held for long', 5)
    await until(() => heldManifest?.reads === 0)
    await new Promise((done) => setTimeout(done, 50))
  })
  assert.match(logged.join('\n'), /can’t read canvas.json right now/)
  assert.equal(saved.name, 'Held a moment')
  assert.equal((await persisted(saved.root)).name, 'Held for long')
  await byHand('External', 0)
  await until(() => saved.name === 'External')
  await saved.save()

  // A broken manifest (a bad hand edit, a half-written file) keeps the board, and is repaired.
  await saved.create({ name: 'Kept', width: 400, height: 300 })
  await saved.arrange([{ id: 'kept', x: 777, y: 55 }])
  await saved.save()
  const layoutBefore = JSON.stringify(saved.frames)
  await nativeFs.writeFile(join(saved.root, 'canvas.json'), '{ "frames": [ { "id": "x"')
  emitWatch(saved.root, 'canvas.json')
  await until(() =>
    nativeFs
      .readFile(join(saved.root, 'canvas.json'), 'utf8')
      .then((text) => text.startsWith('{') && text.endsWith('}')),
  )
  assert.equal(saved.name, 'External', 'A broken manifest must not reset the board')
  assert.equal(JSON.stringify(saved.frames), layoutBefore)
  assert.deepEqual((await persisted(saved.root)).frames, [
    { id: 'kept', name: 'Kept', x: 777, y: 55, width: 400, height: 300 },
  ])
  await saved.dispose()

  // A git checkout or pull that removes or adds a page changes canvas.json with it. The board hears
  // of the page first, and takes the layout git wrote rather than saving its own over it.
  const layoutAt = (id: string, x: number) => ({ id, name: id, x, y: 0, width: 400, height: 300 })
  const checkout = async (id: string, text: string | null) => {
    const value = await board(id, [layoutAt('a', 0), layoutAt('b', 480)])
    // A move of the user's own, saved before git ran
    await value.arrange([{ id: 'a', x: 5 }])
    await value.save()
    const file = join(value.root, 'canvas.json')
    await nativeFs.rm(value.framePath('b'))
    await nativeFs.writeFile(value.framePath('c'), '<h1>Theirs</h1>')
    if (text === null) await nativeFs.rm(file)
    else await nativeFs.writeFile(file, text)
    for (const changed of ['frames/b.html', 'frames/c.html', 'canvas.json'])
      emitWatch(value.root, changed)
    await until(() => value.has('c') && !value.has('b'))
    await value.dispose()
    assert.equal(value.frames.map((frame) => frame.id).join(), 'a,c')
    return { frames: value.frames, saved: await nativeFs.readFile(file, 'utf8') }
  }
  const theirs5000 = manifest([layoutAt('a', 5000), layoutAt('c', 9000)])
  const theirText = JSON.stringify(theirs5000, null, 3)
  const mineText = JSON.stringify(manifest([layoutAt('a', 5), layoutAt('b', 480)]))
  const [switched, pulled, gone, cut] = await Promise.all([
    checkout('checkout', theirText),
    checkout('conflict', `<<<<<<< HEAD\n${mineText}\n=======\n${theirText}\n>>>>>>> theirs\n`),
    checkout('checkout-gone', null),
    checkout('checkout-cut', theirText.slice(0, 90)),
  ])
  assert.equal(switched.saved, theirText, 'The layout git wrote must stay as git wrote it')
  assert.deepEqual(switched.frames, theirs5000.frames)
  // Pulled into a conflict: both sides. One whose page is gone isn't on the board, and stays.
  assert.deepEqual(JSON.parse(pulled.saved).frames, [
    layoutAt('a', 5),
    layoutAt('b', 480),
    layoutAt('c', 9000),
  ])
  // Gone or cut short, there is no layout to take: the board keeps its own.
  for (const { saved: text } of [gone, cut]) {
    const { frames } = JSON.parse(text) as BoardManifest
    assert.deepEqual(frames[0], layoutAt('a', 5))
    assert.equal(frames.map((frame) => frame.id).join(), 'a,b,c')
  }

  // One whose page can't be kept for ⌘Z isn't deleted.
  const locked = await board('locked', [layoutAt('a', 0), layoutAt('b', 480)])
  unreadablePage = locked.framePath('b')
  await assert.rejects(locked.remove(['a', 'b']), /can’t read the page of “b”.*nothing was deleted/)
  unreadablePage = null
  assert.equal(locked.frames.length, 2)
  assert.ok(await exists(locked.framePath('b')))
  await locked.dispose()

  // Of many, a few are read at a time, and each comes back with its own page. When one can't be
  // read they all stay, and no read is left going.
  const twenty = Array.from({ length: 20 }, (_, i) => `many-${i}`)
  const tried = new Set<string>()
  rendering = async (id) => tried.add(id) && null
  const many = await board(
    'many',
    twenty.map((id, i) => layoutAt(id, i * 480)),
  )
  const textsOfMany = () =>
    Promise.all(twenty.map((id) => nativeFs.readFile(many.framePath(id), 'utf8')))
  await Promise.all(twenty.map((id) => nativeFs.writeFile(many.framePath(id), `Page ${id}`)))
  const had = await textsOfMany()
  // Making their thumbnails reads them too.
  await until(() => tried.size === twenty.length && reads.now === 0)
  rendering = null
  unreadablePage = many.framePath('many-3')
  await assert.rejects(many.remove(twenty), /can’t read the page of “many-3”.*nothing was deleted/)
  assert.equal(reads.now, 0)
  unreadablePage = null
  assert.deepEqual(await textsOfMany(), had)
  reads.most = 0
  await many.remove(twenty)
  assert.ok(reads.most > 1 && reads.most <= 8, `${reads.most} files were read at once`)
  assert.deepEqual(await nativeFs.readdir(join(many.root, 'frames')), [])
  assert.equal(await many.undo(), true)
  assert.deepEqual(await textsOfMany(), had)
  await many.dispose()

  // Someone else's change that Gui hasn't looked at yet: what it does next is done to theirs too.
  const meanwhile = async (
    value: InstanceType<typeof BoardSession>,
    x: number,
    more: string[] = [],
  ) => {
    const { frames } = await persisted(value.root)
    const theirs = [layoutAt('a', x), ...frames.slice(1), ...more.map((id) => layoutAt(id, 9000))]
    for (const id of more) await nativeFs.writeFile(value.framePath(id), '<h1>Theirs</h1>')
    await nativeFs.writeFile(join(value.root, 'canvas.json'), JSON.stringify(manifest(theirs)))
  }
  const ids = (value: InstanceType<typeof BoardSession>) => value.frames.map(({ id }) => id).join()
  // Copies that can't be saved are taken off again, and nothing else is.
  const noRoom = await board('no-room', [layoutAt('a', 0), layoutAt('b', 480)])
  await meanwhile(noRoom, 5000, ['theirs'])
  writing = async () => {
    throw new Error('No room on the disk')
  }
  await assert.rejects(noRoom.duplicate(['a', 'b']), /No room on the disk/)
  writing = null
  assert.equal(ids(noRoom), 'a,b,theirs')
  assert.equal(await nativeFs.readFile(noRoom.framePath('theirs'), 'utf8'), '<h1>Theirs</h1>')
  assert.equal((await nativeFs.readdir(join(noRoom.root, 'frames'))).length, 3)
  await noRoom.dispose()
  assert.equal((await persisted(noRoom.root)).frames.length, 3)

  // A frame deleted, or taken back, right after someone else saved isn't gone for good.
  const justSaved = await board('just-saved', [layoutAt('a', 0), layoutAt('b', 480)])
  await meanwhile(justSaved, 5000)
  await justSaved.remove(['b'])
  assert.equal(ids(justSaved), 'a')
  assert.equal(await justSaved.undo(), true)
  assert.equal(await nativeFs.readFile(justSaved.framePath('b'), 'utf8'), '<h1>Saved</h1>')
  assert.deepEqual([justSaved.frame('a')?.x, justSaved.frame('b')?.x], [5000, 480])
  await meanwhile(justSaved, 6000)
  if (await justSaved.redo()) await justSaved.undo()
  assert.equal(await nativeFs.readFile(justSaved.framePath('b'), 'utf8'), '<h1>Saved</h1>')
  const mine = await justSaved.create({ name: 'Mine', width: 400, height: 300, html: 'Mine' })
  await meanwhile(justSaved, 7000)
  if (await justSaved.undo()) await justSaved.redo()
  assert.equal(await nativeFs.readFile(justSaved.framePath(mine.id), 'utf8'), 'Mine')
  assert.equal(justSaved.frame('a')?.x, 7000)
  // Where nothing is deleted it goes back all the same, with what they changed.
  await justSaved.arrange([{ id: 'b', x: 960 }])
  await justSaved.save()
  await meanwhile(justSaved, 8000)
  assert.equal(await justSaved.undo(), true)
  assert.deepEqual([justSaved.frame('a')?.x, justSaved.frame('b')?.x], [8000, 480])
  await justSaved.dispose()

  // While canvas.json can't be read, a change is saved a little later, without another one.
  const held = await board('held', [layoutAt('a', 0)])
  const heldPath = join(held.root, 'canvas.json')
  const later = await quietly(async () => {
    heldManifest = { path: heldPath, reads: 8 }
    await held.arrange([{ id: 'a', x: 777 }])
    // Nor is a frame that's there said not to be.
    await held.create({ name: 'Made then', width: 400, height: 300 })
    assert.equal((await persisted(held.root)).frames.length, 1)
    await until(async () => (await persisted(held.root)).frames.length === 2)
  })
  assert.match(later.logged.join(), /canvas\.json/)
  heldManifest = null
  assert.equal((await persisted(held.root)).frames[0]?.x, 777)
  // It tries for a while, less and less often, and again from the next change on.
  const { setTimeout: realTimeout } = globalThis
  const waits: number[] = []
  globalThis.setTimeout = ((run: () => void, ms = 0) => {
    if (ms >= 500) waits.push(ms)
    return realTimeout(run, ms >= 500 ? 0 : ms)
  }) as typeof setTimeout
  let tries = 0
  writing = async () => {
    tries++
    throw new Error('No room on the disk')
  }
  await quietly(async () => {
    for (const x of [1, 2]) {
      tries = waits.length = 0
      await held.arrange([{ id: 'a', x }])
      await until(() => tries === 8)
      await new Promise((done) => realTimeout(done, 20))
      assert.equal(tries, 8)
      assert.deepEqual(waits, [500, 1000, 2000, 4000, 8000, 16_000, 32_000])
    }
  })
  globalThis.setTimeout = realTimeout
  writing = null
  await held.dispose()
  assert.equal((await persisted(held.root)).frames[0]?.x, 2)

  // Only a page is new: a move that couldn't be saved yet stays, and is saved with it.
  const unsaved = await board('unsaved-move', [layoutAt('a', 0)])
  writing = async () => {
    throw new Error('No room on the disk')
  }
  const full = await quietly(async (logged) => {
    await unsaved.arrange([{ id: 'a', x: 777 }])
    await until(() => logged.length > 0)
  })
  assert.match(full.logged.join(), /No room on the disk/)
  writing = null
  await nativeFs.writeFile(unsaved.framePath('b'), '<h1>New</h1>')
  emitWatch(unsaved.root, 'frames/b.html')
  await until(async () => (await persisted(unsaved.root)).frames.length === 2)
  assert.equal((await persisted(unsaved.root)).frames[0]?.x, 777)
  await unsaved.dispose()

  // Someone else rewriting a page (the agent, by hand) ends what ⌘Z can undo on the board, so
  // undoing the frame's creation can't delete what they wrote. The board's own writes don't.
  const outside = await board('outside')
  await outside.create({ name: 'Mine', width: 400, height: 300 })
  emitWatch(outside.root, 'frames/mine.html')
  await new Promise((done) => setTimeout(done, 400))
  assert.equal(outside.state().canUndo, true, "The board's own page write keeps undo")
  await nativeFs.writeFile(outside.framePath('mine'), '<h1>The agent wrote this</h1>')
  emitWatch(outside.root, 'frames/mine.html')
  await until(() => !outside.state().canUndo)
  assert.equal(await outside.undo(), false)
  assert.equal(
    await nativeFs.readFile(outside.framePath('mine'), 'utf8'),
    '<h1>The agent wrote this</h1>',
  )

  // Undoing a resize renders the frame again at the size it gets back.
  const captures = (outside as unknown as { captures: { thumbnail(id: string): Promise<void> } })
    .captures
  const thumbnail = captures.thumbnail.bind(captures)
  const rendered: string[] = []
  captures.thumbnail = (id) => {
    rendered.push(id)
    return thumbnail(id)
  }
  await outside.arrange([{ id: 'mine', width: 900, height: 900 }])
  rendered.length = 0
  assert.equal(await outside.undo(), true)
  assert.equal(outside.frame('mine')?.width, 400)
  assert.deepEqual(rendered, ['mine'], 'An undone resize needs a new thumbnail')

  // A canvas tool call that arrives after the canvas closed changes nothing.
  let live = true
  const late = createBoardTools(outside, {
    prompt: () => null,
    open: async () => {},
    live: () => live,
    closed: new AbortController().signal,
  })
  live = false
  assert.throws(() => late.list(), /The canvas closed/)
  assert.throws(() => late.create({ name: 'Late', width: 400, height: 300 }), /The canvas closed/)
  assert.deepEqual(
    outside.frames.map((frame) => frame.id),
    ['mine'],
  )
  await outside.dispose()

  const closing = await board('closing')
  const closeGate = deferred()
  frameRead = { directory: join(closing.root, 'frames'), gate: closeGate.promise, calls: 0 }
  const creating = closing.create({ name: 'Pending', width: 400, height: 300 })
  await until(() => frameRead?.calls === 1)
  const completion = closing.dispose()
  assert.equal(closing.dispose(), completion)
  await assert.rejects(closing.create({ name: 'Late', width: 400, height: 300 }), /Canvas closed/)
  closeGate.resolve()
  await creating
  await completion
  frameRead = null
  assert.deepEqual(
    (await persisted(closing.root)).frames.map((frame) => frame.id),
    ['pending'],
  )
  await assert.rejects(fetch(closing.frameUrl('pending')))

  // A canvas's pages are served on its own host only, never as 127.0.0.1 or localhost, so
  // frames in the preview share no cookies with the user's apps there (cookies ignore ports).
  const served = await board('served', [
    { id: 'page', name: 'Page', x: 0, y: 0, width: 400, height: 300 },
  ])
  const page = new URL(served.frameUrl('page'))
  assert.equal(page.hostname, 'served.localhost')
  assert.equal(served.frameAt(page.href), 'page')
  const asHost = async (host: string) => {
    return new Promise<number>((done, fail) => {
      const req = request(
        { host: '127.0.0.1', port: page.port, path: page.pathname, headers: { host } },
        (res) => {
          res.resume()
          done(res.statusCode ?? 0)
        },
      )
      req.on('error', fail)
      req.end()
    })
  }
  assert.equal(await asHost(page.host), 200)
  assert.equal(await asHost(`127.0.0.1:${page.port}`), 404)
  assert.equal(await asHost(`localhost:${page.port}`), 404)
  assert.equal(
    served.frameAt(`http://127.0.0.1:${page.port}${page.pathname}`),
    null,
    'A frame address on 127.0.0.1 is not the canvas’s',
  )
  await served.dispose()

  // A shared file that changes has only the pages that asked the server for it captured again,
  // and a frame Gui makes is captured once, though the watcher tells of its page too.
  const get = (url: string) =>
    new Promise<number>((done, fail) => {
      const { host, port, pathname } = new URL(url)
      const headers = { host, 'sec-fetch-dest': 'image' }
      request({ host: '127.0.0.1', port, path: pathname, headers }, (res) => {
        res.resume()
        done(res.statusCode ?? 0)
      })
        .on('error', fail)
        .end()
    })
  const jpeg = {
    getSize: () => ({ width: 400, height: 300 }),
    toJPEG: () => Buffer.from('jpeg'),
    resize: () => jpeg,
  }
  const asks: Record<string, string> = { spaced: 'my%20hero.svg', back: 'icons%5Ca.svg' }
  const captured: string[] = []
  rendering = async (id, url) => {
    captured.push(id)
    if (asks[id]) await get(url.replace(/frames\/.*$/, `assets/${asks[id]}`))
    return jpeg
  }
  const sharing = await board(
    'sharing',
    ['spaced', 'back', 'none'].map((id, i) => ({
      id,
      name: id,
      x: i * 500,
      y: 0,
      width: 400,
      height: 300,
    })),
  )
  const idle = async () => {
    const { captures, timers, mutations } = sharing as unknown as {
      captures: { jobs: Set<unknown> }
      timers: Map<string, unknown>
      mutations: { run: (operation: () => Promise<void>) => Promise<void> }
    }
    for (let still = 0; still < 10; still++) {
      await new Promise((done) => setTimeout(done, 2))
      // A change being looked at has no timer any more and no capture yet.
      await mutations.run(async () => {})
      if (captures.jobs.size || timers.size) still = 0
    }
    return captured.splice(0).sort()
  }
  const told: string[] = []
  sharing.on('frameChanged', (id) => told.push(id))
  assert.deepEqual(await idle(), ['back', 'none', 'spaced'])
  sharing.setOpen('none')
  const put = async (path: string) => {
    await nativeFs.writeFile(join(sharing.root, path), path)
    emitWatch(sharing.root, path)
  }
  await put('.DS_Store')
  assert.deepEqual(await idle(), [])
  assert.equal(told.length, 0)
  await put('assets/attached.jpg')
  assert.deepEqual(await idle(), [])
  assert.ok(told.includes('none'), 'The open page may use more than its thumbnail did')
  await put('assets/my hero.svg')
  assert.deepEqual(await idle(), ['spaced'])
  await nativeFs.mkdir(join(sharing.root, 'assets', 'icons'))
  await put('assets/icons/a.svg')
  assert.deepEqual(await idle(), ['back'])
  await sharing.create({ name: 'Made', width: 400, height: 300 })
  emitWatch(sharing.root, 'frames/made.html')
  assert.deepEqual(await idle(), ['made'])
  await sharing.dispose()
  rendering = null

  // A canvas in a folder of the user's (inside a repo, beside its .git) is served only from
  // that folder: its pages and assets, never its manifest, nothing hidden, nothing userRepo it,
  // links out of it included.
  const userRepo = await nativeFs.realpath(
    await nativeFs.mkdtemp(join(tmpdir(), 'gui-canvas-repo-')),
  )
  const repoCanvas = join(userRepo, 'design', 'landing')
  await nativeFs.mkdir(join(repoCanvas, 'frames'), { recursive: true })
  await nativeFs.mkdir(join(repoCanvas, 'assets'))
  await nativeFs.mkdir(join(userRepo, '.git'))
  await nativeFs.mkdir(join(repoCanvas, '.git'))
  await nativeFs.writeFile(join(userRepo, '.git', 'config'), '[core]')
  await nativeFs.writeFile(join(repoCanvas, '.git', 'config'), '[core]')
  await nativeFs.writeFile(join(repoCanvas, '.env'), 'SECRET=1')
  await nativeFs.writeFile(join(userRepo, 'secret.txt'), 'secret')
  await nativeFs.writeFile(join(repoCanvas, 'frames', 'page.html'), '<h1>Saved</h1>')
  await nativeFs.writeFile(join(repoCanvas, 'assets', 'logo.svg'), '<svg/>')
  await linkDir(userRepo, join(repoCanvas, 'assets', 'escape'))
  if (CAN_SYMLINK_FILES) {
    await nativeFs.symlink(join(userRepo, 'secret.txt'), join(repoCanvas, 'assets', 'out.svg'))
    await nativeFs.symlink(join(repoCanvas, 'canvas.json'), join(repoCanvas, 'assets', 'm.json'))
    await nativeFs.symlink(join(repoCanvas, '.env'), join(repoCanvas, 'assets', 'env-link.txt'))
    await nativeFs.symlink(
      join(repoCanvas, '.git', 'config'),
      join(repoCanvas, 'assets', 'git-link.txt'),
    )
  }
  await nativeFs.writeFile(
    join(repoCanvas, 'canvas.json'),
    JSON.stringify(manifest([{ id: 'page', name: 'Page', x: 0, y: 0, width: 400, height: 300 }])),
  )
  const views = join(base, 'views', 'repo.json')
  const inRepo = new BoardSession(repoCanvas, 'abcdefabcdef', { view: views })
  openBoards.push(inRepo)
  await inRepo.open()
  const at = new URL(inRepo.frameUrl('page'))
  const status = (path: string) =>
    new Promise<number>((done, fail) => {
      const req = request(
        { host: '127.0.0.1', port: at.port, path, headers: { host: at.host } },
        (res) => {
          res.resume()
          done(res.statusCode ?? 0)
        },
      )
      req.on('error', fail)
      req.end()
    })
  const token = at.pathname.split('/')[1]
  assert.equal(await status(at.pathname), 200)
  assert.equal(await status(`/${token}/assets/logo.svg`), 200)
  assert.equal(await status(`/${token}/%ZZ`), 400, 'malformed percent-encoding must return 400')
  for (const path of [
    'canvas.json',
    'CANVAS.JSON',
    'assets/escape/secret.txt',
    ...(CAN_SYMLINK_FILES
      ? ['assets/m.json', 'assets/out.svg', 'assets/env-link.txt', 'assets/git-link.txt']
      : []),
    '.git/config',
    '%2egit/config',
    '.env',
    'frames/../../../secret.txt',
    '..%2f..%2f..%2fsecret.txt',
    '%2e%2e/%2e%2e/.git/config',
  ])
    assert.equal(await status(`/${token}/${path}`), 404, `${path} must not be served`)
  // Where its board was looking is the user's own: kept in Gui's data, not the shared folder.
  inRepo.setCamera({ x: 7, y: 8, zoom: 1 })
  assert.deepEqual(inRepo.state().camera, { x: 7, y: 8, zoom: 1 })
  await inRepo.dispose()
  assert.equal((await persisted(repoCanvas)).camera ?? null, null)
  assert.deepEqual(JSON.parse(await nativeFs.readFile(views, 'utf8')), { x: 7, y: 8, zoom: 1 })
  const reopened = new BoardSession(repoCanvas, 'abcdefabcdef', { view: views })
  openBoards.push(reopened)
  await reopened.open()
  assert.deepEqual(reopened.state().camera, { x: 7, y: 8, zoom: 1 })
  await reopened.dispose()
  await nativeFs.rm(userRepo, { recursive: true, force: true })

  assert.equal(canvasHost('0123456789ab'), '0123456789ab.localhost')
  assert.match(canvasHost('Not A Label!'), /^[0-9a-f]{16}\.localhost$/)

  const opening = await board('opening', [], false)
  const openGate = deferred()
  manifestRead = { root: opening.root, gate: openGate.promise }
  const opened = opening.open()
  const disposed = opening.dispose()
  openGate.resolve()
  await Promise.all([opened, disposed])
  manifestRead = null
  assert.equal(
    opening.origin,
    'http://opening.localhost:0',
    'Closing an opening board must not leave a late server',
  )
  // A canvas.json that can't be read at open is set aside, not replaced; the board is rebuilt
  // from its pages.
  const brokenOpen = await board(
    'broken-open',
    [{ id: 'kept', name: 'Kept', x: 900, y: 40, width: 400, height: 300 }],
    false,
  )
  await nativeFs.writeFile(join(brokenOpen.root, 'canvas.json'), '{ "frames": [ { "id": "ke')
  const brokenOpening = await quietly(() => brokenOpen.open())
  assert.ok(brokenOpening.logged.some((line) => line.includes('broken-')))
  assert.deepEqual(
    brokenOpen.frames.map((frame) => frame.id),
    ['kept'],
  )
  const asides = (await nativeFs.readdir(brokenOpen.root)).filter((file) =>
    file.startsWith('canvas.json.broken-'),
  )
  assert.equal(asides.length, 1)
  assert.equal(
    await nativeFs.readFile(join(brokenOpen.root, asides[0]), 'utf8'),
    '{ "frames": [ { "id": "ke',
  )
  await brokenOpen.dispose()

  // A manifest broken just before closing is repaired by the last save, not left broken.
  const brokenClose = await board('broken-close', [
    { id: 'a', name: 'A', x: 0, y: 0, width: 400, height: 300 },
  ])
  await brokenClose.arrange([{ id: 'a', x: 321, y: 0 }])
  await brokenClose.save()
  await nativeFs.writeFile(join(brokenClose.root, 'canvas.json'), '{ broken')
  emitWatch(brokenClose.root, 'canvas.json')
  await brokenClose.dispose()
  assert.equal((await persisted(brokenClose.root)).frames[0]?.x, 321)

  // One that can't be read just then may well be good, so neither opening nor closing writes over
  // what someone else put there.
  const heldClose = await board('held-close', [], false)
  const heldFile = join(heldClose.root, 'canvas.json')
  heldManifest = { path: heldFile, skip: 1, reads: 5 }
  const asTheyWroteIt = JSON.stringify({ ...manifest(), camera: undefined }, null, 7)
  await nativeFs.writeFile(heldFile, asTheyWroteIt)
  await heldClose.open()
  assert.equal(heldManifest.reads, 0)
  assert.equal(await nativeFs.readFile(heldFile, 'utf8'), asTheyWroteIt)
  const renamed = JSON.stringify({ ...manifest(), name: 'Theirs' })
  await nativeFs.writeFile(heldFile, renamed)
  heldManifest = { path: heldFile, reads: 5 }
  await heldClose.dispose()
  assert.equal(heldManifest.reads, 0)
  assert.equal(await nativeFs.readFile(heldFile, 'utf8'), renamed)
  heldManifest = null

  // Sections are set exactly as asked or not at all.
  const sectioned = await board('sectioned', [
    { id: 'a', name: 'A', x: 0, y: 0, width: 400, height: 300 },
    { id: 'b', name: 'B', x: 480, y: 0, width: 400, height: 300 },
  ])
  const sectionTools = toolsFor(sectioned)
  const one = await sectioned.addSection(['a', 'b'], 'One')
  assert.ok(one)
  await assert.rejects(
    sectionTools.updateSection(one.id, { frames: ['a', 'missing', 'gone'] }),
    /no frame missing, gone/,
  )
  await assert.rejects(
    sectionTools.updateSection(one.id, { frames: [] }),
    /canvas_section with action delete/,
  )
  assert.deepEqual(sectioned.section(one.id)?.frames, ['a', 'b'])
  assert.match(await sectionTools.updateSection(one.id, { frames: ['b'] }), /: b\./)

  // A blank name is refused, not reported as a rename.
  await assert.rejects(sectionTools.rename('a', '   '), /can't be blank/)
  assert.equal(sectioned.frame('a')?.name, 'A')

  // Pages that can't be frames are named in the listing, with what to rename them to.
  await nativeFs.writeFile(join(sectioned.root, 'frames', 'My Page.html'), '<h1>Page</h1>')
  await nativeFs.writeFile(join(sectioned.root, 'frames', 'Hero.html'), '<h1>Page</h1>')
  await nativeFs.writeFile(join(sectioned.root, 'frames', 'hero!.html'), '<h1>Page</h1>')
  const listing = await sectionTools.list()
  assert.match(listing, /frames\/My Page\.html → frames\/my-page\.html/)
  assert.match(listing, /frames\/Hero\.html → frames\/hero\.html/)
  assert.match(listing, /frames\/hero!\.html → frames\/hero-2\.html/)

  // A frames folder that can't be read keeps the board as it is.
  unreadableFrames = join(sectioned.root, 'frames')
  const unreadable = await quietly(async () => {
    emitWatch(sectioned.root, 'frames')
    await new Promise((done) => setTimeout(done, 400))
  })
  unreadableFrames = null
  assert.ok(unreadable.logged.length > 0)
  assert.deepEqual(
    sectioned.frames.map((frame) => frame.id),
    ['a', 'b'],
  )
  assert.equal((await persisted(sectioned.root)).frames.length, 2)
  await sectioned.dispose()

  // Duplicating past the limit makes nothing; a copy that fails takes back the others.
  const nearFull = await board(
    'near-full',
    Array.from({ length: MAX_FRAMES - 2 }, (_, i) => ({
      id: `frame-${i}`,
      name: 'Frame',
      x: i * 480,
      y: 0,
      width: 400,
      height: 300,
    })),
  )
  await nearFull.arrange([{ id: 'frame-0', x: -999, y: 0 }])
  await assert.rejects(nearFull.duplicate(['frame-0', 'frame-1', 'frame-2']), /room for 2 more/)
  assert.equal(nearFull.frames.length, MAX_FRAMES - 2)
  failedPage = nearFull.framePath('frame-copy-2')
  await assert.rejects(nearFull.duplicate(['frame-0', 'frame-1']), /Page write failed/)
  failedPage = null
  assert.equal(nearFull.frames.length, MAX_FRAMES - 2)
  assert.equal(await exists(nearFull.framePath('frame-copy')), false)
  assert.equal((await persisted(nearFull.root)).frames.length, MAX_FRAMES - 2)
  assert.equal(await nearFull.undo(), true, 'The failed copy leaves no undo step of its own')
  assert.equal(nearFull.frame('frame-0')?.x, 0)
  assert.equal(await nearFull.undo(), false)

  // Many are copied without as many files open; when one can't be read, none are, and it's said.
  const everyId = nearFull.frames.map((frame) => frame.id)
  await until(() => reads.now === 0)
  reads.most = 0
  assert.equal((await nearFull.copyable(everyId)).length, everyId.length)
  assert.ok(reads.most <= 16, `${reads.most} files were read at once`)
  unreadablePage = nearFull.framePath('frame-1')
  await assert.rejects(nearFull.copyable(everyId), /can’t read the page of “Frame”/)
  await assert.rejects(nearFull.duplicate(['frame-0', 'frame-1']), /can’t read the page of “Frame”/)
  unreadablePage = null
  assert.equal(nearFull.frames.length, MAX_FRAMES - 2, 'Nor is there a starter page in its place')
  await nearFull.dispose()

  // Undo never deletes or overwrites a page someone else wrote before the watcher settled.
  const racing = await board('racing')
  await racing.create({ name: 'Mine', width: 400, height: 300 })
  await nativeFs.writeFile(racing.framePath('mine'), 'The agent wrote this')
  assert.equal(await racing.undo(), false)
  assert.equal(racing.state().canUndo, false)
  assert.ok(racing.has('mine'))
  assert.equal(await nativeFs.readFile(racing.framePath('mine'), 'utf8'), 'The agent wrote this')
  await racing.create({ name: 'Other', width: 400, height: 300 })
  await racing.remove(['other'])
  await nativeFs.writeFile(racing.framePath('other'), 'Also the agent')
  assert.equal(await racing.undo(), false)
  assert.equal(await nativeFs.readFile(racing.framePath('other'), 'utf8'), 'Also the agent')

  // A frame undone off the board takes its thumbnail with it.
  const thumb = join(base, 'thumbs', 'racing', 'third.jpg')
  await racing.create({ name: 'Third', width: 400, height: 300 })
  await nativeFs.mkdir(join(base, 'thumbs', 'racing'), { recursive: true })
  await nativeFs.writeFile(thumb, 'jpeg')
  assert.equal(await racing.undo(), true)
  assert.equal(racing.has('third'), false)
  assert.equal(await exists(thumb), false)
  await racing.dispose()

  // A page the agent writes straight into frames/ lands clear of a section and its padding,
  // not a frame's gap from the section's last frame (which is inside the padding).
  const besideSection = await board('beside-section', [
    { id: 'a', name: 'A', x: 0, y: 0, width: 400, height: 300 },
  ])
  await besideSection.addSection(['a'], 'Hero')
  await nativeFs.writeFile(besideSection.framePath('loose'), '<h1>Loose</h1>')
  emitWatch(besideSection.root, 'frames/loose.html')
  await until(() => besideSection.has('loose'))
  const hero = besideSection.sections[0]
  const area = hero && sectionBounds(hero, besideSection.frames)
  assert.ok(area)
  assert.ok(
    (besideSection.frame('loose')?.x ?? 0) >= area.x + area.width + FRAME_GAP,
    'The new frame keeps out of the section',
  )
  await besideSection.dispose()

  // Many frames at once are one step, and what someone else saved while they were made is none of
  // it. ⌘Z doesn't go past that on its own, but does once a message is undone. Nor is it part of the
  // step when one of the last can't be made, and none are.
  const size = { x: 0, y: 0, width: 400, height: 300 }
  const sixty = Array.from({ length: 60 }, (_, i) => `made-${i}`)
  const pages = sixty.map((id) => ({ id, name: id, html: id, ...size }))
  for (const fails of [false, true]) {
    const pasting = await board(`pasting-${fails}`, [{ id: 'a', name: 'A', ...size }])
    await pasting.arrange([{ id: 'a', x: 5 }])
    writing = async (root, { frames, ...rest }) => {
      if (frames.length < 25) return
      writing = null
      const theirs = [{ ...frames[0], name: 'Theirs' }, ...frames.slice(1)]
      const text = JSON.stringify({ ...rest, frames: theirs })
      await nativeFs.writeFile(join(root, 'canvas.json'), text)
    }
    failedPage = fails ? pasting.framePath('made-55') : null
    const pasted = pasting.paste({ version: 1, canvas: 'another', frames: pages }, null)
    if (fails) await assert.rejects(pasted, /Page write failed/)
    else await pasted
    failedPage = null
    assert.equal(pasting.frames.length, fails ? 1 : 61)
    assert.equal(pasting.state().canUndo, false)
    assert.equal(await pasting.undo(), false)
    await pasting.relayout((now) => now)
    // Of the one that failed nothing is left to take back.
    assert.equal(await pasting.undo(), fails ? null : true)
    assert.deepEqual(pasting.frames, [{ id: 'a', name: 'Theirs', ...size, x: 5 }])
    assert.equal(await pasting.undo(), true)
    assert.deepEqual(pasting.frames, [{ id: 'a', name: 'Theirs', ...size }])
    await pasting.dispose()
  }

  // A layout that comes back with a message is shown and saved at once; not a frame without a page.
  const back = await board('back', [{ id: 'a', name: 'A', ...size }])
  let shown = 0
  back.on('change', () => shown++)
  const named = { id: 'a', name: 'Named', ...size }
  await back.relayout((now) => ({ ...now, frames: [named, { ...named, id: 'gone' }] }))
  assert.ok(shown)
  assert.deepEqual(back.frames, [named])
  assert.equal((await persisted(back.root)).frames[0]?.name, 'Named')
  // One whose page the user deleted, and someone else has on the canvas again, has it back too.
  await back.remove(['a'])
  await nativeFs.writeFile(join(back.root, 'canvas.json'), JSON.stringify(manifest([named])))
  await back.relayout((now) => now)
  assert.deepEqual(back.frames, [])
  assert.equal(await back.undo(), true)
  assert.deepEqual(back.frames, [named])
  // While the canvas's folder is elsewhere nothing is put in its place, and ⌘Z works once it's back.
  await back.remove(['a'])
  await nativeFs.rename(back.root, `${back.root}-moved`)
  await assert.rejects(back.undo(), { code: 'ENOENT' })
  assert.equal(await exists(back.root), false)
  await nativeFs.rename(`${back.root}-moved`, back.root)
  assert.equal(await back.undo(), true)
  assert.deepEqual(back.frames, [named])
  assert.equal(await exists(back.framePath('a')), true)
  await back.dispose()

  // Someone else's page isn't what ⌘Z took, nor is one of a message ⇧⌘Z is still putting back.
  const rest = await board('rest', [{ id: 'a', name: 'A', ...size }])
  for (const name of ['Mine', 'Precious']) await rest.create({ name, ...size })
  const both = rest.frames
  assert.equal(await rest.undo(), true)
  await nativeFs.writeFile(rest.framePath('mine'), 'Theirs')
  emitWatch(rest.root, 'frames/mine.html')
  await until(() => !rest.state().canUndo)
  await rest.relayout((now) => now)
  assert.equal(await rest.redo(), true)
  assert.deepEqual(rest.frames, both)
  assert.equal(await nativeFs.readFile(rest.framePath('mine'), 'utf8'), 'Theirs')
  await rest.dispose()

  // ⇧⌘Z puts back what ⌘Z took back: moves, deletes (their pages too) and new frames; any new
  // change, the user's or the agent's, ends it.
  const redoing = await board('redoing')
  await redoing.create({ name: 'Mine', width: 400, height: 300, html: '<h1>Mine</h1>' })
  const placed = redoing.frame('mine')
  await redoing.arrange([{ id: 'mine', x: 2000 }])
  assert.equal(redoing.state().canRedo, false)
  assert.equal(await redoing.undo(), true)
  assert.equal(redoing.frame('mine')?.x, placed?.x)
  assert.equal(redoing.state().canRedo, true)
  assert.equal(await redoing.redo(), true)
  assert.equal(redoing.frame('mine')?.x, 2000)
  assert.equal(redoing.state().canRedo, false)
  assert.equal(await redoing.redo(), false)
  await redoing.remove(['mine'])
  assert.equal(await redoing.undo(), true)
  assert.equal(await nativeFs.readFile(redoing.framePath('mine'), 'utf8'), '<h1>Mine</h1>')
  assert.equal(await redoing.redo(), true)
  assert.equal(redoing.has('mine'), false)
  assert.equal(await exists(redoing.framePath('mine')), false)
  // Undo all the way back to an empty board, and redo the frame's creation with its page.
  assert.equal(await redoing.undo(), true)
  assert.equal(await redoing.undo(), true)
  assert.equal(await redoing.undo(), true)
  assert.equal(redoing.has('mine'), false)
  assert.equal(await redoing.redo(), true)
  assert.equal(await nativeFs.readFile(redoing.framePath('mine'), 'utf8'), '<h1>Mine</h1>')
  // A new change of the user's ends what could be redone...
  assert.equal(redoing.state().canRedo, true)
  await redoing.rename('mine', 'Renamed')
  assert.equal(redoing.state().canRedo, false)
  // ...and so does the agent's.
  assert.equal(await redoing.undo(), true)
  assert.equal(redoing.state().canRedo, true)
  await redoing.arrange([{ id: 'mine', x: 5 }], false, false)
  assert.equal(redoing.state().canRedo, false)
  assert.equal(redoing.state().canUndo, false)
  await redoing.dispose()

  // Frames pasted from another canvas: laid out as they were copied, right of what's there,
  // with the shared files their pages use (never over this canvas's own), as one undo step.
  const source = await board('paste-source')
  const heroPage = '<img src="../assets/logo.png"><img src="../assets/brand/mark%20one.svg">'
  await source.create({ name: 'Hero', width: 400, height: 300, at: { x: 0, y: 0 }, html: heroPage })
  await source.create({ name: 'Footer', width: 400, height: 200, at: { x: 0, y: 400 } })
  await nativeFs.writeFile(join(source.root, 'assets', 'logo.png'), 'logo')
  await nativeFs.mkdir(join(source.root, 'assets', 'brand'))
  await nativeFs.writeFile(join(source.root, 'assets', 'brand', 'mark one.svg'), 'mark')
  const copied = {
    version: 1 as const,
    canvas: source.id,
    frames: await source.copyable(['hero', 'footer', 'missing']),
  }
  assert.deepEqual(
    copied.frames.map(({ id, x, y, html }) => [id, x, y, html.length > 0]),
    [
      ['hero', 0, 0, true],
      ['footer', 0, 400, true],
    ],
  )
  const target = await board('paste-target', [
    { id: 'own', name: 'Own', x: 0, y: 0, width: 400, height: 300 },
  ])
  await nativeFs.writeFile(join(target.root, 'assets', 'logo.png'), 'theirs')
  const pasted = await target.paste(copied, join(source.root, 'assets'))
  assert.deepEqual(
    pasted.map(({ name, x, y }) => [name, x, y]),
    [
      ['Hero', 400 + FRAME_GAP, 0],
      ['Footer', 400 + FRAME_GAP, 400],
    ],
  )
  assert.equal(await nativeFs.readFile(target.framePath(pasted[0].id), 'utf8'), heroPage)
  assert.equal(await nativeFs.readFile(join(target.root, 'assets', 'logo.png'), 'utf8'), 'theirs')
  assert.equal(
    await nativeFs.readFile(join(target.root, 'assets', 'brand', 'mark one.svg'), 'utf8'),
    'mark',
  )
  assert.deepEqual(
    target.selected,
    pasted.map((frame) => frame.id),
  )
  assert.equal(await target.undo(), true)
  assert.deepEqual(
    target.frames.map((frame) => frame.id),
    ['own'],
  )
  assert.equal(await target.undo(), false, 'The paste was one undo step')
  await target.dispose()

  // Pasted on the canvas they were copied from: beside the originals.
  const again = await source.paste(copied, null)
  assert.deepEqual(
    again.map(({ x, y }) => [x, y]),
    [
      [400 + FRAME_GAP, 0],
      [400 + FRAME_GAP, 400],
    ],
  )
  assert.ok(again.every((frame) => !['hero', 'footer'].includes(frame.id)))
  await source.dispose()

  // A canvas from someone else can come with links in it. Where its frames folder leads out of
  // it, nothing there is the canvas's to change: not by adding, deleting, undoing or pasting.
  const theirFolder = join(base, 'their-site')
  await nativeFs.mkdir(theirFolder)
  await nativeFs.writeFile(join(theirFolder, 'index.html'), 'their only copy')
  const theirs = async () =>
    Object.fromEntries(
      await Promise.all(
        (await nativeFs.readdir(theirFolder))
          .sort()
          .map(async (file) => [file, await nativeFs.readFile(join(theirFolder, file), 'utf8')]),
      ),
    )
  const index = { id: 'index', name: 'Home', x: 0, y: 0, width: 400, height: 300 }
  const linkedOut = await board('linked-out', [index], false)
  await nativeFs.rm(join(linkedOut.root, 'frames'), { recursive: true })
  await linkDir('../their-site', join(linkedOut.root, 'frames'))
  await linkedOut.open()
  const leadsOut = /frames folder is a link that leads out of the canvas/
  await assert.rejects(linkedOut.create({ name: 'New', width: 400, height: 300 }), leadsOut)
  await assert.rejects(linkedOut.remove(['index']), leadsOut)
  const unread = /can’t read the page of “[^”]+”, so nothing was copied/
  await assert.rejects(linkedOut.duplicate(['index']), unread)
  await assert.rejects(linkedOut.paste(copied, null), leadsOut)
  await assert.rejects(linkedOut.ownPage('index'), /leads out of the canvas/)
  await assert.rejects(linkedOut.copyable(['index']), unread)
  assert.deepEqual(await linkedOut.ignoredPages(), [])
  assert.deepEqual(
    linkedOut.frames.map((frame) => frame.id),
    ['index'],
    'The board keeps its layout',
  )
  assert.deepEqual(await theirs(), { 'index.html': 'their only copy' })
  await linkedOut.dispose()

  // Nor does pasting bring files along from where another canvas's assets folder leads.
  await nativeFs.rm(join(linkedOut.root, 'assets'), { recursive: true })
  await linkDir('../their-site', join(linkedOut.root, 'assets'))
  const from = {
    ...copied,
    frames: [{ ...copied.frames[0], html: '<a href="../assets/index.html">' }],
  }
  const receiving = await board('receiving')
  await receiving.paste(from, join(linkedOut.root, 'assets'))
  assert.equal(receiving.frames.length, 1)
  assert.deepEqual(await nativeFs.readdir(join(receiving.root, 'assets')), [])
  await receiving.dispose()

  // The same once the folder is swapped for a link while the canvas is open.
  const swapped = await board('swapped')
  await swapped.create({ name: 'Index', width: 400, height: 300, html: 'their only copy' })
  await swapped.create({ name: 'Gone', width: 400, height: 300, html: 'Gone' })
  await swapped.remove(['gone'])
  await nativeFs.rename(join(swapped.root, 'frames'), join(swapped.root, 'mine'))
  await linkDir('../their-site', join(swapped.root, 'frames'))
  assert.equal(await swapped.undo(), false, 'Undo writes nothing back through the link')
  assert.deepEqual(await theirs(), { 'index.html': 'their only copy' })
  await swapped.dispose()
  const swappedLater = await board('swapped-later')
  await swappedLater.create({ name: 'Index', width: 400, height: 300, html: 'their only copy' })
  assert.equal(await swappedLater.undo(), true)
  await nativeFs.rename(join(swappedLater.root, 'frames'), join(swappedLater.root, 'mine'))
  await linkDir('../their-site', join(swappedLater.root, 'frames'))
  assert.equal(await swappedLater.redo(), null, 'Nor does redo')
  assert.deepEqual(await theirs(), { 'index.html': 'their only copy' })
  await swappedLater.dispose()

  // A frames folder linked to one inside the canvas, and a canvas behind a link, work as any.
  const linkedIn = await board('linked-in')
  await nativeFs.rename(join(linkedIn.root, 'frames'), join(linkedIn.root, 'pages'))
  await linkDir('pages', join(linkedIn.root, 'frames'))
  await linkDir('linked-in', join(base, 'behind-a-link'))
  for (const root of [linkedIn.root, join(base, 'behind-a-link')]) {
    const inside = new BoardSession(root, 'linked-in')
    openBoards.push(inside)
    await inside.open()
    await inside.create({ name: 'Kept', width: 400, height: 300, html: 'Kept' })
    assert.equal(await nativeFs.readFile(join(linkedIn.root, 'pages', 'kept.html'), 'utf8'), 'Kept')
    await inside.remove(['kept'])
    assert.equal(await inside.undo(), true)
    assert.equal(await nativeFs.readFile(await inside.ownPage('kept'), 'utf8'), 'Kept')
    await inside.remove(['kept'])
    await inside.dispose()
  }
  await linkedIn.dispose()

  // One page, or the canvas's own file, that is a link: what it leads to is neither read into
  // another frame nor written over.
  if (CAN_SYMLINK_FILES) {
    const page = await board('linked-page')
    await nativeFs.symlink('../../their-site/index.html', join(page.root, 'frames', 'index.html'))
    emitWatch(page.root, 'frames/index.html')
    await until(() => page.has('index'))
    await assert.rejects(page.copyable(['index']), unread)
    await assert.rejects(page.duplicate(['index']), unread)
    await page.remove(['index'])
    assert.equal(await exists(page.framePath('index')), false)
    // A link put where an undo writes a deleted page back, to a file that isn't there yet
    await page.create({ name: 'Back', width: 400, height: 300, html: 'Back' })
    await page.remove(['back'])
    await nativeFs.symlink('../../their-site/new.html', page.framePath('back'))
    assert.equal(await page.undo(), true)
    assert.equal(await nativeFs.readFile(await page.ownPage('back'), 'utf8'), 'Back')
    await page.dispose()

    const manifestLink = await board('linked-manifest', [index], false)
    const elsewhere = join(theirFolder, 'canvas.json')
    await nativeFs.rename(join(manifestLink.root, 'canvas.json'), elsewhere)
    const before = await nativeFs.readFile(elsewhere, 'utf8')
    await nativeFs.symlink('../their-site/canvas.json', join(manifestLink.root, 'canvas.json'))
    await manifestLink.open()
    await manifestLink.arrange([{ id: 'index', x: 777, y: 0 }])
    await manifestLink.dispose()
    assert.equal(await nativeFs.readFile(elsewhere, 'utf8'), before)
    assert.equal((await persisted(manifestLink.root)).frames[0]?.x, 777)
    await nativeFs.rm(elsewhere)
    assert.deepEqual(await theirs(), { 'index.html': 'their only copy' })
  }

  console.log(
    'BoardSession allocation, limits, save ordering/retry, external files, and close/open passed.',
  )
} finally {
  frameRead = null
  manifestRead = null
  writing = null
  competingPage = null
  failedPage = null
  unreadableFrames = null
  rendering = null
  await Promise.allSettled(openBoards.map((value) => value.dispose()))
  await nativeFs.rm(base, { recursive: true, force: true })
}
