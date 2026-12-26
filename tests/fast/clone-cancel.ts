// The real clone.ts, github.ts and git against servers on this computer, in a process of its own:
// what it replaces (the account, the login shell) doesn't reach other test modules, and git gets
// a home of its own, so no config, key, keychain or host of the person's is used.
// Its argument is the part to run (PARTS), so that they can run side by side. GUI_CLONE_RACES: how
// many copies of each kind are stopped just as they finish, for at most 45 s.
import { mock } from 'bun:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import { type AddressInfo, createServer as createSocketServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const base = realpathSync(mkdtempSync(join(tmpdir(), 'gui-clone-cancel-')))
const temp = join(base, 'tmp')
const home = join(base, 'home')
const repos = join(base, 'repos')
for (const folder of [temp, home, repos]) mkdirSync(folder)
// github.ts makes its askpass script here, and must leave nothing.
process.env.TMPDIR = temp
const config = join(home, 'gitconfig')
writeFileSync(
  config,
  // A project's file marked `slow` keeps git busy writing files out, with a helper running.
  '[filter "slow"]\n\tsmudge = "sleep 30; cat"\n[user]\n\tname = Test\n\temail = test@test.invalid\n',
)
const gitEnv = {
  PATH: process.env.PATH,
  HOME: home,
  GIT_CONFIG_GLOBAL: config,
  GIT_CONFIG_NOSYSTEM: '1',
}
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd,
    env: gitEnv,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })

function makeRepo(name: string, files: Record<string, string | Buffer>) {
  const folder = join(repos, name)
  mkdirSync(folder)
  git(folder, 'init', '--quiet', '--initial-branch=main')
  for (const [file, content] of Object.entries(files)) writeFileSync(join(folder, file), content)
  git(folder, 'add', '-A')
  git(folder, 'commit', '--quiet', '-m', 'one')
}
makeRepo('small', { 'index.html': '<h1>Small</h1>', 'readme.md': 'hello' })
makeRepo('big', { 'index.html': '<h1>Big</h1>', 'film.bin': randomBytes(3_000_000) })
makeRepo('slow', {
  '.gitattributes': 'last.txt filter=slow\n',
  'a.txt': 'a',
  'film.bin': randomBytes(3_000_000),
  'last.txt': 'b',
})
symlinkSync('nowhere', join(repos, 'slow', 'broken-link'))
git(join(repos, 'slow'), 'add', '-A')
git(join(repos, 'slow'), 'commit', '--quiet', '-m', 'two')
const NAMES = ['small', 'big', 'slow', 'nowhere']

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
async function until(what: string, check: () => unknown) {
  const deadline = Date.now() + 10_000
  while (!check()) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`)
    await wait(2)
  }
}

/** Accepts a connection and never says anything. */
const held = new Set<Socket>()
const silent = createSocketServer((socket) => {
  held.add(socket)
  socket.resume()
  socket.on('error', () => undefined)
  socket.on('close', () => held.delete(socket))
})
/** Whether a download stops after its first megabyte, until `goOn`. */
let stall = false
let paused = false
let goOn = () => {}
/** GitHub's part, by git's own http-backend. */
const hub = createServer((request, response) => {
  const url = new URL(request.url ?? '/', 'http://localhost')
  const backend = spawn('git', ['http-backend'], {
    env: {
      ...gitEnv,
      GIT_PROJECT_ROOT: repos,
      GIT_HTTP_EXPORT_ALL: '1',
      PATH_INFO: url.pathname.replace(/^\/ada\/([\w-]+)\.git/, '/$1/.git'),
      QUERY_STRING: url.search.slice(1),
      REQUEST_METHOD: request.method,
      CONTENT_TYPE: request.headers['content-type'] ?? '',
      HTTP_CONTENT_ENCODING: String(request.headers['content-encoding'] ?? ''),
      GIT_PROTOCOL: String(request.headers['git-protocol'] ?? ''),
    },
    stdio: ['pipe', 'pipe', 'ignore'],
  })
  backend.stdin.on('error', () => undefined)
  request.pipe(backend.stdin)
  let headed = false
  let start = Buffer.alloc(0)
  let sent = 0
  const send = (chunk: Buffer) => {
    sent += chunk.length
    response.write(chunk)
    if (!stall || sent < 1_000_000) return
    backend.stdout.pause()
    paused = true
    goOn = () => {
      stall = false
      backend.stdout.resume()
    }
  }
  backend.stdout.on('data', (chunk: Buffer) => {
    if (headed) return send(chunk)
    start = Buffer.concat([start, chunk])
    const end = start.indexOf('\r\n\r\n')
    if (end < 0) return
    headed = true
    for (const line of start.subarray(0, end).toString().split('\r\n')) {
      const [name = '', value = ''] = line.split(/:\s*/, 2)
      if (name === 'Status') response.statusCode = Number.parseInt(value, 10)
      else response.setHeader(name, value)
    }
    send(start.subarray(end + 4))
  })
  backend.stdout.on('end', () => response.end())
  response.on('close', () => backend.kill())
})
const listen = async (server: typeof silent | typeof hub) => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}
const quiet = await listen(silent)
const github = await listen(hub)

const TOKEN = 'a-token-never-shown'
/** Where the repositories are: `quiet` or `github` */
let host = github
let answerCredential: () => Promise<void> = async () => undefined
let requireGit: () => Promise<void> = async () => undefined
/** A folder with a `git` of the test's own can go in front. */
let path = process.env.PATH ?? ''

const repoOf = (fullName: string) => {
  const name = fullName.split('/')[1] ?? ''
  return { name, fullName, url: `${host}/${fullName}.git` }
}
mock.module('electron', () => ({ app: { on() {} }, shell: {} }))
const realClone = { ...(await import('../../src/main/clone')) }
mock.module('../../src/main/account', () => ({
  AccountError: class extends Error {},
  accountEvents: new EventEmitter(),
  savedSession: async () => 'session',
  serviceUrl: () => 'https://example.invalid',
  connectGitHub: async () => undefined,
  request: async (url: string) => {
    await answerCredential()
    return { token: TOKEN, fullName: `ada/${NAMES[Number(url.split('/')[2])]}` }
  },
}))
mock.module('../../src/main/clone', () => ({ ...realClone, parseRepo: repoOf }))
mock.module('../../src/main/developer-tools', () => ({
  developerTools: { requireGit: () => requireGit() },
}))
mock.module('../../src/main/shell-env', () => ({
  getShellEnv: async () => ({ ...gitEnv, PATH: path }),
}))
const { cloneRepo } = await import('../../src/main/clone')
const { cloneGitHub } = await import('../../src/main/github')
const { CloneStopped, copyInto, endHalfCopies, FolderStays } = await import(
  '../../src/main/half-copy'
)

/** Both ways to clone: by a typed address, and one of the person's own, with a token. */
const KINDS = {
  typed: (name: string, parent: string, signal: AbortSignal) =>
    cloneRepo(repoOf(`ada/${name}`), parent, signal),
  own: (name: string, parent: string, signal: AbortSignal) =>
    cloneGitHub(NAMES.indexOf(name), parent, signal),
}
type Kind = keyof typeof KINDS

interface Row {
  group: number
  command: string
}
/** The running processes `match` picks. One that ended and waits to be cleared isn't running. */
function processes(match: (row: Row) => boolean): Row[] {
  const table = execFileSync('ps', ['-A', '-ww', '-o', 'pgid=,stat=,command='], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  })
  return table.split('\n').flatMap((line) => {
    const [, group, stat = 'Z', command = ''] = /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(line) ?? []
    const row = { group: Number(group), command }
    return !stat.startsWith('Z') && match(row) ? [row] : []
  })
}
const stillRunning = (rows: Row[]) =>
  processes(({ group }) => rows.some((row) => row.group === group))

let folders = 0
function place(what = 'into') {
  const folder = join(base, `${what}-${++folders}`)
  mkdirSync(folder)
  return folder
}

/** Starts a copy of `name` into a folder of its own. */
function start(kind: Kind, name: string, parent = place()) {
  const stop = new AbortController()
  const folder = join(parent, name)
  const result = KINDS[kind](name, parent, stop.signal).then(
    (opened) => ({ opened, error: null }),
    (error: Error) => ({ opened: null, error }),
  )
  return {
    parent,
    folder,
    result,
    stop: () => stop.abort(),
    /** The processes of this copy: git, the helper that downloads, the one that unpacks… */
    running() {
      const [leader] = processes(
        ({ command }) => command.includes('clone -- ') && command.includes(folder),
      )
      return leader ? stillRunning([leader]) : []
    },
  }
}
type Copy = ReturnType<typeof start>

const times: Record<string, number> = {}
/** Stops `copy`: over at once, with nothing left running, nor in the folder it was put in. */
async function stopped(what: string, copy: Copy, group: Row[]) {
  const begun = performance.now()
  copy.stop()
  const { opened, error } = await copy.result
  const took = Math.round(performance.now() - begun)
  times[what] = took
  assert.equal(opened, null, what)
  assert.ok(error instanceof CloneStopped, `${what}: ${error?.stack}`)
  assert.deepEqual(readdirSync(copy.parent), [], `${what}: the half folder is gone`)
  assert.deepEqual(stillRunning(group), [], `${what}: no process is left`)
  assert.deepEqual(readdirSync(temp), [], `${what}: the askpass folder is gone`)
  assert.ok(took < 3000, `${what} took ${took} ms`)
}

/** A copy half way through its download. */
async function halfWay(kind: Kind, name = 'big') {
  stall = true
  paused = false
  const copy = start(kind, name)
  const pack = join(copy.folder, '.git', 'objects', 'pack')
  await until('the download to be under way', () => {
    if (!paused || !existsSync(pack)) return false
    return readdirSync(pack).some((file) => file.startsWith('tmp_pack'))
  })
  return copy
}

/** Something a copy waits for, until `letGo`. */
function gate() {
  const at = { waiting: false, letGo: () => {} }
  const hold = () => {
    at.waiting = true
    return new Promise<void>((resolve) => {
      at.letGo = resolve
    })
  }
  return { at, hold }
}

async function stopsAnywhere(kind: Kind) {
  // Left alone, it copies the project.
  const whole = start(kind, 'small')
  assert.deepEqual(await whole.result, { opened: whole.folder, error: null })
  assert.equal(readFileSync(join(whole.folder, 'index.html'), 'utf8'), '<h1>Small</h1>')
  assert.equal(git(whole.folder, 'status', '--porcelain'), '')

  // Stopped before git starts: nothing starts later either.
  host = quiet
  const tools = gate()
  requireGit = tools.hold
  const early = start(kind, 'small')
  await until('the question whether git is there', () => tools.at.waiting)
  await stopped(`${kind}, before git starts`, early, [])
  tools.at.letGo()
  requireGit = async () => undefined
  if (kind === 'own') {
    const token = gate()
    answerCredential = token.hold
    const credential = start(kind, 'small')
    await until('the question for the token', () => token.at.waiting)
    await stopped('own, waiting for the token', credential, [])
    token.at.letGo()
    answerCredential = async () => undefined
  }
  const never = place()
  await assert.rejects(KINDS[kind]('small', never, AbortSignal.abort()), CloneStopped)
  await wait(100)
  assert.deepEqual(readdirSync(never), [])
  assert.equal(held.size, 0, 'no git ever connected')

  // GitHub accepts and goes silent.
  const mute = start(kind, 'small')
  await until('git to connect', () => held.size === 1)
  const waiting = mute.running()
  assert.ok(waiting.length >= 2, 'git and its helper run')
  assert.ok(!waiting.some(({ command }) => command.includes(TOKEN)), 'no token in an argument')
  await stopped(`${kind}, GitHub silent`, mute, waiting)
  await until('the connection to end', () => held.size === 0)
  host = github

  // Half way through the download.
  const half = await halfWay(kind)
  const download = half.running()
  assert.ok(download.some(({ command }) => command.includes('index-pack')))
  await stopped(`${kind}, half way`, half, download)

  // The person put something of theirs in the folder meanwhile: that stays, and is said.
  const shared = await halfWay(kind)
  const sharing = shared.running()
  writeFileSync(join(shared.folder, 'notes.txt'), 'mine')
  writeFileSync(join(shared.folder, '.DS_Store'), '')
  shared.stop()
  const { error } = await shared.result
  assert.ok(error instanceof FolderStays, String(error?.stack))
  assert.ok(error.message.endsWith(shared.folder))
  assert.deepEqual(readdirSync(shared.folder).sort(), ['.DS_Store', 'notes.txt'])
  assert.equal(readFileSync(join(shared.folder, 'notes.txt'), 'utf8'), 'mine')
  assert.deepEqual(stillRunning(sharing), [])

  // Quitting: git and the folder are gone before Gui is.
  const quitting = await halfWay(kind)
  const last = quitting.running()
  const begun = performance.now()
  endHalfCopies()
  times[`${kind}, quitting`] = Math.round(performance.now() - begun)
  assert.deepEqual(readdirSync(quitting.parent), [])
  assert.deepEqual(stillRunning(last), [])
  quitting.stop()
  assert.equal((await quitting.result).opened, null)
  stall = false

  // It fails by itself: said, and the folder it made is gone.
  const missing = start(kind, 'nowhere')
  const failed = String((await missing.result).error)
  assert.match(failed, kind === 'typed' ? /can’t see ada\/nowhere/ : /Couldn’t clone ada\/nowhere/)
  assert.deepEqual(readdirSync(missing.parent), [])
}

/** A folder that was there before stays as it is, whatever it is. */
async function keepsWhatWasThere(kind: Kind) {
  const taken: Record<string, (at: string) => void> = {
    empty: (at) => mkdirSync(at),
    full: (at) => {
      mkdirSync(at)
      writeFileSync(join(at, 'keep.txt'), 'keep')
    },
    file: (at) => writeFileSync(at, 'keep'),
    link: (at) => symlinkSync(join(repos, 'small'), at),
    'broken link': (at) => symlinkSync(join(base, 'nothing'), at),
  }
  for (const [what, make] of Object.entries(taken)) {
    const parent = place('taken')
    const at = join(parent, 'small')
    make(at)
    const { ino } = lstatSync(at)
    assert.match(
      String((await start(kind, 'small', parent).result).error),
      /already a folder/,
      what,
    )
    const copy = start(kind, 'small', parent)
    copy.stop()
    await copy.result
    assert.equal(lstatSync(at).ino, ino, what)
    if (what === 'full') assert.deepEqual(readdirSync(at), ['keep.txt'])
  }
  assert.ok(existsSync(join(repos, 'small', 'index.html')))
}

/** What may be deleted, without git: `during` is what happens to the folder before the stop. */
async function deletesOnlyItsOwn() {
  const stopAfter = (parent: string, during: (folder: string) => void) => {
    const stop = new AbortController()
    return copyInto(parent, 'site', stop.signal, 'leave', async (copy) => {
      during(copy.path)
      stop.abort()
    }).then(
      () => assert.fail('it was stopped'),
      (error: Error) => error,
    )
  }
  const outside = place('outside')
  writeFileSync(join(outside, 'keep.txt'), 'keep')

  // A link inside, once files are being written out: it goes, what it points to stays.
  for (const stop of ['Cancel', 'quitting']) {
    const linked = place()
    const whole = await stopAfter(linked, (folder) => {
      const pack = join(folder, '.git', 'objects', 'pack')
      mkdirSync(pack, { recursive: true })
      writeFileSync(join(pack, 'pack-1.idx'), '', { mode: 0o444 })
      symlinkSync(outside, join(folder, 'link'))
      if (stop === 'Cancel') return
      endHalfCopies()
      assert.deepEqual(readdirSync(linked), [])
    })
    assert.ok(whole instanceof CloneStopped, `${stop}: ${whole.stack}`)
    assert.deepEqual(readdirSync(linked), [], stop)
    assert.deepEqual(readdirSync(outside), ['keep.txt'], stop)
  }

  // Quitting while it's being deleted, the .idx perhaps first: nothing of it is left.
  for (const ms of [0, 2, 8]) {
    const cut = place()
    const deleting = stopAfter(cut, (folder) => {
      const pack = join(folder, '.git', 'objects', 'pack')
      mkdirSync(pack, { recursive: true })
      writeFileSync(join(pack, 'pack-1.idx'), '')
      for (let i = 0; i < 300; i++) writeFileSync(join(folder, `${i}.txt`), '')
    })
    await wait(ms)
    endHalfCopies()
    assert.deepEqual(readdirSync(cut), [], `quitting ${ms} ms into deleting`)
    await deleting
  }

  // Something else in its place isn't the copy's.
  const swaps: Record<string, (folder: string) => void> = {
    link: (folder) => symlinkSync(outside, folder),
    folder: (folder) => mkdirSync(folder),
    file: (folder) => writeFileSync(folder, 'mine'),
  }
  for (const [what, swap] of Object.entries(swaps)) {
    const parent = place()
    const left = await stopAfter(parent, (folder) => {
      rmdirSync(folder)
      swap(folder)
    })
    assert.ok(left instanceof FolderStays, `${what}: ${left.stack}`)
    assert.deepEqual(readdirSync(parent), ['site'], what)
  }

  // Moved by the person: left where it is.
  const moved = place()
  const gone = await stopAfter(moved, (folder) => renameSync(folder, `${folder}-2`))
  assert.ok(gone instanceof CloneStopped, String(gone.stack))
  assert.deepEqual(readdirSync(moved), ['site-2'])

  // It can't be deleted: said, with its place. (An administrator's process can delete anything.)
  if (process.getuid?.() !== 0) {
    const locked = place()
    const left = await stopAfter(locked, () => chmodSync(locked, 0o555))
    chmodSync(locked, 0o755)
    assert.ok(left instanceof FolderStays, String(left.stack))
    assert.ok(left.message.endsWith(`You can delete it yourself: ${join(locked, 'site')}`))
  }
  assert.deepEqual(readdirSync(outside), ['keep.txt'])
}

/** Stopped around the moment it finishes, over and over: it opens and is whole, or it's gone. */
async function finishOrStop(kind: Kind) {
  const asked = Number(process.env.GUI_CLONE_RACES ?? 0)
  const deadline = Date.now() + (asked ? 45_000 : 12_000)
  const count = { opened: 0, stopped: 0 }
  const first = performance.now()
  await start(kind, 'small').result
  let usual = performance.now() - first
  for (let i = 0; i < (asked || 12) && Date.now() < deadline; i++) {
    const copy = start(kind, 'small')
    // As main/index.ts does it: the project opens in the step its path comes in.
    let open = false
    const opening = copy.result.then(({ opened, error }) => {
      if (opened) open = true
      else assert.ok(error instanceof CloneStopped, String(error?.stack))
    })
    await wait(usual * (0.8 + Math.random() * 0.4))
    copy.stop()
    await opening
    // Time for whatever a late stop would still do.
    await wait(5)
    if (open) {
      count.opened++
      assert.equal(readFileSync(join(copy.folder, 'readme.md'), 'utf8'), 'hello')
      assert.equal(git(copy.folder, 'status', '--porcelain'), '')
    } else {
      count.stopped++
      assert.deepEqual(readdirSync(copy.parent), [])
    }
    // Stays aimed at the moment it finishes, however busy the computer gets.
    usual *= open ? 0.97 : 1.03
  }
  console.log(`${kind}: ${JSON.stringify(count)}`)
}

/** Git writes the project's files out: they're the copy's, and go with it. */
async function stopsWhileWriting() {
  const filesOut = async (copy: Copy) => {
    await until('the files to be written', () => existsSync(join(copy.folder, 'a.txt')))
    await until('the slow filter', () => copy.running().some((row) => /sleep 30/.test(row.command)))
  }
  const writing = start('typed', 'slow')
  await filesOut(writing)
  await stopped('typed, writing the files', writing, writing.running())

  // What the person put in while it downloaded stays, and git's files beside it go.
  for (const stop of ['Cancel', 'quitting']) {
    const shared = await halfWay('typed', 'slow')
    const notes = join(shared.folder, 'notes.txt')
    writeFileSync(notes, 'mine')
    mkdirSync(join(shared.folder, 'drafts'))
    writeFileSync(join(shared.folder, 'drafts', 'one.txt'), 'mine too')
    // Some file systems count time in steps of a few ms, and some don't keep a file's age at all.
    await wait(20)
    const aged = lstatSync(notes, { bigint: true }).birthtimeNs > 0n
    goOn()
    await filesOut(shared)
    const group = shared.running()
    if (stop === 'quitting') {
      endHalfCopies()
      // Looked at now: nothing runs after it when Gui really quits.
      if (aged) assert.deepEqual(readdirSync(shared.folder).sort(), ['drafts', 'notes.txt'], stop)
    }
    shared.stop()
    const { error } = await shared.result
    assert.deepEqual(stillRunning(group), [], stop)
    if (!aged) {
      console.log('Not checked: this file system doesn’t say when a file was made.')
      continue
    }
    assert.ok(error instanceof FolderStays, `${stop}: ${error?.stack}`)
    assert.ok(error.message.endsWith(shared.folder), stop)
    assert.deepEqual(readdirSync(shared.folder).sort(), ['drafts', 'notes.txt'], stop)
    assert.equal(readFileSync(notes, 'utf8'), 'mine')
    assert.deepEqual(readdirSync(join(shared.folder, 'drafts')), ['one.txt'])
  }
}

/** A git whose helper won't end when asked: killed, a second later. */
async function killsWhatWontEnd() {
  const own = place('bin')
  writeFileSync(
    join(own, 'git'),
    // git clone -- <address> <folder>
    `#!/bin/sh\ntrap '' TERM\nmkdir "$4/.git"\n(while :; do sleep 0.1; done) &\nwait\n`,
    { mode: 0o755 },
  )
  path = `${own}:${path}`
  const stubborn = start('typed', 'small')
  await until('the stubborn git', () => stubborn.running().length > 1)
  await stopped('typed, a helper that won’t end', stubborn, stubborn.running())
}

const PARTS: Record<string, () => Promise<void>> = {
  typed: () => stopsAnywhere('typed'),
  own: () => stopsAnywhere('own'),
  folders: async () => {
    await keepsWhatWasThere('typed')
    await keepsWhatWasThere('own')
    await deletesOnlyItsOwn()
    await killsWhatWontEnd()
  },
  writing: stopsWhileWriting,
  'typed-race': () => finishOrStop('typed'),
  'own-race': () => finishOrStop('own'),
}

const part = PARTS[process.argv[2] ?? '']
try {
  assert.ok(part, `one of ${Object.keys(PARTS).join(', ')}`)
  await part()
  assert.deepEqual(readdirSync(temp), [])
  assert.deepEqual(
    processes(({ command }) => command.includes(base) && command.includes('clone -- ')),
    [],
  )
  console.log(JSON.stringify(times))
  console.log('Copies stop, and leave nothing.')
} finally {
  for (const socket of held) socket.destroy()
  silent.close()
  hub.closeAllConnections()
  hub.close()
  rmSync(base, { recursive: true, force: true })
}
