import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import * as files from 'node:fs/promises'
import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { AgentBinary } from '../../scripts/agent-binaries'

// Isolated process, run by tests/earlier-copy.test.ts with `bun test` and a home folder of its
// own: the Claude Code or Codex that Gui installed before it was updated itself.
//
// Gui took only the copy it's built for. After an update that needs another one, nobody on Gui's
// copy could use the agent until they had pressed Install and 160 MB were in, or at all offline.
// Now that one goes on, and Gui fetches the one it's built for by itself, for nobody else.

const dir = mkdtempSync(join(tmpdir(), 'gui-earlier-copy-'))
const manifest = join(dir, 'manifest.json')
const exe = process.platform === 'win32' ? '.exe' : ''
let data = ''
let path = ''
mock.module('electron', () => ({
  app: { isPackaged: false, getPath: () => data, getAppPath: () => dir, on: () => undefined },
}))
mock.module('../../src/main/shell-env', () => ({
  getShellEnv: async () => ({ PATH: path }),
  onShellEnvArrived: () => () => undefined,
  addToPath: async () => undefined,
}))

/** What's free on the disk, when a test says so */
let free: number | null = null
const { statfs } = files
mock.module('node:fs/promises', () => ({
  ...files,
  statfs: async (folder: string) =>
    free === null ? statfs(folder) : { bavail: free / 4096, bsize: 4096 },
}))

// The copies are a real program that says its version, on Windows too: the one running this.
const program = join(dir, `program${exe}`)
copyFileSync(process.execPath, program, constants.COPYFILE_FICLONE)
const PROGRAM = process.versions.bun ?? ''
const [major, minor] = PROGRAM.split('.')

const tar = process.platform === 'win32' ? 'C:\\Windows\\System32\\tar.exe' : '/usr/bin/tar'
/** A copy as npm has it, with some noise so that it's no smaller than that */
function packed(name: string, fill: (cli: string) => void) {
  const folder = join(dir, name, 'package')
  mkdirSync(folder, { recursive: true })
  fill(join(folder, `cli${exe}`))
  chmodSync(join(folder, `cli${exe}`), 0o755)
  writeFileSync(join(folder, 'more'), randomBytes(300_000))
  execFileSync(tar, ['-czf', `${name}.tgz`, '-C', name, 'package'], { cwd: dir })
  return readFileSync(join(dir, `${name}.tgz`))
}
/** The pinned one: a small program that starts, and says a version of its own */
const archive = packed('pinned', (cli) =>
  exe ? copyFileSync(tar, cli) : writeFileSync(cli, '#!/bin/sh\necho 1.2.3\n'),
)
const wontStart = packed('wont-start', (cli) => writeFileSync(cli, 'MZ\u0000 broken'))

let offline = false
let served = archive
/** Where the connection breaks, and every one after it */
let breaksAt = Number.POSITIVE_INFINITY
/** Answers wait, with this much of the file sent */
let holdAt: number | null = null
let held: (() => void)[] = []
/** The range each request asked for */
const asked: (string | null)[] = []
function send(response: ServerResponse, from: number) {
  const size = served.length
  response.writeHead(from ? 206 : 200, {
    'accept-ranges': 'bytes',
    'content-length': size - from,
    ...(from ? { 'content-range': `bytes ${from}-${size - 1}/${size}` } : {}),
  })
  if (breaksAt < size) {
    response.write(served.subarray(from, breaksAt))
    setTimeout(() => response.destroy(), 30)
    offline = true
  } else if (holdAt !== null) {
    response.write(served.subarray(from, holdAt))
    held.push(() => response.end(served.subarray(holdAt ?? from)))
  } else response.end(served.subarray(from))
}
const server = createServer((request, response) => {
  if (offline) return void request.socket.destroy()
  const { range } = request.headers
  asked.push(range ?? null)
  send(response, Number(range?.match(/^bytes=(\d+)-$/)?.[1] ?? 0))
})
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
process.env.GUI_AGENT_REGISTRY = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
process.env.GUI_AGENT_MANIFEST = manifest
afterAll(() => {
  server.closeAllConnections()
  server.close()
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
})

Object.assign(globalThis, { __GUI_AGENT_BINARIES__: {} })
type Binaries = typeof import('../../src/main/agent-binaries')
let launches = 0
/** Gui, opened again */
const launch = (): Promise<Binaries> => import(`../../src/main/agent-binaries?launch=${launches++}`)

/** What Gui is built for: the pinned version, and the oldest it runs with. */
function pin(minCliVersion = `${major}.${minor}.0`, file = archive) {
  const spec: AgentBinary = {
    package: '@test/cli',
    version: '0.3.355',
    integrity: `sha512-${createHash('sha512').update(file).digest('base64')}`,
    bin: `cli${exe}`,
    devDir: 'none',
    cliVersion: `${major}.${minor}.999`,
    minCliVersion,
  }
  const each = { [`${process.platform}-${process.arch}`]: spec }
  writeFileSync(manifest, JSON.stringify({ claude: each, codex: each }))
}

const { folders } = await import('../../src/main/path-folders')
// Not one that's installed for everybody on this computer (/usr/local/bin).
const find = folders.find.bind(folders)
folders.find = async (at, names) => (at.startsWith(dir) ? find(at, names) : null)
const { folderFor } = await import('../../src/main/node-paths')
const { agentName } = await import('../../src/shared/types')
const { WAITS } = await import('../../src/main/download')
const { stalledMs } = WAITS
const PINNED = folderFor('0.3.355')
let running: ChildProcess | null = null
let tests = 0
beforeEach(() => {
  data = join(dir, `data-${tests++}`)
  path = ''
  offline = false
  WAITS.stalledMs = stalledMs
  served = archive
  breaksAt = Number.POSITIVE_INFINITY
  holdAt = null
  held = []
  asked.length = 0
  free = null
  pin()
})
afterEach(async () => {
  await quit()
})
async function quit() {
  const child = running
  running = null
  if (!child || child.exitCode !== null) return
  const gone = new Promise((resolve) => child.once('exit', resolve))
  child.kill('SIGKILL')
  await gone
}

describe.each(['claude', 'codex'] as const)('an earlier copy of %s', (id) => {
  const agents = () => join(data, 'agents', id)
  const cli = (version: string) => join(agents(), folderFor(version), 'package', `cli${exe}`)
  /** A copy Gui installed, whole or with this in place of its program */
  function copy(version: string, damaged?: string) {
    mkdirSync(join(cli(version), '..'), { recursive: true })
    if (damaged === undefined) linkSync(program, cli(version))
    else writeFileSync(cli(version), damaged, { mode: 0o755 })
  }
  /** The user's own, on their PATH */
  function ownCopy() {
    path = join(data, 'own')
    mkdirSync(path, { recursive: true })
    const own = join(path, `${id}${exe}`)
    linkSync(program, own)
    return own
  }
  const install = (gui: Binaries) =>
    gui.installAgentBinary(id, () => undefined, new AbortController().signal)
  const earlier = (version: string) => ({
    kind: 'ready',
    binary: { path: cli(version), version: PROGRAM, source: 'gui', earlier: true },
  })
  const pinned = () => ({
    kind: 'ready',
    binary: { path: cli('0.3.355'), version: `${major}.${minor}.999`, source: 'gui' },
  })
  const fetch = (gui: Binaries, signal = new AbortController().signal) => gui.fetchNewer(id, signal)
  /** What there is of the copies, apart from where a download goes on and which was no good */
  const copies = () => readdirSync(agents()).filter((entry) => !entry.startsWith('.'))
  const inTheWay = () => readdirSync(agents()).filter((entry) => entry.startsWith('.'))
  const message = async (gui: Binaries) => {
    const status = await gui.agentBinary(id)
    return status.kind === 'missing' ? gui.missingMessage(id, status) : status.kind
  }

  test('works on after Gui’s update, by its own version, also offline', async () => {
    copy('0.3.319')
    offline = true
    const gui = await launch()
    // Its real version: how Gui starts Claude Code goes by it (session-meta.ts).
    expect<unknown>(await gui.agentBinary(id)).toEqual(earlier('0.3.319'))
    // A download that fails takes nothing away.
    await expect(install(gui)).rejects.toThrow()
    expect<unknown>(await gui.agentBinary(id)).toEqual(earlier('0.3.319'))
    expect(readdirSync(agents())).toEqual([folderFor('0.3.319')])
  })

  test('the newest is used, never a damaged or half-made one', async () => {
    for (const version of ['0.3.99', '0.3.319', '0.3.300']) copy(version)
    const gui = await launch()
    expect<unknown>(await gui.agentBinary(id)).toEqual(earlier('0.3.319'))
    // Newer by name: an empty program, a broken one, none, and what an install or a removal
    // that Gui was quit during left behind.
    copy('0.3.330', '')
    copy('0.3.331', 'MZ\u0000 broken')
    mkdirSync(join(agents(), folderFor('0.3.332'), 'package'), { recursive: true })
    for (const left of ['.unpack-0a1b2c', '.old-0a1b2c']) {
      mkdirSync(join(agents(), left, 'package'), { recursive: true })
      linkSync(program, join(agents(), left, 'package', `cli${exe}`))
    }
    gui.forgetBinaries()
    expect<unknown>(await gui.agentBinary(id)).toEqual(earlier('0.3.319'))
  })

  test('the user’s own comes before it', async () => {
    copy('0.3.319')
    const own = ownCopy()
    expect(await (await launch()).agentBinary(id)).toMatchObject({
      kind: 'ready',
      binary: { path: own, source: 'yours' },
    })
  })

  test('below the oldest Gui runs with, it isn’t used, and Gui says a newer one is needed', async () => {
    pin(`${major}.${minor}.900`)
    copy('0.3.319')
    const gui = await launch()
    const newer = `This version of Gui needs a newer ${agentName(id)}. Install it to keep going.`
    expect(await message(gui)).toBe(newer)
    // Also to someone whose own is too old as well.
    ownCopy()
    gui.forgetBinaries()
    expect(await message(gui)).toBe(newer)
    // Nothing runs on that one: it goes as the new one comes.
    await install(gui)
    expect<unknown>(await gui.agentBinary(id)).toEqual(pinned())
    expect(readdirSync(agents())).toEqual([PINNED])
  })

  test('one that’s only damaged reads as not installed', async () => {
    copy('0.3.319', '')
    expect(await message(await launch())).toContain('isn’t installed yet')
  })

  test('the pinned one takes over, and it stays until nothing can run on it', async () => {
    mkdirSync(join(cli('0.3.319'), '..'), { recursive: true })
    copyFileSync(program, cli('0.3.319'), constants.COPYFILE_FICLONE)
    const gui = await launch()
    const { path: used } = await gui.requireAgentBinary(id)
    running = spawn(used, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
    await install(gui)
    expect<unknown>(await gui.agentBinary(id)).toEqual(pinned())
    // Looked for once more, as by Check again.
    gui.forgetBinaries()
    expect<unknown>(await gui.agentBinary(id)).toEqual(pinned())
    await sleep(200)
    // The session goes on, and can start itself again for a helper.
    expect(running.exitCode).toBeNull()
    expect(execFileSync(used, ['--version']).toString()).toContain(PROGRAM)

    await quit()
    const next = await launch()
    expect<unknown>(await next.agentBinary(id)).toEqual(pinned())
    for (let i = 0; i < 100 && readdirSync(agents()).length > 1; i++) await sleep(50)
    expect(readdirSync(agents())).toEqual([PINNED])
    expect(existsSync(used)).toBe(false)
  })

  // Fetched by itself: `fetchNewer`, which agent-status.ts calls once Gui has settled.

  test('Gui fetches the one it’s built for, from under a session that goes on', async () => {
    copy('0.3.319')
    const gui = await launch()
    const { path: used } = await gui.requireAgentBinary(id)
    running = spawn(used, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
    expect(await fetch(gui)).toBe('fetched')
    // The next session is on it, and the one there is keeps its own.
    expect<unknown>(await gui.agentBinary(id)).toEqual(pinned())
    expect(running.exitCode).toBeNull()
    expect(copies().sort()).toEqual([PINNED, folderFor('0.3.319')].sort())
    expect(inTheWay()).toEqual([])
    // Once.
    expect(await fetch(gui)).toBeNull()
    expect(asked).toEqual([null])
  })

  test('for nobody who has no copy from Gui, or doesn’t use it', async () => {
    const none = await launch()
    expect(await fetch(none)).toBeNull()
    copy('0.3.319')
    ownCopy()
    const theirs = await launch()
    expect(await fetch(theirs)).toBeNull()
    expect(await theirs.agentBinary(id)).toMatchObject({ binary: { source: 'yours' } })
    // Too old to run: that's for Install, which they're shown.
    path = ''
    pin(`${major}.${minor}.900`)
    expect(await fetch(await launch())).toBeNull()
    expect(asked).toEqual([])
    expect(copies()).toEqual([folderFor('0.3.319')])
  })

  test('without a connection, or when it breaks, the earlier one goes on, and so does the download', async () => {
    copy('0.3.319')
    offline = true
    const gui = await launch()
    expect(await fetch(gui)).toBe('again')
    expect<unknown>(await gui.agentBinary(id)).toEqual(earlier('0.3.319'))
    offline = false
    breaksAt = 100_000
    // It gives up a minute after the last of it came.
    WAITS.stalledMs = 700
    expect(await fetch(gui)).toBe('again')
    expect<unknown>(await gui.agentBinary(id)).toEqual(earlier('0.3.319'))
    expect(copies()).toEqual([folderFor('0.3.319')])
    expect(asked).toEqual([null])
    // Next time, also after Gui was opened again, only the rest is asked for.
    offline = false
    breaksAt = Number.POSITIVE_INFINITY
    WAITS.stalledMs = stalledMs
    const next = await launch()
    expect(await fetch(next)).toBe('fetched')
    expect(asked).toEqual([null, 'bytes=100000-'])
    expect<unknown>(await next.agentBinary(id)).toEqual(pinned())
    expect(inTheWay()).toEqual([])
  })

  test('Gui quit in the middle of it leaves nothing that passes for a copy', async () => {
    copy('0.3.319')
    holdAt = 100_000
    const gui = await launch()
    const quitting = new AbortController()
    const fetched = fetch(gui, quitting.signal)
    while (held.length === 0) await sleep(5)
    await sleep(50)
    quitting.abort()
    expect(await fetched).toBe('again')
    expect(copies()).toEqual([folderFor('0.3.319')])
    holdAt = null
    const next = await launch()
    expect<unknown>(await next.agentBinary(id)).toEqual(earlier('0.3.319'))
    expect(await fetch(next)).toBe('fetched')
    expect<unknown>(await next.agentBinary(id)).toEqual(pinned())
  })

  test.each([
    ['isn’t what Gui pins', archive],
    ['doesn’t start on this computer', wontStart],
  ])('one that %s is never used, nor fetched again before a week', async (_, right) => {
    copy('0.3.319')
    pin(undefined, right)
    served = right === archive ? Buffer.concat([archive, Buffer.from('more')]) : right
    const gui = await launch()
    expect(await fetch(gui)).toBeNull()
    expect<unknown>(await gui.agentBinary(id)).toEqual(earlier('0.3.319'))
    const next = await launch()
    expect(await fetch(next)).toBeNull()
    expect(asked).toEqual([null])
    expect(copies()).toEqual([folderFor('0.3.319')])
    // All that's left of it is a note of that.
    const [note = '', ...more] = inTheWay()
    expect(more).toEqual([])
    const before = new Date(Date.now() - 8 * 24 * 60 * 60_000)
    utimesSync(join(agents(), note), before, before)
    pin()
    served = archive
    expect(await fetch(await launch())).toBe('fetched')
    expect(inTheWay()).toEqual([])
  })

  test('it waits while the disk is nearly full, or something else is downloading', async () => {
    copy('0.3.319')
    free = 1e9
    const gui = await launch()
    expect(await fetch(gui)).toBe('again')
    free = 2e9
    holdAt = 10
    const other = id === 'claude' ? 'codex' : 'claude'
    const pressed = gui.installAgentBinary(other, () => undefined, new AbortController().signal)
    while (held.length === 0) await sleep(5)
    expect(await fetch(gui)).toBe('again')
    expect(asked).toEqual([null])
    for (const go of held) go()
    await pressed
    holdAt = null
    expect(await fetch(gui)).toBe('fetched')
  })

  test('Install pressed meanwhile joins it, and sees how far it is', async () => {
    copy('0.3.319')
    holdAt = 100_000
    const gui = await launch()
    const fetched = fetch(gui)
    while (held.length === 0) await sleep(5)
    await sleep(50)
    const seen: number[] = []
    const pressed = gui.installAgentBinary(
      id,
      ({ received }) => seen.push(received),
      new AbortController().signal,
    )
    expect(seen).toEqual([100_000])
    for (const go of held) go()
    await pressed
    expect(await fetched).toBe('fetched')
    expect(seen.at(-1)).toBe(archive.length)
    expect(asked).toEqual([null])
    expect<unknown>(await gui.agentBinary(id)).toEqual(pinned())
  })
})
