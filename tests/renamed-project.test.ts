import { afterAll, beforeEach, expect, test } from 'bun:test'
import { execFile } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { folderId, idFrom } from '../src/main/filed-under'
import { execFileSync } from '../src/main/process'
import type { Opened, Step } from './fast/project-launch'
import { linkDirSync } from './symlinks'

// A project whose folder is renamed or moved keeps what Gui has of it, and never asks less
// (src/main/renamed-project.ts). Each `launch` is a process of its own.

const SECONDS = 60_000
const top = realpathSync.native(mkdtempSync(join(tmpdir(), 'gui-renamed-')))
afterAll(() => rmSync(top, { recursive: true, force: true }))
/** A disk that doesn't say which folder is which can't have a rename followed. */
const knows = (await folderId(top)) !== null
const onDisk = test.if(knows)

let base = ''
let data = ''
let cases = 0
beforeEach(() => {
  base = join(top, `case-${++cases}`)
  data = join(base, 'data')
  mkdirSync(data, { recursive: true })
})

/** A project's folder, with a file in it. */
function project(name: string) {
  const root = join(base, name)
  mkdirSync(root, { recursive: true })
  writeFileSync(join(root, 'index.html'), name)
  return root
}

interface Launch {
  code: number
  results: Opened[]
  writes: number
}
function launch(steps: Step[], fault: string[] = [], userData = data): Promise<Launch> {
  const script = join(import.meta.dirname, 'fast', 'project-launch.ts')
  return new Promise((done, fail) => {
    const args = [script, userData, JSON.stringify(steps), ...fault]
    execFile(process.execPath, args, (error, stdout, stderr) => {
      const code = Number(error?.code ?? 0)
      if (code !== 0 && code !== 9) return fail(new Error(stderr || String(error)))
      done({ code, ...(code === 0 ? JSON.parse(stdout) : { results: [], writes: 0 }) })
    })
  })
}

/** Opened, chatted in, in Ask, with settings of its own and trusted. */
const used = (root: string): Step[] => [
  { open: root, say: `chat of ${root}` },
  { auto: root, on: false },
  { settings: root },
]
const opened = async (root: string, fault?: string[]) =>
  (await launch([{ open: root }], fault)).results[0]

/** As it was at `from`, but for trust, which is asked again. */
const everything = (from: string, to: string): Opened => ({
  renamedFrom: from,
  chat: `chat of ${from}`,
  archived: 1,
  auto: false,
  trusted: false,
  guides: 1,
  start: `start ${from.split(/[\\/]/).at(-1)}`,
  installed: `packages of ${from.split(/[\\/]/).at(-1)}`,
  app: 'apps/web',
  undo: true,
  clips: `chat of ${from}`,
  recent: [to],
})
/** A project Gui has never seen, but for what's given. */
const nothing = (root: string, but: Partial<Opened> = {}): Opened => ({
  renamedFrom: null,
  chat: null,
  archived: 0,
  auto: true,
  trusted: false,
  guides: 0,
  start: null,
  installed: null,
  app: null,
  undo: false,
  clips: '',
  recent: [root],
  ...but,
})

onDisk(
  'a renamed project keeps its chats, undo, clips, settings and Ask, and asks for trust',
  async () => {
    const from = project('a')
    const to = join(base, 'b')
    await launch(used(from))
    renameSync(from, to)
    expect(await opened(to)).toEqual(everything(from, to))
    // And from then on, with what's said there.
    const { renamedFrom: _once, ...kept } = everything(from, to)
    expect(await opened(to)).toEqual({ renamedFrom: null, ...kept })
  },
  SECONDS,
)

onDisk(
  'one renamed again and again, and back, keeps what was last said',
  async () => {
    const a = project('a')
    await launch(used(a))
    let at = a
    for (const name of ['b', 'c', 'a', 'd']) {
      const to = join(base, name)
      renameSync(at, to)
      const found = await launch([{ open: to, say: `at ${name}` }])
      expect(found.results[0].chat).toBe(
        at === a && name === 'b' ? `chat of ${a}` : `at ${at.at(-1)}`,
      )
      expect(found.results[0].auto).toBe(false)
      expect(found.results[0].renamedFrom).toBe(at)
      at = to
    }
  },
  SECONDS,
)

onDisk(
  'where Gui already trusts the path, nothing goes along that would run without asking',
  async () => {
    const from = project('a')
    const to = join(base, 'b')
    await launch([...used(from), { trust: to }])
    renameSync(from, to)
    const without = { trusted: true, start: null, app: null }
    expect(await opened(to)).toEqual({ ...everything(from, to), ...without })
  },
  SECONDS,
)

onDisk(
  'the projects in a renamed folder keep theirs, also one inside another',
  async () => {
    const outer = project(join('work', 'outer'))
    const inner = project(join('work', 'outer', 'inner'))
    const other = project(join('work', 'other'))
    await launch([...used(outer), ...used(inner), ...used(other)])
    renameSync(join(base, 'work'), join(base, 'jobs'))
    for (const [was, name] of [
      [inner, join('outer', 'inner')],
      [other, 'other'],
      [outer, 'outer'],
    ]) {
      const to = join(base, 'jobs', name)
      const { recent: _all, ...kept } = everything(was, to)
      expect(await opened(to)).toMatchObject(kept)
    }
  },
  SECONDS,
)

onDisk(
  'a rename that only changes the case of its letters',
  async () => {
    const from = project('Shop')
    const to = join(base, 'shop')
    await launch(used(from))
    renameSync(from, to)
    expect(await opened(realpathSync.native(to))).toEqual(everything(from, to))
  },
  SECONDS,
)

onDisk(
  'one moved away with a link left in its place',
  async () => {
    const from = project('a')
    const to = join(base, 'b')
    await launch(used(from))
    renameSync(from, to)
    linkDirSync(to, from)
    expect(await opened(to)).toEqual(everything(from, to))
  },
  SECONDS,
)

onDisk(
  'a new project where a renamed one was has nothing of it, whichever opens first',
  async () => {
    const from = project('a')
    const to = join(base, 'b')
    await launch(used(from))
    renameSync(from, to)
    project('a')
    // The path is still in Ask, and still trusted, as it always was after a rename.
    const { renamedFrom: _there, ...kept } = everything(from, to)
    expect(await opened(to)).toEqual({ renamedFrom: null, ...kept, recent: [to, from] })
    const [fresh] = (await launch([{ open: from, say: 'new here' }])).results
    expect(fresh).toMatchObject({ chat: null, archived: 0, undo: false, clips: '', auto: false })
    expect(await opened(to)).toMatchObject({ chat: `chat of ${from}`, undo: true })
    expect(await opened(from)).toMatchObject({ chat: 'new here', undo: true })
    // Renamed in turn, each keeps its own.
    renameSync(from, join(base, 'c'))
    expect(await opened(join(base, 'c'))).toMatchObject({ chat: 'new here', clips: 'new here' })
  },
  SECONDS,
)

onDisk(
  'one opened where a renamed one was, before that one, keeps the path as it always did',
  async () => {
    const from = project('a')
    const to = join(base, 'b')
    await launch(used(from))
    renameSync(from, to)
    project('a')
    expect(await opened(from)).toMatchObject({ chat: `chat of ${from}`, auto: false })
    expect(await opened(to)).toEqual(nothing(to, { auto: false, recent: [to, from] }))
  },
  SECONDS,
)

test(
  'a copy is a project of its own, with the first there or gone',
  async () => {
    const from = project('a')
    const to = join(base, 'b')
    const later = join(base, 'c')
    await launch(used(from))
    cpSync(from, to, { recursive: true, preserveTimestamps: true })
    cpSync(from, later, { recursive: true, preserveTimestamps: true })
    expect(await opened(to)).toEqual(nothing(to, { recent: [to, from] }))
    rmSync(from, { recursive: true })
    expect(await opened(later)).toEqual(nothing(later, { recent: [later, to, from] }))
  },
  SECONDS,
)

test(
  'a folder made again at the same path has what was there',
  async () => {
    const root = project('a')
    await launch(used(root))
    rmSync(root, { recursive: true })
    project('a')
    expect(await opened(root)).toMatchObject({ chat: `chat of ${root}`, undo: true, auto: false })
  },
  SECONDS,
)

test(
  'one folder at two paths is a project at each, and asks at both',
  async () => {
    // As with a mount: here every folder says it's the same one.
    const a = project('a')
    const b = project('b')
    await launch(used(a), ['same'])
    expect(await opened(b, ['same'])).toEqual(nothing(b, { auto: false, recent: [b, a] }))
    expect(await opened(a, ['same'])).toMatchObject({
      chat: `chat of ${a}`,
      undo: true,
      auto: false,
    })
  },
  SECONDS,
)

onDisk(
  'where another project was, only Ask goes along, also when a crash cuts it short',
  async () => {
    for (const known of [true, false]) {
      const from = project(join(`${known}`, 'a'))
      const to = project(join(`${known}`, 'b'))
      // Without the list, an older Gui left the chat there. With it, nothing need be said there.
      await launch([{ open: to, ...(known ? {} : { say: 'from before' }) }])
      if (!known) rmSync(join(data, 'project-folders.json'))
      rmSync(to, { recursive: true })
      await launch(used(from))
      renameSync(from, to)
      expect((await opened(to, ['held'])).auto).toBe(false)
      for (let at = 1; at < 4; at++) await launch([{ open: to }], ['stop', String(at)])
      const chat = known ? null : 'from before'
      expect(await opened(to)).toMatchObject({ chat, renamedFrom: null, auto: false })
    }
  },
  SECONDS,
)

onDisk(
  'two that swap names: both ask if one did, and nothing moves',
  async () => {
    for (const first of ['a', 'b']) {
      const dir = `swap-${first}`
      const a = project(join(dir, 'a'))
      const b = project(join(dir, 'b'))
      await launch([...used(a), { open: b, say: 'chat of b' }])
      renameSync(a, join(base, dir, 't'))
      renameSync(b, a)
      renameSync(join(base, dir, 't'), b)
      const order = first === 'a' ? [a, b] : [b, a]
      const { results } = await launch(order.map((open) => ({ open })))
      // What asked is now at b; a's own path asked before.
      expect(results.map(({ auto }) => auto)).toEqual([false, false])
      expect(results.map(({ chat }) => chat)).toEqual(
        order.map((root) => (root === a ? `chat of ${a}` : 'chat of b')),
      )
    }
  },
  SECONDS,
)

onDisk(
  'Ask goes along where another project was, and Auto never does',
  async () => {
    const a = project('a')
    const b = project('b')
    await launch([...used(a), { open: b, say: 'chat of b' }])
    rmSync(b, { recursive: true })
    renameSync(a, b)
    // b's own chats are there, so a's stay away.
    expect(await opened(b)).toMatchObject({ renamedFrom: null, chat: 'chat of b', auto: false })
    // Set back to Auto, it stays there: it's asked once.
    await launch([{ auto: b, on: true }])
    expect((await opened(b)).auto).toBe(true)
    renameSync(b, join(base, 'c'))
    expect((await opened(join(base, 'c'))).auto).toBe(true)
  },
  SECONDS,
)

onDisk(
  'a worktree that asks because its main checkout does asks after a rename',
  async () => {
    const main = project('main')
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
        cwd: main,
        timeout: 30_000,
      })
    git('init', '-q')
    git('add', '.')
    git('commit', '-qm', 'x')
    git('worktree', 'add', '-q', join(base, 'tree'))
    const tree = join(base, 'tree')
    await launch([{ open: main }, { auto: main, on: false }, { open: tree, say: 'in the tree' }])
    expect((await opened(tree)).auto).toBe(false)
    // By hand, so git's own links between the two are broken.
    renameSync(tree, join(base, 'moved'))
    expect(await opened(join(base, 'moved'))).toMatchObject({ chat: 'in the tree', auto: false })
  },
  SECONDS,
)

for (const tab of ['open', 'closing'] as const)
  onDisk(
    tab === 'open'
      ? 'renamed while its tab is open: only Ask goes along, until that tab is closed'
      : 'opened while the tab it had is closing: that one saves its chat first',
    async () => {
      const from = project('a')
      const to = join(base, 'b')
      await launch(used(from))
      // The folder goes while that launch has it open.
      const steps: Step[] = [{ open: from, stay: tab }, { open: to }]
      const script = join(base, 'rename-between.ts')
      writeFileSync(
        script,
        `import { renameSync } from 'node:fs'
const parse = JSON.parse
JSON.parse = (text, ...rest) => {
  const value = parse(text, ...rest)
  if (!Array.isArray(value) || value[1]?.open !== ${JSON.stringify(to)}) return value
  return { *[Symbol.iterator]() { yield value[0]; renameSync(${JSON.stringify(from)}, ${JSON.stringify(to)}); yield value[1] } }
}
await import(${JSON.stringify(join(import.meta.dirname, 'fast', 'project-launch.ts'))})`,
      )
      const out = await new Promise<string>((done, fail) =>
        execFile(
          process.execPath,
          [script, data, JSON.stringify(steps)],
          (error, stdout, stderr) => (error ? fail(new Error(stderr)) : done(stdout)),
        ),
      )
      const found = JSON.parse(out).results[1]
      if (tab === 'closing') return expect(found).toEqual(everything(from, to))
      expect(found).toEqual(nothing(to, { auto: false, recent: [to, from] }))
      expect(await opened(to)).toEqual(everything(from, to))
    },
    SECONDS,
  )

for (const how of ['stop', 'full'])
  onDisk(
    `${how === 'stop' ? 'killed' : 'out of disk'} at any write: Ask for sure, and all of it the next time`,
    async () => {
      /** How many writes the launch made; null when it was cut short at the one given. */
      const cutAt = async (at: number) => {
        const from = project(join(`${at}`, 'a'))
        const to = join(base, `${at}`, 'b')
        const kept = join(base, `${at}`, 'data')
        mkdirSync(kept)
        await launch(used(from), [], kept)
        renameSync(from, to)
        const cut = await launch([{ open: to }], [how, String(at)], kept)
        if (cut.code === 0) {
          const [{ chat, undo, auto }] = cut.results
          expect(auto).toBe(false)
          expect(undo).toBe(chat !== null)
        }
        const [after] = (await launch([{ open: to }], [], kept)).results
        expect(after).toMatchObject({
          chat: `chat of ${from}`,
          undo: true,
          auto: false,
          archived: 1,
        })
        expect(after).toMatchObject({ guides: 1, start: 'start a', trusted: false })
        return cut.code === 0 ? cut.writes : null
      }
      const writes = (await cutAt(100)) ?? 0
      expect(writes).toBeGreaterThan(4)
      const cuts = Array.from({ length: writes }, (_, i) => i + 1)
      while (cuts.length) await Promise.all(cuts.splice(0, 3).map(cutAt))
    },
    SECONDS,
  )

onDisk(
  'a damaged list of folders is left as it is, and every project opens as it always did',
  async () => {
    const from = project('a')
    const to = join(base, 'b')
    await launch(used(from))
    const list = join(data, 'project-folders.json')
    for (const text of ['{"/a": {"ids"', '[]', '{"/a": {"ids": "1"}}', 'null']) {
      writeFileSync(list, text)
      expect(await opened(from)).toMatchObject({ chat: `chat of ${from}`, auto: false })
      expect(readFileSync(list, 'utf8')).toBe(text)
    }
    renameSync(from, to)
    expect(await opened(to)).toEqual(nothing(to, { recent: [to, from] }))
  },
  SECONDS,
)

onDisk(
  'unread settings: nothing is noted, so Ask is found the next time',
  async () => {
    const from = project('a')
    const to = join(base, 'b')
    await launch(used(from))
    renameSync(from, to)
    const prefs = join(data, 'prefs.json')
    renameSync(prefs, `${prefs}.away`)
    mkdirSync(prefs)
    expect((await opened(to)).auto).toBe(false)
    rmSync(prefs, { recursive: true })
    renameSync(`${prefs}.away`, prefs)
    expect(await opened(to)).toMatchObject({ auto: false, chat: `chat of ${from}` })
  },
  SECONDS,
)

onDisk(
  'where it was doesn’t answer: only Ask goes along, as the folder may still be there',
  async () => {
    const from = project('a')
    const to = join(base, 'b')
    await launch(used(from))
    renameSync(from, to)
    expect(await opened(to, ['silent'])).toEqual(nothing(to, { auto: false, recent: [to, from] }))
  },
  SECONDS,
)

test('a time in whole seconds, or none, doesn’t tell one folder from another', async () => {
  const [ino, second] = [3458764513820542723n, 1_000_000_000n]
  expect(idFrom({ ino, birthtimeNs: second * 5n + 1n })).toBe(`${ino}:5000000001`)
  for (const birthtimeNs of [0n, -1n, second * 5n]) expect(idFrom({ ino, birthtimeNs })).toBeNull()
  expect(idFrom({ ino: 0n, birthtimeNs: second * 5n + 1n })).toBeNull()

  const root = project('a')
  expect(await folderId(root)).toBe(idFrom(statSync(root, { bigint: true })))
  await expect(folderId(join(base, 'none'))).rejects.toThrow()
  expect(existsSync(root)).toBe(true)
})
