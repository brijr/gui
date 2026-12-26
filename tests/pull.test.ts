import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  setSystemTime,
  spyOn,
  test,
} from 'bun:test'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import { type AddressInfo, connect } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import type { Duplex } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'
import { createServer as createTlsServer } from 'node:tls'
import { pathToFileURL } from 'node:url'
import { type GitRemote, serveRepository } from '../e2e/helpers/git-remote'
import { holdCheckout } from '../src/main/checkpoints'
import { findGit } from '../src/main/executables'
import { CHECK_EVERY_MS, checkRemote, pullFastForward, upstreamStatus } from '../src/main/pull'
import { helperUse, quietRemote } from '../src/main/quiet-remote'

// Many small git commands: slow on a busy machine.
setDefaultTimeout(30_000)

const WINDOWS = process.platform === 'win32'
/** With shell scripts for git to run, or folders made read-only */
const unixTest = test.skipIf(WINDOWS)

const cleanups: (() => unknown)[] = []
let remotes: GitRemote[] = []
beforeEach(() => {
  remotes = []
})
afterEach(async () => {
  setSystemTime()
  for (const remote of remotes) await remote.close()
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

/** None of this computer's own git settings: its keychain and agents are never asked. */
const env: NodeJS.ProcessEnv = {
  ...(WINDOWS ? process.env : {}),
  PATH: process.env.PATH,
  HOME: tmpdir(),
  TMPDIR: process.env.TMPDIR,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
}

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: 'pipe' }).trim()
}

function write(root: string, file: string, text: string) {
  mkdirSync(dirname(join(root, file)), { recursive: true })
  writeFileSync(join(root, file), text)
}

function commit(root: string, files: Record<string, string>) {
  for (const [file, text] of Object.entries(files)) write(root, file, text)
  git(root, 'add', '-Af')
  git(root, 'commit', '--quiet', '-m', Object.keys(files).join(' '))
}

const read = (root: string, file: string) => readFileSync(join(root, file), 'utf8')
const head = (root: string) => git(root, 'rev-parse', 'HEAD')
const NOT_GOT = 'Couldn’t get the new commits'
const BUSY = 'Your files are being changed right now'
const GOT = { ok: true, got: true } as const
const NONE = { ok: true, got: false } as const
const ONE = { 'page.html': 'one', 'a.css': 'one', 'lib/z.js': 'one', 'old.js': 'one' }

/** `mine` follows a remote that `theirs` pushes to. Both start at one commit. */
function makeClones(files: Record<string, string> = ONE) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'gui-pull-')))
  cleanups.push(() => rmSync(base, { recursive: true, force: true }))
  const [remote, theirs, mine] = ['remote.git', 'theirs', 'mine'].map((name) => join(base, name))
  if (!remote || !theirs || !mine) throw new Error('no folders')
  git(base, 'init', '--quiet', '--bare', '-b', 'main', remote)
  git(base, 'clone', '--quiet', remote, theirs)
  git(theirs, 'checkout', '--quiet', '-B', 'main')
  commit(theirs, files)
  git(theirs, 'push', '--quiet', '-u', 'origin', 'main')
  git(base, 'clone', '--quiet', remote, mine)
  const publish = (...args: string[]) => {
    git(theirs, 'push', '--quiet', ...args)
    git(remote, 'update-server-info')
  }
  const push = (changed: Record<string, string>) => {
    commit(theirs, changed)
    publish()
  }
  /** Puts the remote on a loopback web address, which is where Gui checks by itself. */
  const serve = async (cwd = mine) => {
    git(remote, 'update-server-info')
    const served = await serveRepository(base)
    remotes.push(served)
    git(cwd, 'remote', 'set-url', 'origin', `${served.url}/remote.git`)
    return served
  }
  return { base, remote, theirs, mine, push, publish, serve }
}

/** The user's own git config, and the environment with it. */
function userConfig(base: string) {
  const file = join(base, 'user-config')
  writeFileSync(file, '')
  return {
    own: { ...env, GIT_CONFIG_GLOBAL: file },
    set: (key: string, value: string) => git(base, 'config', '--file', file, key, value),
    unset: (key: string) => git(base, 'config', '--file', file, '--unset', key),
  }
}

/** A program that writes down each time it's called, and says no. */
function recorder(base: string) {
  const calls = join(base, 'calls')
  const program = (name: string) => {
    const file = join(base, name)
    writeFileSync(file, `#!/bin/sh\necho "${name} $*" >> "${calls}"\nexit 1\n`)
    chmodSync(file, 0o755)
    return file
  }
  return { program, calls: () => (existsSync(calls) ? readFileSync(calls, 'utf8') : '') }
}

/** Git in `cwd` as `quietRemote` reads with it. */
const reads = (cwd: string, own: NodeJS.ProcessEnv) => async (args: string[]) => {
  try {
    const stdout = execFileSync('git', args, { cwd, env: own, encoding: 'utf8', stdio: 'pipe' })
    return { ok: true, stdout }
  } catch {
    return { ok: false, stdout: '' }
  }
}

const detail = (outcome: Awaited<ReturnType<typeof pullFastForward>>) =>
  outcome.ok ? '' : outcome.detail

/** Everything in the checkout but git's own folder, by name. */
function files(root: string) {
  const all = readdirSync(root, { recursive: true, withFileTypes: true })
  const kept = all
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((path) => !path.startsWith(join(root, '.git')))
  return Object.fromEntries(
    kept.sort().map((path) => {
      const info = lstatSync(path)
      const text = info.isFile() ? readFileSync(path, 'utf8') : 'folder'
      const name = relative(root, path).split(sep).join('/')
      return [name, info.isSymbolicLink() ? readlinkSync(path) : text]
    }),
  )
}
const refs = (root: string) => git(root, 'for-each-ref', '--format=%(refname) %(objectname)')

describe('checking the remote unasked', () => {
  test('counts the new commits, and moves nothing in the repository', async () => {
    const { remote, mine, theirs, push, publish, serve } = makeClones()
    await serve()
    push({ 'page.html': 'two' })
    push({ 'page.html': 'three' })
    git(theirs, 'tag', 'v1')
    publish('--tags')
    // Config that would have any other fetch prune, tag, tidy up or write more.
    for (const [key, value] of [
      ['fetch.prune', 'true'],
      ['remote.origin.tagOpt', '--tags'],
      ['gc.auto', '1'],
      ['maintenance.strategy', 'incremental'],
      ['fetch.writeCommitGraph', 'true'],
    ] as const)
      git(mine, 'config', key, value)
    git(mine, 'update-ref', 'refs/remotes/origin/gone', 'HEAD')
    write(mine, '.git/FETCH_HEAD', 'mine')
    const before = refs(mine)
    expect(await upstreamStatus(mine, env)).toEqual({ ahead: 0, behind: 0 })
    expect(await checkRemote(mine, env)).toBe(true)
    expect(await upstreamStatus(mine, env)).toEqual({ ahead: 0, behind: 2 })
    expect(refs(mine)).toBe(before)
    expect(read(mine, '.git/FETCH_HEAD')).toBe('mine')
    expect(existsSync(join(mine, '.git/objects/info/commit-graphs'))).toBe(false)
    expect(read(mine, 'page.html')).toBe('one')
    // Someone's own fetch is newer than what Gui found.
    push({ 'page.html': 'four' })
    git(mine, 'remote', 'set-url', 'origin', remote)
    git(mine, 'fetch', '--quiet')
    expect(await upstreamStatus(mine, env)).toEqual({ ahead: 0, behind: 3 })
  })

  unixTest('never asks for a password or a key, whichever way git is set up to', async () => {
    const { base, mine, push, serve } = makeClones()
    const served = await serve()
    push({ 'page.html': 'two' })
    served.lock()
    const { program, calls } = recorder(base)
    const asking = {
      ...env,
      DISPLAY: ':0',
      SSH_ASKPASS: program('ssh-askpass'),
      SSH_ASKPASS_REQUIRE: 'force',
      GIT_ASKPASS: program('git-askpass'),
      GIT_SSH_COMMAND: program('ssh'),
    }
    const url = git(mine, 'remote', 'get-url', 'origin')
    git(mine, 'config', 'core.askPass', program('core-askpass'))
    git(mine, 'config', 'credential.helper', program('keychain'))
    git(mine, 'config', `credential.${served.url}.helper`, program('github'))
    // `ssh` is a fake here, so this address isn't contacted, whatever happens.
    git(mine, 'config', 'url.ssh://git@1.1.1.1/.insteadOf', 'http://localhost/')
    // Each its own remote: one that turned git down isn't tried again.
    const follow = (name: string, address: string) => {
      git(mine, 'remote', 'add', name, address)
      git(mine, 'update-ref', `refs/remotes/${name}/main`, 'HEAD')
      git(mine, 'config', 'branch.main.remote', name)
      setSystemTime(new Date(Date.now() + 1000 * CHECK_EVERY_MS))
    }
    for (const [i, address] of [
      url,
      url.replace('//', '//me@'),
      'git@127.0.0.1:me/app.git',
      'ssh://git@1.1.1.1/me/app.git',
      'http://localhost/me/app.git',
      `ext::${program('ext')} %S`,
    ].entries()) {
      const before = served.asked()
      follow(`r${i}`, address)
      expect(await checkRemote(mine, asking)).toBe(false)
      expect(served.asked() > before).toBe(address.endsWith('/remote.git'))
      expect(calls()).toBe('')
    }
    // A program of the repository's choosing, instead of any address.
    follow('chosen', url)
    git(mine, 'config', 'remote.chosen.vcs', 'mine')
    program('git-remote-mine')
    expect(await checkRemote(mine, { ...asking, PATH: `${base}:${env.PATH}` })).toBe(false)
    expect(calls()).toBe('')
    git(mine, 'config', 'branch.main.remote', 'origin')
    // The count still goes by what git knows, and a click asks as git is set up to.
    expect(await upstreamStatus(mine, asking)).toEqual({ ahead: 0, behind: 0 })
    git(mine, 'remote', 'set-url', 'origin', url)
    expect(await pullFastForward(mine, asking)).toMatchObject({
      message: NOT_GOT,
    })
    expect(calls()).toContain('keychain get')
    expect(calls()).toContain('github get')
    expect(calls()).toContain('git-askpass')
    git(mine, 'remote', 'set-url', 'origin', 'git@127.0.0.1:me/app.git')
    await pullFastForward(mine, asking)
    expect(calls()).toContain('git@127.0.0.1 git-upload-pack')
  })

  test('leaves a server on the local network, or one that wants a certificate, for a click', async () => {
    const { mine, push, serve } = makeClones()
    const { url, asked } = await serve()
    push({ 'page.html': 'two' })
    git(mine, 'config', `http.${url}.sslCert`, 'mine.pem')
    expect(await checkRemote(mine, env)).toBe(false)
    git(mine, 'config', '--unset', `http.${url}.sslCert`)
    // The proxy answers for an address that is never contacted.
    git(mine, 'config', 'http.proxy', url)
    git(mine, 'remote', 'set-url', 'origin', 'http://192.0.2.1/remote.git')
    setSystemTime(new Date(Date.now() + CHECK_EVERY_MS))
    expect(await checkRemote(mine, env)).toBe(false)
    expect(asked()).toBe(0)
    expect(await pullFastForward(mine, env)).toEqual(GOT)
    expect(asked()).toBe(1)
  })

  unixTest('runs no program that the repository’s config names', async () => {
    const { base, remote, mine, push, serve } = makeClones()
    await serve()
    push({ 'page.html': 'two' })
    const { program, calls } = recorder(base)
    for (const event of ['reference-transaction', 'post-index-change', 'pre-auto-gc']) {
      git(mine, 'config', `hook.my.${event}.event`, event)
      git(mine, 'config', `hook.my.${event}.command`, program(event))
      symlinkSync(program(`file-${event}`), join(mine, '.git/hooks', event))
    }
    git(base, 'clone', '--quiet', '--bare', remote, 'alternate.git')
    write(mine, '.git/objects/info/alternates', `${join(base, 'alternate.git/objects')}\n`)
    git(mine, 'config', 'core.alternateRefsCommand', program('refs'))
    push({ 'page.html': 'three' })
    expect(await checkRemote(mine, env)).toBe(true)
    expect(await upstreamStatus(mine, env)).toEqual({ ahead: 0, behind: 2 })
    expect(calls()).toBe('')
    // One that can't be turned off by name leaves it for a click.
    git(mine, 'config', 'hook.a=b.event', 'reference-transaction')
    git(mine, 'config', 'hook.a=b.command', program('named'))
    setSystemTime(new Date(Date.now() + CHECK_EVERY_MS))
    expect(await checkRemote(mine, env)).toBe(false)
    expect(calls()).toBe('')
  })

  test('changes nothing that’s saved: no cookie, and no refs from a bundle', async () => {
    const { base, theirs, mine, push, serve } = makeClones()
    const { url } = await serve()
    push({ 'page.html': 'two' })
    git(theirs, 'bundle', 'create', '--quiet', join(base, 'all.bundle'), 'main')
    git(mine, 'config', 'fetch.bundleURI', `${url}/all.bundle`)
    const site = createServer(async (req, res) => {
      const answer = await fetch(url + req.url)
      const signOut = 'session=; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/'
      res.writeHead(answer.status, { 'set-cookie': signOut })
      res.end(Buffer.from(await answer.arrayBuffer()))
    })
    await once(site.listen(0, '127.0.0.1'), 'listening')
    cleanups.push(() => site.close())
    const address = `http://127.0.0.1:${(site.address() as AddressInfo).port}/`
    git(mine, 'remote', 'set-url', 'origin', `${address}remote.git`)
    const cookies = join(base, 'cookies')
    const saved = '127.0.0.1\tFALSE\t/\tFALSE\t2147483647\tsession\tmine\n'
    writeFileSync(cookies, `# Netscape HTTP Cookie File\n${saved}`)
    git(mine, 'config', 'http.cookieFile', cookies)
    git(mine, 'config', 'http.saveCookies', 'true')
    const before = refs(mine)
    expect(await checkRemote(mine, env)).toBe(true)
    expect(await upstreamStatus(mine, env)).toEqual({ ahead: 0, behind: 1 })
    expect(refs(mine)).toBe(before)
    expect(readFileSync(cookies, 'utf8')).toContain(saved)
    // On for this address: git goes by that, whatever else it's told.
    git(mine, 'config', `http.${address}.saveCookies`, 'true')
    push({ 'page.html': 'three' })
    setSystemTime(new Date(Date.now() + CHECK_EVERY_MS))
    expect(await checkRemote(mine, env)).toBe(false)
    expect(readFileSync(cookies, 'utf8')).toContain(saved)
  })

  test('goes through a proxy only if it’s on this computer or the internet', async () => {
    const { base, mine } = makeClones()
    const { own, set, unset } = userConfig(base)
    const goes = async (url: string, config: [string, string][], extra: NodeJS.ProcessEnv = {}) => {
      git(mine, 'remote', 'set-url', 'origin', url)
      for (const [key, value] of config) set(key, value)
      const quiet = await quietRemote(reads(mine, own), 'origin', { ...own, ...extra })
      for (const [key] of config) unset(key)
      return quiet !== null
    }
    const hub = 'https://github.com/me/app.git'
    const near = 'http://192.168.1.50:3128'
    for (const url of [hub, 'https://1.1.1.1/app.git']) {
      expect(await goes(url, [])).toBe(true)
      for (const proxy of [near, 'me:pw@10.0.0.2:3128', 'socks5h://proxy.local', 'proxy', '::']) {
        expect([proxy, await goes(url, [['http.proxy', proxy]])]).toEqual([proxy, false])
        expect(await goes(url, [['remote.origin.proxy', proxy]])).toBe(false)
        expect(await goes(url, [], { HTTPS_PROXY: proxy })).toBe(false)
        expect(await goes(url, [], { all_proxy: proxy })).toBe(false)
      }
      for (const proxy of ['http://localhost:8080', '127.0.0.1:8080', 'socks5://1.1.1.1:1080']) {
        expect([proxy, await goes(url, [['http.proxy', proxy]])]).toEqual([proxy, true])
        expect(await goes(url, [], { https_proxy: proxy })).toBe(true)
      }
    }
    // Git goes by the most particular one: for the address, then the remote.
    expect(await goes(hub, [['http.https://github.com.proxy', near]])).toBe(false)
    expect(await goes(hub, [['http.https://example.com.proxy', near]])).toBe(true)
    expect(await goes(hub, [['http.proxy', '']], { https_proxy: near })).toBe(true)
    const both: [string, string][] = [
      ['http.proxy', near],
      ['remote.origin.proxy', '127.0.0.1:1'],
    ]
    expect(await goes(hub, both)).toBe(true)
    expect(await goes(hub, [['http.curloptResolve', 'github.com:443:192.168.1.2']])).toBe(false)
  })

  test('goes by the user’s settings for the connection, and leaves the project’s for a click', async () => {
    const { base, mine } = makeClones()
    const { own, set, unset } = userConfig(base)
    const goes = async (extra: NodeJS.ProcessEnv = {}) =>
      (await quietRemote(reads(mine, own), 'origin', { ...own, ...extra })) !== null
    git(mine, 'remote', 'set-url', 'origin', 'https://github.com/me/app.git')
    git(mine, 'config', 'extensions.worktreeConfig', 'true')
    git(mine, 'config', 'include.path', 'included')
    // Anything else the project says about http is no matter.
    git(mine, 'config', 'http.postBuffer', '1000000')
    git(mine, 'config', 'http.https://ssl.example.com/.userAgent', 'mine')
    expect(await goes()).toBe(true)
    const settings = [
      ['http.proxy', 'http://127.0.0.1:8080'],
      ['http.https://github.com.proxy', '1.1.1.1:8080'],
      ['remote.origin.proxy', '127.0.0.1:8080'],
      ['http.proxyAuthMethod', 'ntlm'],
      ['remote.origin.proxyAuthMethod', 'negotiate'],
      ['http.proxySSLCAInfo', 'ca.pem'],
      ['http.sslCAInfo', 'ca.pem'],
      ['http.https://github.com/.sslCAPath', 'ca'],
      ['http.sslBackend', 'openssl'],
      ['http.sslCipherList', 'NULL'],
      ['http.schannelUseSSLCAInfo', 'true'],
      ['http.pinnedPubkey', 'sha256//AAAA'],
    ] as const
    for (const [key, value] of settings) {
      set(key, value)
      expect([key, await goes()]).toEqual([key, true])
      unset(key)
      for (const where of [['--local'], ['--worktree'], ['--file', '.git/included']]) {
        git(mine, 'config', ...where, key, value)
        expect([key, where, await goes()]).toEqual([key, where, false])
        git(mine, 'config', ...where, '--unset', key)
      }
    }
    // A certificate nobody looks at says nothing, whoever turned that off.
    for (const off of ['false', 'no', 'off', '0', '']) {
      set('http.https://github.com.sslVerify', off)
      expect([off, await goes()]).toEqual([off, false])
    }
    set('http.https://github.com.sslVerify', 'yes')
    expect(await goes()).toBe(true)
    expect(await goes({ GIT_SSL_NO_VERIFY: '1' })).toBe(false)
    git(mine, 'config', 'http.sslVerify', 'false')
    expect(await goes()).toBe(false)
  })

  test('asks once for a repository, whichever tab or worktree wants to know', async () => {
    const { base, theirs, mine, push, publish, serve } = makeClones()
    git(theirs, 'push', '--quiet', 'origin', 'main:feat')
    git(mine, 'fetch', '--quiet')
    const other = join(base, 'other')
    git(mine, 'worktree', 'add', '--quiet', '-b', 'feat', other, 'origin/feat')
    const { asked } = await serve()
    push({ 'page.html': 'two' })
    commit(theirs, { 'page.html': 'three' })
    publish('origin', 'main:feat')
    const lib = join(mine, 'lib')
    await Promise.all([mine, lib, other, mine].map((root) => checkRemote(root, env)))
    // Once for the branches, and once for their commits.
    expect(asked()).toBe(2)
    expect(await upstreamStatus(mine, env)).toEqual({ ahead: 0, behind: 1 })
    expect(await upstreamStatus(lib, env)).toEqual({ ahead: 0, behind: 1 })
    expect(await upstreamStatus(other, env)).toEqual({ ahead: 0, behind: 2 })
    expect(await checkRemote(other, env)).toBe(false)
    expect(asked()).toBe(2)
    setSystemTime(new Date(Date.now() + CHECK_EVERY_MS))
    expect(await checkRemote(other, env)).toBe(true)
    expect(asked()).toBe(3)
    // Cleaned up by the user's own git, the commits are downloaded again.
    git(mine, 'gc', '--quiet', '--prune=now')
    expect(await upstreamStatus(mine, env)).toEqual({ ahead: 0, behind: 0 })
    setSystemTime(new Date(Date.now() + CHECK_EVERY_MS))
    expect(await checkRemote(mine, env)).toBe(true)
    expect(await upstreamStatus(mine, env)).toEqual({ ahead: 0, behind: 1 })
  })

  test('leaves a remote that keeps failing alone for longer each time, until a pull works', async () => {
    const { mine, push, serve } = makeClones()
    const served = await serve()
    const url = git(mine, 'remote', 'get-url', 'origin')
    git(mine, 'remote', 'set-url', 'origin', `${url}-moved`)
    let now = Date.now()
    setSystemTime(new Date(now))
    const tries: number[] = []
    for (let i = 0; i < 25; i++) {
      const before = served.asked()
      await checkRemote(mine, env)
      if (served.asked() > before) tries.push(i)
      now += CHECK_EVERY_MS
      setSystemTime(new Date(now))
    }
    // 5 minutes later, then 20 and 80.
    expect(tries).toEqual([0, 1, 5, 21])
    git(mine, 'remote', 'set-url', 'origin', url)
    push({ 'page.html': 'two' })
    expect(await pullFastForward(mine, env)).toEqual(GOT)
    push({ 'page.html': 'three' })
    setSystemTime(new Date(now + CHECK_EVERY_MS))
    expect(await checkRemote(mine, env)).toBe(true)
    expect(await upstreamStatus(mine, env)).toEqual({ ahead: 0, behind: 1 })
  })

  test('one stopped with its project doesn’t count as a failure', async () => {
    const { mine, push, serve } = makeClones()
    const served = await serve()
    push({ 'page.html': 'two' })
    served.hold()
    const closing = new AbortController()
    const checking = checkRemote(mine, env, closing.signal)
    await served.waiting()
    closing.abort()
    expect(await checking).toBe(false)
    served.release()
    expect(await checkRemote(mine, env)).toBe(true)
    expect(await upstreamStatus(mine, env)).toEqual({ ahead: 0, behind: 1 })
  })
})

/** Later than any wait between two checks but the one for a sign-in that didn't work. */
const muchLater = () => setSystemTime(new Date(Date.now() + 1000 * CHECK_EVERY_MS))

/**
 * Has `mine` follow https://github.com/remote.git, which is `served`: git gets there through a
 * proxy that goes nowhere else, whatever is asked of it. `visits` are the hosts it was asked for,
 * and `own` is the environment in which the user has all this set up.
 */
async function asGitHub(base: string, mine: string, served: GitRemote) {
  const [key, cert] = [join(base, 'key.pem'), join(base, 'cert.pem')]
  const request = ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=github.com']
  const named = ['-addext', 'subjectAltName=DNS:github.com']
  execFileSync('openssl', [...request, ...named, '-keyout', key, '-out', cert], { stdio: 'pipe' })
  const through = (from: Duplex, port: number) => {
    const to = connect(port, '127.0.0.1')
    from.on('error', () => to.destroy())
    to.on('error', () => from.destroy())
    from.pipe(to).pipe(from)
  }
  const listen = async (server: ReturnType<typeof createServer>) => {
    await once(server.listen(0, '127.0.0.1'), 'listening')
    cleanups.push(() => server.close())
    return (server.address() as AddressInfo).port
  }
  const secure = { key: readFileSync(key), cert: readFileSync(cert) }
  const site = createTlsServer(secure, (socket) =>
    through(socket, Number(new URL(served.url).port)),
  )
  const port = await listen(site as unknown as ReturnType<typeof createServer>)
  const visits: string[] = []
  const proxy = createServer((_, res) => res.writeHead(502).end())
  proxy.on('connect', ({ url }, socket) => {
    visits.push(url ?? '')
    socket.write('HTTP/1.1 200 OK\r\n\r\n')
    through(socket, port)
  })
  const user = userConfig(base)
  const address = `http://127.0.0.1:${await listen(proxy)}`
  user.set('http.proxy', address)
  user.set('http.sslCAInfo', cert)
  git(mine, 'remote', 'set-url', 'origin', 'https://github.com/remote.git')
  return { ...user, visits, cert, proxy: address }
}

describe('checking a private repository unasked', () => {
  unixTest('signs in with what’s saved, and leaves that alone when it’s out of date', async () => {
    const { base, mine, push, serve } = makeClones()
    const served = await serve()
    const { visits, own } = await asGitHub(base, mine, served)
    const saved = join(base, 'saved')
    writeFileSync(saved, 'https://me:right@github.com\nhttps://me:other@example.com\n')
    git(mine, 'config', 'credential.helper', `store --file=${saved}`)
    push({ 'page.html': 'two' })
    served.lock('right')
    const before = lstatSync(saved)
    expect(await checkRemote(mine, own)).toBe(true)
    expect(await upstreamStatus(mine, own)).toEqual({ ahead: 0, behind: 1 })

    // Git has every helper delete what the remote turned down.
    served.lock('changed')
    muchLater()
    expect(await checkRemote(mine, own)).toBe(false)
    expect(lstatSync(saved).ino).toBe(before.ino)
    expect(lstatSync(saved).mtimeMs).toBe(before.mtimeMs)
    expect(readFileSync(saved, 'utf8')).toContain('https://me:right@github.com\n')

    // It isn't tried again until a pull has worked.
    const tried = visits.length
    muchLater()
    expect(await checkRemote(mine, own)).toBe(false)
    expect(visits.length).toBe(tried)
    writeFileSync(saved, 'https://me:changed@github.com\n')
    expect(await pullFastForward(mine, own)).toEqual(GOT)
    push({ 'page.html': 'three' })
    muchLater()
    expect(await checkRemote(mine, own)).toBe(true)
    expect(await upstreamStatus(mine, own)).toEqual({ ahead: 0, behind: 1 })
    expect(new Set(visits)).toEqual(new Set(['github.com:443']))
  })

  unixTest('asks GitHub’s own command, and only to look a sign-in up', async () => {
    const { base, mine, push, serve } = makeClones()
    const served = await serve()
    const { own } = await asGitHub(base, mine, served)
    const { program, calls } = recorder(base)
    const gh = join(base, 'gh')
    const calling = `echo "gh $*" >> "${join(base, 'calls')}"`
    writeFileSync(gh, `#!/bin/sh\n${calling}\necho username=me\necho password=right\n`)
    chmodSync(gh, 0o755)
    // As `gh auth setup-git` leaves it: the others are for every host but GitHub.
    git(mine, 'config', 'credential.helper', program('keychain'))
    git(mine, 'config', 'credential.https://example.com.helper', program('example'))
    git(mine, 'config', '--add', 'credential.https://github.com.helper', '')
    git(
      mine,
      'config',
      '--add',
      'credential.https://github.com.helper',
      `!${gh} auth git-credential`,
    )
    push({ 'page.html': 'two' })
    served.lock('right')
    expect(await checkRemote(mine, own)).toBe(true)
    expect(await upstreamStatus(mine, own)).toEqual({ ahead: 0, behind: 1 })
    served.lock('changed')
    muchLater()
    expect(await checkRemote(mine, own)).toBe(false)
    expect(new Set(calls().trim().split('\n'))).toEqual(new Set(['gh auth git-credential get']))
  })

  unixTest('doesn’t go there at all with a helper that could ask', async () => {
    const { base, mine, serve } = makeClones()
    const { visits, own } = await asGitHub(base, mine, await serve())
    const { program, calls } = recorder(base)
    for (const [key, helper] of [
      ['credential.helper', program('keychain')],
      ['credential.helper', `!${program('op')} plugin run -- gh auth git-credential`],
      ['credential.helper', `store; ${program('more')}`],
      ['credential.helper', 'libsecret'],
      ['credential.https://github.com.helper', `!${program('glab')} auth git-credential`],
      ['credential.https://github.com/me.helper', 'store'],
      ['credential.https://*.com.helper', 'store'],
      ['credential.credentialStore', 'cache'],
    ] as const) {
      git(mine, 'config', key, helper)
      muchLater()
      expect(await checkRemote(mine, own)).toBe(false)
      git(mine, 'config', '--unset', key)
    }
    expect(visits).toEqual([])
    expect(calls()).toBe('')
    muchLater()
    expect(await checkRemote(mine, own)).toBe(true)
    expect(visits.length).toBeGreaterThan(0)
  })

  test('knows which helpers answer without asking, on each system', () => {
    const uses = (platform: NodeJS.Platform, host: string, apple = true) =>
      ['osxkeychain', '/usr/local/share/gcm-core/git-credential-manager', 'manager', 'wincred'].map(
        (helper) => helperUse(helper, host, apple, platform),
      )
    expect(uses('darwin', 'github.com')).toEqual(['get', 'get', null, null])
    expect(uses('darwin', 'gitlab.com')).toEqual(['get', 'without', null, null])
    // Another git's helper: macOS asks about it anew after each update.
    expect(uses('darwin', 'github.com', false)).toEqual(['without', 'get', null, null])
    expect(uses('win32', 'github.com')).toEqual([null, null, 'get', 'get'])
    expect(uses('win32', 'bitbucket.org')).toEqual([null, null, 'without', 'get'])
    expect(uses('linux', 'github.com')).toEqual([null, null, null, null])
    for (const [helper, use] of [
      ['store', 'get'],
      ['store --file ~/.git-credentials', 'get'],
      ['cache --timeout=3600', 'get'],
      ['!gh auth git-credential', 'get'],
      ['!/opt/homebrew/bin/gh auth git-credential', 'get'],
      ["!'C:\\Program Files\\GitHub CLI\\gh.exe' auth git-credential", 'get'],
      ['libsecret', null],
      ['1password', null],
      ['/opt/homebrew/bin/git-credential-osxkeychain', null],
      ['!not-gh auth git-credential', null],
      ['!./gh auth git-credential', null],
      ['!tools/gh auth git-credential', null],
      ["!'./gh' auth git-credential", null],
      ["!'tools\\gh.exe' auth git-credential", null],
      ["!'/Applications/My Tools/gh' auth git-credential", 'get'],
      ['!gh auth git-credential; op', null],
      ["!'/bin/gh' auth login", null],
      ['cache --timeout=1; op', null],
    ] as const)
      expect([helper, helperUse(helper, 'github.com', true)]).toEqual([helper, use])
  })
})

describe('a click on a private repository', () => {
  /** `mine` is on GitHub, where the user has a sign-in saved, and there's a commit to get. */
  async function signedIn() {
    const clones = makeClones()
    const served = await clones.serve()
    const { mine, base } = clones
    const github = await asGitHub(base, mine, served)
    const saved = join(base, 'saved')
    writeFileSync(saved, 'https://me:right@github.com\n')
    github.set('credential.helper', `store --file=${saved}`)
    clones.push({ 'page.html': 'two' })
    served.lock('right')
    return { ...clones, ...github, served }
  }

  unixTest('stops where the project’s own config says how GitHub is checked', async () => {
    const { base, mine, own, set, unset, visits, cert } = await signedIn()
    git(mine, 'config', 'extensions.worktreeConfig', 'true')
    git(mine, 'config', 'include.path', 'included')
    const before = [head(mine), refs(mine), files(mine)]
    const stopped = async (host = 'GitHub') => {
      const outcome = await pullFastForward(mine, own)
      expect(outcome).toEqual({
        ok: false,
        message: NOT_GOT,
        detail: `This project’s git settings change how Gui checks that it’s really talking to ${host}, so Gui didn’t sign in. Nothing in your files changed.\n\nPull in a terminal if you trust those settings.`,
      })
      expect(visits).toEqual([])
    }
    for (const [key, value] of [
      ['http.sslVerify', 'false'],
      ['http.https://github.com/.sslVerify', ''],
      ['http.sslCAInfo', cert],
      ['http.sslCAPath', base],
      ['http.sslBackend', 'openssl'],
      ['http.schannelCheckRevoke', 'false'],
      ['http.pinnedPubkey', 'sha256//AAAA'],
    ] as const) {
      for (const where of [['--local'], ['--worktree'], ['--file', '.git/included']]) {
        git(mine, 'config', ...where, key, value)
        await stopped()
        git(mine, 'config', ...where, '--unset', key)
      }
    }
    git(mine, 'config', 'http.sslVerify', 'false')
    for (const [url, host] of [
      ['https://me@www.GitHub.com/me/app', 'GitHub'],
      ['http://github.com/me/app.git', 'GitHub'],
      ['https://gitlab.com/me/app.git', 'GitLab'],
      ['https://bitbucket.org/me/app.git', 'Bitbucket'],
    ] as const) {
      git(mine, 'remote', 'set-url', 'origin', url)
      await stopped(host)
    }
    // As the user's git rewrites the address.
    git(mine, 'remote', 'set-url', 'origin', 'hub:remote.git')
    set('url.https://github.com/.insteadOf', 'hub:')
    await stopped()
    unset('url.https://github.com/.insteadOf')
    expect([head(mine), refs(mine), files(mine)]).toEqual(before)

    git(mine, 'remote', 'set-url', 'origin', 'https://github.com/remote.git')
    git(mine, 'config', '--unset', 'http.sslVerify')
    expect(await pullFastForward(mine, own)).toEqual(GOT)
  })

  unixTest('goes through the project’s own proxy, and by the user’s settings', async () => {
    const { mine, own, set, unset, push, proxy } = await signedIn()
    // A company's proxy, set for this project only.
    unset('http.proxy')
    git(mine, 'config', 'http.proxy', proxy)
    git(mine, 'config', 'http.proxyAuthMethod', 'basic')
    git(mine, 'config', 'http.proxySSLCAInfo', 'ca.pem')
    // Git checks unless it's told not to.
    git(mine, 'config', 'http.sslVerify', 'true')
    expect(await pullFastForward(mine, own)).toEqual(GOT)
    git(mine, 'config', '--unset', 'http.sslVerify')
    git(mine, 'config', 'remote.origin.proxy', proxy)
    push({ 'page.html': 'three' })
    expect(await pullFastForward(mine, own)).toEqual(GOT)
    set('http.sslVerify', 'false')
    set('http.schannelCheckRevoke', 'false')
    push({ 'page.html': 'four' })
    expect(await pullFastForward(mine, own)).toEqual(GOT)
  })

  unixTest('keeps the sign-in when another server sends git on to GitHub', async () => {
    const { mine, own, push } = await signedIn()
    const hop = createServer(({ url }, res) =>
      res.writeHead(302, { location: `https://github.com${url}` }).end(),
    )
    await once(hop.listen(0, '127.0.0.1'), 'listening')
    cleanups.push(() => hop.close())
    const { port } = hop.address() as AddressInfo
    git(mine, 'remote', 'set-url', 'origin', `http://127.0.0.1:${port}/remote.git`)
    const direct = { ...own, NO_PROXY: '127.0.0.1' }
    expect(await pullFastForward(mine, direct)).toEqual(GOT)
    push({ 'page.html': 'three' })
    git(mine, 'config', 'http.sslVerify', 'false')
    const outcome = await pullFastForward(mine, direct)
    expect(detail(outcome)).toContain("could not read Username for 'https://github.com'")
    expect(read(mine, 'page.html')).toBe('two')
  })

  test('gets commits from any other server, however the project has it checked', async () => {
    const { mine, push, serve } = makeClones()
    await serve()
    push({ 'page.html': 'two' })
    git(mine, 'config', 'http.sslVerify', 'false')
    git(mine, 'config', 'http.sslCAInfo', 'company.pem')
    expect(await pullFastForward(mine, env)).toEqual(GOT)
  })
})

const SSH = '/usr/bin/ssh'

describe.skipIf(WINDOWS || !existsSync(SSH))('checking over SSH unasked', () => {
  function withSsh() {
    const clones = makeClones()
    const { base, mine, remote, push } = clones
    const config = join(base, 'ssh_config')
    const calls = join(base, 'connections')
    const bin = join(base, 'bin')
    mkdirSync(bin)
    writeFileSync(
      join(bin, 'ssh'),
      `#!/bin/sh
if [ "$1" = -G ]; then exec ${SSH} -F "${config}" "$@"; fi
for each; do echo "$each"; done >> "${calls}"
exec sh -c "$each"
`,
    )
    chmodSync(join(bin, 'ssh'), 0o755)
    writeFileSync(config, '')
    push({ 'page.html': 'two' })
    git(mine, 'remote', 'set-url', 'origin', `git@github.com:${remote}`)
    const connections = () => (existsSync(calls) ? readFileSync(calls, 'utf8').split('\n') : [])
    return { ...clones, config, connections, env: { ...env, PATH: `${bin}:${env.PATH}` } }
  }

  test('uses key files, and asks, runs and saves nothing, whatever the user’s config says', async () => {
    const { base, mine, remote, config, connections, env } = withSsh()
    writeFileSync(
      config,
      `Host work
  HostName github.com
  Port 22
  IdentityFile ~/.ssh/work
Match host github.com
  BatchMode no
  StrictHostKeyChecking accept-new
  UpdateHostKeys yes
  CheckHostIP yes
  AddKeysToAgent yes
  ControlMaster auto
  ControlPath ${base}/shared
  PKCS11Provider ${base}/card.so
  KnownHostsCommand ${base}/hosts
  PermitLocalCommand yes
  LocalCommand touch ${base}/ran
  LocalForward 9999 localhost:9999
  ForwardAgent yes
`,
    )
    git(mine, 'remote', 'set-url', 'origin', `ssh://git@work:22${remote}`)
    expect(await checkRemote(mine, env)).toBe(true)
    expect(await upstreamStatus(mine, env)).toEqual({ ahead: 0, behind: 1 })
    const args = connections()
    const given = args.slice(0, args.indexOf('git@work'))
    // What the real ssh makes of it all.
    const settings = execFileSync(SSH, ['-G', '-F', config, ...given, 'git@work'], {
      encoding: 'utf8',
      stdio: 'pipe',
    })
    for (const line of [
      'hostname github.com',
      'identityfile ~/.ssh/work',
      'batchmode yes',
      'stricthostkeychecking true',
      'updatehostkeys false',
      'checkhostip no',
      'addkeystoagent false',
      'controlmaster false',
      'identitiesonly yes',
      'identityagent none',
      'preferredauthentications publickey',
      'permitlocalcommand no',
      'clearallforwardings yes',
      'forwardagent no',
      'forwardx11 no',
    ])
      expect(settings).toContain(`${line}\n`)
    expect(settings).not.toMatch(/^(controlpath|pkcs11provider|knownhostscommand) /m)
    expect(settings).toMatch(/^pubkeyacceptedalgorithms .*ssh-ed25519/m)
    expect(settings).not.toMatch(/^pubkeyacceptedalgorithms .*sk-/m)
    expect(existsSync(join(base, 'ran'))).toBe(false)
  })

  test('doesn’t connect with another agent, a proxy, a command or another host in play', async () => {
    const { base, mine, config, connections, env } = withSsh()
    const elsewhere = join(base, 'agent.sock')
    writeFileSync(elsewhere, '')
    const ran = join(base, 'ran')
    const set = 'Host github.com\n  '
    for (const [settings, extra] of [
      [`${set}IdentityAgent ${elsewhere}`, {}],
      [`${set}IdentityAgent ~/.1password/agent.sock`, {}],
      ['', { SSH_AUTH_SOCK: elsewhere }],
      ['', { SSH_AUTH_SOCK: join(base, 'gone.sock') }],
      [`${set}ProxyJump bastion`, {}],
      [`${set}ProxyCommand touch ${ran}`, {}],
      [`Match originalhost github.com exec "touch ${ran}"\n  User git`, {}],
      [`${set}HostName git.example.com`, {}],
      ['not a setting', {}],
      ['', { GIT_SSH: join(base, 'bin/ssh') }],
      ['', { GIT_SSH_COMMAND: 'ssh -v' }],
    ] as const) {
      writeFileSync(config, `${settings}\n`)
      muchLater()
      expect([settings, await checkRemote(mine, { ...env, ...extra })]).toEqual([settings, false])
    }
    writeFileSync(config, '')
    git(mine, 'config', 'core.sshCommand', 'ssh -v')
    muchLater()
    expect(await checkRemote(mine, env)).toBe(false)
    git(mine, 'config', '--unset', 'core.sshCommand')
    expect(connections()).toEqual([])
    expect(existsSync(ran)).toBe(false)
    muchLater()
    expect(await checkRemote(mine, { ...env, SSH_AUTH_SOCK: '' })).toBe(true)
  })

  test.if(process.platform === 'darwin')(
    'uses macOS’s own agent, unless another took its place',
    async () => {
      const { base, mine, connections, env } = withSsh()
      const folder = mkdtempSync('/private/tmp/com.apple.launchd.gui-test-')
      cleanups.push(() => rmSync(folder, { recursive: true, force: true }))
      const own = join(folder, 'Listeners')
      // 1Password's guide has people link its agent there.
      writeFileSync(join(base, 'agent.sock'), '')
      symlinkSync(join(base, 'agent.sock'), own)
      expect(await checkRemote(mine, { ...env, SSH_AUTH_SOCK: own })).toBe(false)
      expect(connections()).toEqual([])
      rmSync(own)
      writeFileSync(own, '')
      muchLater()
      expect(await checkRemote(mine, { ...env, SSH_AUTH_SOCK: own })).toBe(true)
      expect(connections()).toContain(`IdentityAgent=${own}`)
    },
  )
})

describe('the count', () => {
  test('is null without an upstream on a remote, a branch, a commit or a repository', async () => {
    const { base, mine } = makeClones()
    git(mine, 'checkout', '--quiet', '-b', 'own')
    expect(await upstreamStatus(mine, env)).toBeNull()
    // Follows a branch on this computer, not a remote one.
    git(mine, 'branch', '--quiet', '--set-upstream-to=main')
    expect(await upstreamStatus(mine, env)).toBeNull()
    git(mine, 'checkout', '--quiet', '--detach')
    expect(await upstreamStatus(mine, env)).toBeNull()
    git(mine, 'checkout', '--quiet', '--orphan', 'empty')
    expect(await upstreamStatus(mine, env)).toBeNull()
    expect(await upstreamStatus(base, env)).toBeNull()
  })

  test('is null in a shallow clone, where git can count commits the branch has', async () => {
    const { base, remote, theirs, publish } = makeClones()
    commit(theirs, { 'page.html': 'two' })
    publish()
    const shallow = join(base, 'shallow')
    git(base, 'clone', '--quiet', '--depth', '1', pathToFileURL(remote).href, shallow)
    git(theirs, 'checkout', '--quiet', '-b', 'side', 'HEAD~1')
    commit(theirs, { 'side.js': 'one' })
    git(theirs, 'checkout', '--quiet', 'main')
    git(theirs, 'merge', '--quiet', '--no-ff', '-m', 'merge', 'side')
    publish()
    git(shallow, 'fetch', '--quiet')
    expect(git(shallow, 'rev-list', '--count', 'HEAD..@{upstream}')).toBe('3')
    expect(await upstreamStatus(shallow, env)).toBeNull()
  })

  test('is right in a partial clone, without downloading anything for it', async () => {
    const { base, remote, mine: _, push } = makeClones()
    git(remote, 'config', 'uploadpack.allowFilter', 'true')
    const partial = join(base, 'partial')
    git(base, 'clone', '--quiet', '--filter=blob:none', pathToFileURL(remote).href, partial)
    push({ 'page.html': 'two' })
    git(partial, 'fetch', '--quiet')
    expect(await upstreamStatus(partial, env)).toEqual({ ahead: 0, behind: 1 })
    expect(await pullFastForward(partial, env)).toEqual(GOT)
    expect(read(partial, 'page.html')).toBe('two')
  })

  test('is for a project its repository has, not for one in a folder above that ignores it', async () => {
    const { mine, push } = makeClones()
    push({ 'page.html': 'two' })
    git(mine, 'fetch', '--quiet')
    expect(await upstreamStatus(join(mine, 'lib'), env)).toEqual({ ahead: 0, behind: 1 })
    write(mine, 'projects/app/index.html', 'mine')
    expect(await upstreamStatus(join(mine, 'projects/app'), env)).toBeNull()
  })

  test('is nothing with a merge half done, or once the remote branch is deleted or renamed', async () => {
    const { remote, theirs, mine, push, publish, serve } = makeClones()
    git(remote, 'config', 'receive.denyDeleteCurrent', 'ignore')
    push({ 'page.html': 'two' })
    git(mine, 'fetch', '--quiet')
    write(mine, '.git/MERGE_HEAD', `${head(mine)}\n`)
    expect(await upstreamStatus(mine, env)).toEqual({ ahead: 0, behind: 0 })
    expect(await pullFastForward(mine, env)).toMatchObject({
      message: 'Git is in the middle of something',
    })
    rmSync(join(mine, '.git/MERGE_HEAD'))
    expect(await upstreamStatus(mine, env)).toEqual({ ahead: 0, behind: 1 })

    await serve()
    git(theirs, 'push', '--quiet', 'origin', 'main:trunk')
    publish('--delete', 'origin', 'main')
    setSystemTime(new Date(Date.now() + CHECK_EVERY_MS))
    expect(await checkRemote(mine, env)).toBe(true)
    expect(await upstreamStatus(mine, env)).toEqual({ ahead: 0, behind: 0 })
    expect(await pullFastForward(mine, env)).toMatchObject({
      message: 'The online copy of this branch is gone',
    })
    expect(read(mine, 'page.html')).toBe('one')
  })

  test('after a force-push says both sides, and a pull leaves the branch alone', async () => {
    const { theirs, mine, publish, serve } = makeClones()
    await serve()
    commit(theirs, { 'page.html': 'two' })
    git(theirs, 'commit', '--quiet', '--amend', '-m', 'rewritten')
    git(
      theirs,
      'reset',
      '--quiet',
      '--soft',
      git(theirs, 'commit-tree', '-m', 'new root', 'HEAD^{tree}'),
    )
    publish('--force')
    expect(await checkRemote(mine, env)).toBe(true)
    expect(await upstreamStatus(mine, env)).toEqual({ ahead: 1, behind: 1 })
    expect(await pullFastForward(mine, env)).toMatchObject({
      message: 'Your branch has commits of its own',
    })
    expect(read(mine, 'page.html')).toBe('one')
  })
})

describe('pullFastForward', () => {
  test('moves the branch forward, keeping changes that are not in the way', async () => {
    const { theirs, mine, push, publish } = makeClones()
    git(theirs, 'tag', 'v1')
    git(theirs, 'push', '--quiet', 'origin', 'main:other')
    publish('--tags')
    git(mine, 'config', 'fetch.prune', 'true')
    git(mine, 'config', 'remote.origin.tagOpt', '--tags')
    git(mine, 'update-ref', 'refs/remotes/origin/gone', 'HEAD')
    write(mine, 'notes.txt', 'mine')
    write(mine, 'a.css', 'mine')
    push({ 'page.html': 'one and a half' })
    push({ 'page.html': 'two', 'new/file.js': 'two' })
    const found: [number, string][] = []
    const outcome = await pullFastForward(join(mine, 'lib'), env, {
      found: (behind) => found.push([behind, read(mine, 'page.html')]),
    })
    expect(outcome).toEqual(GOT)
    // How many come in is known before they do.
    expect(found).toEqual([[2, 'one']])
    expect(read(mine, 'page.html')).toBe('two')
    expect(read(mine, 'new/file.js')).toBe('two')
    expect(read(mine, 'notes.txt')).toBe('mine')
    expect(read(mine, 'a.css')).toBe('mine')
    expect(await upstreamStatus(mine, env)).toEqual({ ahead: 0, behind: 0 })
    // Nothing else moved, came or went.
    const named = refs(mine)
      .split('\n')
      .map((line) => line.split(' '))
    expect(named.map(([name]) => name)).toEqual([
      'refs/heads/main',
      'refs/remotes/origin/HEAD',
      'refs/remotes/origin/gone',
      'refs/remotes/origin/main',
    ])
    expect(named.at(-1)?.[1]).toBe(head(mine))
    expect(existsSync(join(mine, '.git/FETCH_HEAD'))).toBe(false)
  })

  test('leaves a diverged branch as it is, whatever git is set up to do', async () => {
    const { mine, push } = makeClones()
    git(mine, 'config', 'pull.rebase', 'true')
    commit(mine, { 'own.txt': 'own' })
    push({ 'a.css': 'two' })
    push({ 'page.html': 'two' })
    const before = head(mine)
    const outcome = await pullFastForward(mine, env)
    expect(outcome).toMatchObject({ ok: false, message: 'Your branch has commits of its own' })
    expect(detail(outcome)).toStartWith(
      'It has a commit the online branch doesn’t have, and the online branch has 2 new ones.',
    )
    expect(detail(outcome)).toContain('Nothing in your files changed.')
    expect(head(mine)).toBe(before)
    expect(read(mine, 'page.html')).toBe('one')
  })

  test('leaves local changes in the way as they are, even with autostash on', async () => {
    const { mine, push } = makeClones()
    git(mine, 'config', 'merge.autostash', 'true')
    git(mine, 'config', 'branch.main.mergeOptions', '--autostash --squash')
    write(mine, 'page.html', 'mine')
    push({ 'page.html': 'two', 'a.css': 'two' })
    const before = head(mine)
    const outcome = await pullFastForward(mine, env)
    expect(outcome).toEqual({
      ok: false,
      message: 'Your own changes are in the way',
      detail:
        'The new commits change files that you’ve changed too, or that only you have:\n\n  page.html\n\nNothing in your files changed.\n\nAsk your agent to bring in the new commits and keep your changes.',
    })
    expect(head(mine)).toBe(before)
    expect(read(mine, 'page.html')).toBe('mine')
    expect(git(mine, 'stash', 'list')).toBe('')
    // A copy of the new version, made by hand, is still the user's.
    write(mine, 'page.html', 'two')
    expect(await pullFastForward(mine, env)).toMatchObject({ ok: false })
    expect(read(mine, 'page.html')).toBe('two')
    git(mine, 'checkout', '--quiet', 'page.html')
    expect(await pullFastForward(mine, env)).toEqual(GOT)
    expect(git(mine, 'status', '--porcelain')).toBe('')
  })

  // What the user has that no commit does, where the new commits write or delete something. Git
  // itself would take most of these.
  const sparse = (mine: string) => {
    git(mine, 'sparse-checkout', 'init', '--cone')
    git(mine, 'sparse-checkout', 'set', 'lib')
  }
  const stage = (mine: string, file: string, text = 'mine') => {
    write(mine, file, text)
    git(mine, 'add', '-Af', file)
  }
  const takes: [string, Record<string, string | null>, (mine: string) => void, string[]][] = [
    [
      'a file of theirs in a sparse checkout, also an ignored one',
      { 'notes.txt': 'two', 'lib/notes.txt': 'two', '.env': 'two', 'far/off.txt': 'two' },
      (mine) => {
        sparse(mine)
        writeFileSync(join(mine, '.git/info/exclude'), '.env\n')
        for (const file of ['notes.txt', 'lib/notes.txt', '.env', 'far/off.txt'])
          write(mine, file, 'mine')
      },
      ['.env', 'far/off.txt', 'lib/notes.txt', 'notes.txt'],
    ],
    [
      'a file in a sparse checkout where a folder comes, and a folder where a file does',
      { 'one/deep/new.txt': 'two', other: 'two' },
      (mine) => {
        sparse(mine)
        write(mine, 'one', 'mine')
        write(mine, 'other/deep/new.txt', 'mine')
      },
      ['one', 'other/deep/new.txt'],
    ],
    [
      'a staged new file where a folder comes',
      { 'nw/y': 'two' },
      (mine) => stage(mine, 'nw'),
      ['nw'],
    ],
    [
      'a staged file no longer on the disk',
      { 'nw/y': 'two' },
      (mine) => {
        stage(mine, 'nw')
        rmSync(join(mine, 'nw'))
      },
      ['nw'],
    ],
    [
      'staged work in a folder that becomes a file',
      { 'dir/one.txt': null, dir: 'two' },
      (mine) => {
        stage(mine, 'dir/one.txt')
        stage(mine, 'dir/deep/new.txt')
      },
      ['dir/deep/new.txt', 'dir/one.txt'],
    ],
    [
      'staged work in a folder both made of a file',
      { 'old.js': null, 'old.js/theirs.js': 'two' },
      (mine) => {
        rmSync(join(mine, 'old.js'))
        stage(mine, 'old.js/mine.js')
        stage(mine, 'old.js/theirs.js', 'two')
      },
      ['old.js/mine.js'],
    ],
    [
      'changes in files git was told not to look at',
      { 'a.css': 'two', 'old.js': null },
      (mine) => {
        git(mine, 'update-index', '--assume-unchanged', 'a.css')
        git(mine, 'update-index', '--skip-worktree', 'old.js')
        write(mine, 'a.css', 'mine')
        write(mine, 'old.js', 'mine')
      },
      ['a.css', 'old.js'],
    ],
    [
      'a change that keeps the file’s size and time, where git goes by those',
      { 'a.css': 'two' },
      (mine) => {
        git(mine, 'config', 'core.trustctime', 'false')
        git(mine, 'config', 'core.checkStat', 'minimal')
        // Old enough for git to go by them.
        const then = new Date(Date.now() - 60_000)
        utimesSync(join(mine, 'a.css'), then, then)
        git(mine, 'update-index', '--refresh')
        write(mine, 'a.css', 'own')
        utimesSync(join(mine, 'a.css'), then, then)
      },
      ['a.css'],
    ],
  ]
  if (!WINDOWS)
    takes.push([
      'links, for a folder or where one comes',
      { 'lib/z.js': 'two', 'nw/y': 'two' },
      (mine) => {
        renameSync(join(mine, 'lib'), `${mine}-lib`)
        symlinkSync(`${mine}-lib`, join(mine, 'lib'))
        symlinkSync('nowhere', join(mine, 'nw'))
        git(mine, 'add', 'nw')
      },
      ['lib', 'nw'],
    ])
  test.each(takes)('leaves everything as it is for %s', async (_, news, make, named) => {
    const { theirs, mine, push } = makeClones({ ...ONE, 'dir/one.txt': 'one' })
    for (const [file, text] of Object.entries(news)) if (text === null) rmSync(join(theirs, file))
    rmSync(join(theirs, 'dir'), { recursive: true, force: 'dir' in news })
    push(
      Object.fromEntries(
        Object.entries(news).flatMap(([file, text]) => (text ? [[file, text]] : [])),
      ),
    )
    make(mine)
    const state = () => [files(mine), git(mine, 'ls-files', '-s', '-v'), head(mine)]
    const before = state()
    const outcome = await pullFastForward(mine, env)
    expect(outcome).toMatchObject({ message: 'Your own changes are in the way' })
    const listed = named.map((file) => `  ${file}\n`).join('')
    expect(detail(outcome)).toContain(`\n\n${listed}\nNothing in your files changed.`)
    expect(state()).toEqual(before)
  })

  test('goes ahead beside what only the user has, and where they have the same', async () => {
    const { theirs, mine, publish } = makeClones({
      ...ONE,
      'Case.txt': 'one',
      'nw/x': 'one',
      'lines.txt': 'one\n',
    })
    git(theirs, 'mv', '-f', 'Case.txt', 'CASE.txt')
    git(theirs, 'rm', '--quiet', '-r', 'nw')
    commit(theirs, {
      nw: 'two',
      'lib/new.js': 'two',
      'far/off.txt': 'two',
      'same.txt': 'two',
      'lines.txt': 'two\n',
    })
    publish()
    sparse(mine)
    // Line endings aren't a change where git writes them itself, nor is a setting that has it
    // take every file for unchanged.
    git(mine, 'config', 'core.autocrlf', 'true')
    rmSync(join(mine, 'lines.txt'))
    git(mine, 'checkout', '--quiet', 'lines.txt')
    expect(read(mine, 'lines.txt')).toBe('one\r\n')
    git(mine, 'config', 'core.ignoreStat', 'true')
    git(mine, 'config', 'diff.autoRefreshIndex', 'false')
    write(mine, 'lib/mine.js', 'mine')
    write(mine, 'far/mine.txt', 'mine')
    stage(mine, 'nw2')
    git(mine, 'fetch', '--quiet')
    git(mine, 'checkout', '--quiet', '--ignore-skip-worktree-bits', 'origin/main', 'same.txt')
    mkdirSync(join(mine, 'nw/empty'), { recursive: true })
    expect(await pullFastForward(mine, env)).toEqual(GOT)
    expect(files(mine)).toMatchObject({
      'CASE.txt': 'one',
      'lib/new.js': 'two',
      'lib/mine.js': 'mine',
      'far/mine.txt': 'mine',
      'same.txt': 'two',
      'lines.txt': 'two\r\n',
      nw2: 'mine',
    })
  })

  test('goes by the rules for line endings where a sparse checkout left them out', async () => {
    const rules = { '.gitattributes': '*.txt text eol=crlf\n' }
    const { mine, push } = makeClones({ ...ONE, ...rules, 'lib/a.txt': 'one\n' })
    push({ 'lib/deep/.gitattributes': '*.md text eol=crlf\n', 'lib/deep/b.md': 'one\n' })
    git(mine, 'pull', '--quiet', '--ff-only')
    git(mine, 'sparse-checkout', 'init', '--no-cone')
    git(mine, 'sparse-checkout', 'set', '/lib/', '!.gitattributes')
    // Written anew, by the rules.
    rmSync(join(mine, 'lib'), { recursive: true })
    git(mine, 'checkout', '--quiet', 'lib')
    const one = { 'lib/a.txt': 'one\r\n', 'lib/deep/b.md': 'one\r\n', 'lib/z.js': 'one' }
    expect(files(mine)).toEqual({ lib: 'folder', 'lib/deep': 'folder', ...one })
    expect(git(mine, 'status', '--porcelain')).toBe('')

    push({ 'lib/a.txt': 'two\n', 'lib/deep/b.md': 'two\n' })
    write(mine, 'lib/a.txt', 'own\r\n')
    expect(detail(await pullFastForward(mine, env))).toContain('\n\n  lib/a.txt\n\n')
    write(mine, 'lib/a.txt', 'one\r\n')
    expect(await pullFastForward(mine, env)).toEqual(GOT)
    expect(files(mine)).toMatchObject({ 'lib/a.txt': 'two\r\n', 'lib/deep/b.md': 'two\r\n' })
  })

  test('takes a file for the last commit’s that is just as git wrote it, against the rules', async () => {
    const { base, remote, theirs, push } = makeClones()
    // Committed as they are, before there were rules or by someone without them.
    writeFileSync(join(theirs, '.git/info/attributes'), '* -text -ident -filter\n')
    const against: Record<string, string> = {
      'crlf.bat': 'one\r\n',
      'mixed.bat': 'one\r\none\n',
      'id.c': '$Id: one $\n',
    }
    const rules = ['*.bat text eol=crlf', '*.c ident', '*.png filter=lfs', '*.ipynb filter=strip']
    const filters = ['filter.lfs.clean=echo pointer', 'filter.lfs.smudge=cat']
    filters.push('filter.strip.clean=grep -v output', 'filter.strip.smudge=cat')
    if (!WINDOWS) Object.assign(against, { 'a.png': 'one', 'a.ipynb': 'cell\noutput one\n' })
    push({ ...against, '.gitattributes': `${rules.join('\n')}\n` })
    const clone = (name: string) => {
      const config = filters.flatMap((filter) => ['--config', filter])
      git(base, 'clone', '--quiet', ...config, remote, name)
      const root = join(base, name)
      // As after a longer checkout: git doesn’t look into files older than its index.
      const later = new Date(Date.now() + 60_000)
      utimesSync(join(root, '.git/index'), later, later)
      expect(git(root, 'status', '--porcelain')).toBe('')
      return root
    }
    const [clean, edited] = [clone('clean'), clone('edited')]
    const names = Object.keys(against)
    push(Object.fromEntries(names.map((name) => [name, `${against[name]}two`])))

    // The user's own, down to its size or only its mode.
    write(edited, 'crlf.bat', 'own\r\n')
    if (!WINDOWS) chmodSync(join(edited, 'a.png'), 0o755)
    const before = files(edited)
    const outcome = await pullFastForward(edited, env)
    expect(outcome).toMatchObject({ message: 'Your own changes are in the way' })
    const own = WINDOWS ? ['crlf.bat'] : ['a.png', 'crlf.bat']
    expect(detail(outcome)).toContain(`\n\n${own.map((name) => `  ${name}\n`).join('')}\n`)
    expect(files(edited)).toEqual(before)

    expect(await pullFastForward(clean, env)).toEqual(GOT)
    expect(head(clean)).toBe(head(theirs))
    for (const name of names) expect(read(clean, name)).toContain('two')
  })

  unixTest('gets no commits it hasn’t looked at, fetched in a terminal meanwhile', async () => {
    const { base, theirs, mine, push } = makeClones()
    sparse(mine)
    write(mine, 'notes.txt', 'mine')
    push({ 'page.html': 'two' })
    const bin = join(base, 'bin')
    mkdirSync(bin)
    const real = await findGit(env)
    const fetch = `for a; do [ "$a" = merge ] && "${real}" fetch --quiet "${theirs}" +main:refs/remotes/origin/main; done`
    writeFileSync(join(bin, 'git'), `#!/bin/sh\n${fetch}\nexec "${real}" "$@"\n`)
    chmodSync(join(bin, 'git'), 0o755)
    const looked = head(theirs)
    commit(theirs, { 'notes.txt': 'two' })
    expect(await pullFastForward(mine, { ...env, PATH: `${bin}:${env.PATH}` })).toEqual(GOT)
    expect(head(mine)).toBe(looked)
    expect(read(mine, 'notes.txt')).toBe('mine')
    expect(await upstreamStatus(mine, env)).toEqual({ ahead: 0, behind: 1 })
  })

  test('does not replace an ignored file, such as a .env', async () => {
    const { mine, push } = makeClones()
    writeFileSync(join(mine, '.git', 'info', 'exclude'), '.env\n@2x/*\n')
    write(mine, '.env', 'SECRET=mine')
    write(mine, '@2x/icon@2x.png', 'mine')
    push({ '.env': 'SECRET=theirs', '@2x/icon@2x.png': 'theirs' })
    const outcome = await pullFastForward(mine, env)
    expect(outcome).toMatchObject({ message: 'Your own changes are in the way' })
    expect(detail(outcome)).toContain('\n\n  .env\n  @2x/icon@2x.png\n\n')
    expect(read(mine, '.env')).toBe('SECRET=mine')
  })

  unixTest('says what git said, without a user, password or token in the address', async () => {
    const { base, remote, mine, serve } = makeClones()
    const { url, lock } = await serve()
    lock()
    const program = join(base, 'ssh')
    writeFileSync(program, '#!/bin/sh\necho "ssh: Could not resolve $*" >&2\nexit 255\n')
    chmodSync(program, 0o755)
    for (const [address, said] of [
      [`${url.replace('//', '//TOKEN@')}/remote.git`, '127.0.0.1'],
      [`${url.replace('//', '//TOKEN:x-oauth-basic@')}/remote.git`, '127.0.0.1'],
      ['http://me:TOKEN@127.0.0.1:1/app.git', '127.0.0.1'],
      ['https://me:to/TO@KEN%zz@host.invalid:none/app.git', 'host.invalid'],
      ["https://me:it's TOKEN@host.invalid:none/app.git", 'host.invalid'],
      ['htps://me:TOKEN@host.invalid/app.git', 'htps'],
      ['TOKEN@host.invalid/app.git', 'host.invalid'],
      ['/none/me:TOKEN@host.invalid/app.git', 'host.invalid'],
      ['TOKEN@host.invalid:app.git', 'host.invalid'],
      ['me:TOKEN@host.invalid:app.git', 'resolve'],
    ] as const) {
      git(mine, 'remote', 'set-url', 'origin', address)
      const outcome = await pullFastForward(mine, { ...env, GIT_SSH_COMMAND: program })
      expect(outcome).toMatchObject({ ok: false, message: NOT_GOT })
      expect(detail(outcome)).toContain(said)
      expect(detail(outcome)).not.toMatch(/TOKEN|me:|KEN|oauth/)
    }
    expect(existsSync(remote)).toBe(true)
  })

  test('says there were none when the remote has taken them back', async () => {
    const { theirs, mine, push, publish, serve } = makeClones()
    await serve()
    push({ 'page.html': 'two' })
    expect(await checkRemote(mine, env)).toBe(true)
    expect(await upstreamStatus(mine, env)).toEqual({ ahead: 0, behind: 1 })
    git(theirs, 'reset', '--quiet', '--hard', 'HEAD~1')
    publish('--force')
    expect(await pullFastForward(mine, env, { branch: 'main' })).toEqual(NONE)
    expect(await upstreamStatus(mine, env)).toEqual({ ahead: 0, behind: 0 })
  })

  test('is for the branch it was asked for on, and leaves any other as it is', async () => {
    const { theirs, mine, push, serve } = makeClones()
    git(theirs, 'push', '--quiet', 'origin', 'main:feat')
    git(mine, 'fetch', '--quiet')
    git(mine, 'branch', '--quiet', 'feat', 'origin/feat')
    push({ 'page.html': 'two' })
    git(theirs, 'push', '--quiet', 'origin', 'main:feat')
    git(mine, 'fetch', '--quiet')
    const served = await serve()
    const before = refs(mine)
    git(mine, 'checkout', '--quiet', 'feat')
    for (const elsewhere of ['feat', '--detach']) {
      git(mine, 'checkout', '--quiet', elsewhere)
      expect(await pullFastForward(mine, env, { branch: 'main' })).toEqual(NONE)
    }
    expect(served.asked()).toBe(0)
    // While it asks the remote, too.
    git(mine, 'checkout', '--quiet', 'main')
    served.hold()
    const pulling = pullFastForward(mine, env, { branch: 'main' })
    await served.waiting()
    git(mine, 'checkout', '--quiet', 'feat')
    served.release()
    expect(await pulling).toEqual(NONE)
    expect(read(mine, 'page.html')).toBe('one')
    expect(refs(mine).split('\n').slice(0, 2)).toEqual(before.split('\n').slice(0, 2))
    expect(await pullFastForward(mine, env, { branch: 'feat' })).toEqual(GOT)
  })

  test('waits for the check that is running, 20 times out of 20', async () => {
    const { mine, push, serve } = makeClones()
    await serve()
    // As the app does (`pullBranch`): only one pull at a time changes a checkout's files. Two
    // that both get to git's merge can find its index locked by the other.
    const click = (root: string) =>
      pullFastForward(root, env, {
        branch: 'main',
        signal: new AbortController().signal,
        alone: (top, work) => {
          const release = holdCheckout(top)
          return release && work().finally(release)
        },
      })
    for (let i = 0; i < 20; i++) {
      setSystemTime(new Date(Date.now() + 2 * CHECK_EVERY_MS))
      push({ 'page.html': `version ${i}` })
      const checking = checkRemote(mine, env)
      const [, outcome, again] = await Promise.all([
        checking,
        click(mine),
        // The same click in another window.
        click(join(mine, 'lib')),
      ])
      for (const each of [outcome, again]) {
        // All it says, so that a failure shows git's own words.
        if (!each.ok) expect(`${each.message}\n${each.detail}`).toStartWith(BUSY)
      }
      expect([outcome.ok, again.ok]).toContain(true)
      expect(read(mine, 'page.html')).toBe(`version ${i}`)
    }
  }, 60_000)

  unixTest('someone’s own fetch at the same moment isn’t a remote out of reach', async () => {
    const { base, mine, push } = makeClones()
    push({ 'page.html': 'two' })
    // Another git has the ref while the first fetch wants it, and is done by the second.
    const once = join(base, 'once')
    const lock = join(mine, '.git/refs/remotes/origin/main.lock')
    const upload = join(base, 'upload-pack')
    writeFileSync(
      upload,
      `#!/bin/sh\nif [ -e "${once}" ]; then rm -f "${lock}"; else touch "${once}" "${lock}"; fi\nexec git upload-pack "$@"\n`,
    )
    chmodSync(upload, 0o755)
    git(mine, 'config', 'remote.origin.uploadpack', upload)
    expect(await pullFastForward(mine, env)).toEqual(GOT)
    expect(existsSync(once)).toBe(true)
    expect(read(mine, 'page.html')).toBe('two')
  })

  test('changes nothing once the project is closed, or an agent has started', async () => {
    const { mine, push, serve } = makeClones()
    const served = await serve()
    push({ 'page.html': 'two' })
    served.hold()
    const closing = new AbortController()
    const pulling = pullFastForward(mine, env, { signal: closing.signal })
    await served.waiting()
    closing.abort()
    expect((await pulling).ok).toBe(false)
    served.release()
    expect(read(mine, 'page.html')).toBe('one')

    const tops: string[] = []
    const outcome = await pullFastForward(join(mine, 'lib'), env, {
      alone: (top) => {
        tops.push(top)
        return null
      },
    })
    expect(outcome).toMatchObject({ message: BUSY })
    expect(tops.map((top) => resolve(top))).toEqual([mine])
    expect(read(mine, 'page.html')).toBe('one')
    expect(refs(mine)).toContain('refs/heads/main')
  })

  test('leaves a branch checked out in a second worktree alone', async () => {
    const { base, mine, push } = makeClones()
    const other = join(base, 'other')
    git(mine, 'worktree', 'add', '--quiet', '--force', other, 'main')
    push({ 'page.html': 'two' })
    const outcome = await pullFastForward(mine, env)
    expect(outcome).toMatchObject({ message: 'This branch is open in two folders' })
    expect(detail(outcome)).toMatch(/^The other one is .+other, and its files/)
    expect(git(other, 'status', '--porcelain')).toBe('')
    git(mine, 'worktree', 'remove', '--force', other)
    expect(await pullFastForward(mine, env)).toEqual(GOT)
  })

  test('leaves submodules where they are', async () => {
    const { base, remote, theirs, mine, push, publish } = makeClones()
    const sub = makeClones({ 'lib.js': 'one' })
    git(
      theirs,
      '-c',
      'protocol.file.allow=always',
      'submodule',
      '--quiet',
      'add',
      sub.remote,
      'sub',
    )
    commit(theirs, { 'about.txt': 'a submodule' })
    publish()
    git(mine, '-c', 'protocol.file.allow=always', 'pull', '--quiet', '--recurse-submodules')
    git(mine, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'update', '--init')
    const was = head(join(mine, 'sub'))
    sub.push({ 'lib.js': 'two' })
    git(join(theirs, 'sub'), 'pull', '--quiet')
    push({ 'page.html': 'two' })
    git(mine, 'config', 'submodule.recurse', 'true')
    expect(await pullFastForward(mine, env)).toEqual(GOT)
    expect(head(join(mine, 'sub'))).toBe(was)
    expect(read(mine, 'page.html')).toBe('two')
    expect([base, remote].every(existsSync)).toBe(true)
  })

  /** What's in `file`, once it's there. */
  const appears = async (file = '') => {
    while (!existsSync(file)) await sleep(10)
    return readFileSync(file, 'utf8')
  }
  const postMerge = (mine: string, script: string) => {
    const hook = join(mine, '.git/hooks/post-merge')
    writeFileSync(hook, `#!/bin/sh\n${script}\n`)
    chmodSync(hook, 0o755)
  }
  const isRunning = (pid: number) => {
    try {
      return process.kill(pid, 0)
    } catch {
      return false
    }
  }

  unixTest('runs only the hook a pull ends with, and waits for nothing it does', async () => {
    const { base, mine, push } = makeClones()
    const { program, calls } = recorder(base)
    for (const event of ['reference-transaction', 'post-index-change'])
      symlinkSync(program(event), join(mine, '.git/hooks', event))
    git(mine, 'config', 'hook.slow.event', 'reference-transaction')
    git(mine, 'config', 'hook.slow.command', 'sleep 60')
    const [left, started, ended] = ['left', 'started', 'ended'].map((name) => join(base, name))
    // What it leaves running keeps its output open, and it asks a question.
    postMerge(
      mine,
      `sleep 30 &
echo $! > "${left}"
read answer
echo "$answer $1 $(cat page.html)" > "${started}"
sleep 2
touch "${ended}"`,
    )
    push({ 'page.html': 'two' })
    const began = Date.now()
    expect(await pullFastForward(join(mine, 'lib'), env)).toEqual(GOT)
    expect(Date.now() - began).toBeLessThan(20_000)
    expect(existsSync(ended ?? '')).toBe(false)
    await appears(ended)
    expect(await appears(started)).toBe(' 0 two\n')
    expect(calls()).toBe('')
    process.kill(Number(await appears(left)))
  })

  unixTest('runs that hook with a git from before it had a command for it', async () => {
    const { base, mine, push } = makeClones()
    const [bin, ran] = [join(base, 'bin'), join(base, 'ran')]
    mkdirSync(bin)
    const no = `echo "git: 'hook' is not a git command. See 'git --help'." >&2; exit 1`
    const git235 = `for a; do [ "$a" = hook ] && { ${no}; }; done\nexec "${await findGit(env)}" "$@"`
    writeFileSync(join(bin, 'git'), `#!/bin/sh\n${git235}\n`)
    chmodSync(join(bin, 'git'), 0o755)
    const old = { ...env, PATH: `${bin}:${env.PATH}` }
    const says = `echo "$1 $(pwd) $(cat page.html)" > "${ran}.new"; mv "${ran}.new" "${ran}"`
    postMerge(mine, says)
    push({ 'page.html': 'two' })
    expect(await pullFastForward(join(mine, 'lib'), old)).toEqual(GOT)
    expect(await appears(ran)).toBe(`0 ${mine} two\n`)
    // From the folder the user keeps hooks in, in a worktree too; and none is fine.
    rmSync(ran)
    git(mine, 'config', 'core.hooksPath', '.husky')
    renameSync(join(mine, '.git/hooks/post-merge'), join(mine, '.git/post-merge'))
    const beside = join(base, 'beside')
    git(mine, 'worktree', 'add', '--quiet', '-b', 'side', '--track', beside, 'origin/main')
    push({ 'page.html': 'three' })
    expect(await pullFastForward(mine, old)).toEqual(GOT)
    mkdirSync(join(beside, '.husky'))
    renameSync(join(mine, '.git/post-merge'), join(beside, '.husky/post-merge'))
    expect(await pullFastForward(beside, old)).toEqual(GOT)
    expect(await appears(ran)).toBe(`0 ${beside} three\n`)
  })

  unixTest('ends a hook that hangs, and what it started, after a while', async () => {
    const { base, mine, push } = makeClones()
    const pids = join(base, 'pids')
    postMerge(mine, `sleep 60 &\necho $$ $! > "${pids}.new"\nmv "${pids}.new" "${pids}"\nwait`)
    push({ 'page.html': 'two' })
    const timers = spyOn(globalThis, 'setTimeout')
    expect(await pullFastForward(mine, env)).toEqual(GOT)
    const running = (await appears(pids)).trim().split(' ').map(Number)
    const limit = timers.mock.calls.find(([, wait]) => wait === 10 * 60_000)
    timers.mockRestore()
    expect(running.every((pid) => process.kill(pid, 0))).toBe(true)
    limit?.[0]()
    for (const pid of running) while (isRunning(pid)) await sleep(10)
  })
})

describe.skipIf(WINDOWS)('a pull git stops halfway', () => {
  /** A pull that changes, adds, moves and deletes files. */
  const NEXT = { 'page.html': 'two', 'a.css': 'two', 'new/deep/file.js': 'two', 'lib/z.js': 'two' }
  function halfway() {
    const clones = makeClones({ ...ONE, folder: 'a file', 'kept/x.js': 'one' })
    const { theirs, mine, publish } = clones
    git(theirs, 'rm', '--quiet', 'old.js', 'folder', 'kept/x.js')
    write(theirs, 'folder/inside.js', 'two')
    write(theirs, 'kept', 'a file now')
    symlinkSync('page.html', join(theirs, 'link'))
    commit(theirs, NEXT)
    publish()
    write(mine, 'notes.txt', 'mine')
    return clones
  }

  /** Pulls, and expects it to name every file that isn't as it was, up to eight. */
  async function namesWhatChanged(mine: string) {
    const before = files(mine)
    const outcome = await pullFastForward(mine, env)
    const after = files(mine)
    expect(outcome).toMatchObject({ ok: false, message: 'Only part of the new commits came in' })
    const said = detail(outcome)
    expect(said).not.toContain('Nothing in your files changed')
    expect(said).toContain('Your commits are safe.')
    expect(said).toContain('Ask your agent to compare these files')
    const all = [...new Set([...Object.keys(before), ...Object.keys(after)])]
    const changed = all.filter(
      (path) => before[path] !== after[path] && ![before[path], after[path]].includes('folder'),
    )
    const named = [...said.matchAll(/^ {2}(\S+)$/gm)].map(([, path]) => path)
    const more = Number(/^ {2}and (\d+) more$/m.exec(said)?.[1] ?? 0)
    if (more) expect(named.length + more).toBeGreaterThanOrEqual(changed.length)
    else expect(named).toEqual(expect.arrayContaining(changed))
    expect(named.length).toBeGreaterThan(0)
    expect(after['notes.txt']).toBe('mine')
    return { said, named, after }
  }

  test('in a folder it can’t write to says which files changed', async () => {
    const { mine } = halfway()
    const copy = `${mine}-copy`
    execFileSync('cp', ['-Rp', mine, copy])
    git(copy, 'update-index', '--refresh')
    const mode = (bits: number) => {
      for (const each of [mine, copy]) chmodSync(join(each, 'lib'), bits)
    }
    cleanups.push(() => mode(0o755))
    mode(0o555)
    const { said, named, after } = await namesWhatChanged(mine)
    expect(named).not.toContain('lib/z.js')
    expect(said).toMatch(/Git said: .*lib\/z\.js/)
    // Everything is just as git leaves it.
    expect(() => git(copy, 'pull', '--quiet', '--ff-only')).toThrow()
    expect(files(copy)).toEqual(after)
  })

  test('counts files git was told to leave out, and ones a filter changes', async () => {
    const { theirs, mine, publish } = halfway()
    commit(theirs, { '.gitattributes': 'lib/*.js filter=lfs' })
    publish()
    git(mine, 'config', 'filter.lfs.required', 'true')
    git(mine, 'config', 'filter.lfs.clean', 'cat')
    const words = 'batch request: https://me:TO KEN@host.invalid/app.git: not found'
    git(mine, 'config', 'filter.lfs.smudge', `echo "${words}" >&2; false`)
    git(mine, 'update-index', '--assume-unchanged', 'old.js')
    git(mine, 'update-index', '--skip-worktree', 'folder')
    // To git, the new one is the old one still.
    git(mine, 'config', 'filter.same.clean', 'printf one')
    git(mine, 'config', 'filter.same.smudge', 'cat')
    writeFileSync(join(mine, '.git/info/attributes'), 'a.css filter=same\n')
    const { said, named, after } = await namesWhatChanged(mine)
    expect(said).toContain('batch request: https://host.invalid/app.git: not found')
    expect(after).toMatchObject({ 'a.css': 'two', folder: 'folder' })
    expect(after).not.toHaveProperty(['old.js'])
    expect(named).toEqual(expect.arrayContaining(['a.css', 'folder', 'old.js']))
  })

  // The next try finds the new files staged. Git goes on from there only where it's set to ignore
  // case, as it sets itself up on a Mac: elsewhere it won't have `kept`, a file where the last
  // commit has a folder.
  test.each([true, false])('when only the branch couldn’t move (ignoreCase: %p)', async (on) => {
    const { mine } = halfway()
    git(mine, 'config', 'core.ignoreCase', String(on))
    const lock = join(mine, '.git/refs/heads/main.lock')
    writeFileSync(lock, '')
    const { after } = await namesWhatChanged(mine)
    expect(after).toMatchObject(NEXT)
    rmSync(lock)
    if (!on) {
      expect(() => git(mine, 'merge', '--quiet', '--ff-only', '@{upstream}')).toThrow(/\tkept\n/)
      const outcome = await pullFastForward(mine, env)
      expect(outcome).toMatchObject({ message: 'Your own changes are in the way' })
      expect(detail(outcome)).toContain('\n\n  kept\n\nNothing in your files changed.')
      expect(files(mine)).toEqual(after)
      git(mine, 'reset', '--quiet', '--hard')
    }
    expect(await pullFastForward(mine, env)).toEqual(GOT)
    expect(git(mine, 'status', '--porcelain')).toBe('?? notes.txt')
  })

  test('before it changed anything says so, and leaves what someone saved meanwhile', async () => {
    const { mine } = halfway()
    writeFileSync(join(mine, '.git/index.lock'), '')
    const before = files(mine)
    const outcome = await pullFastForward(mine, env)
    expect(outcome).toMatchObject({ ok: false, message: NOT_GOT })
    expect(detail(outcome)).toStartWith('Git stopped before it changed anything. Nothing in your')
    expect(files(mine)).toEqual(before)
    rmSync(join(mine, '.git/index.lock'))

    // Saved between Gui's look and git's own, which finds it and stops there.
    const bin = join(mine, '.git/bin')
    mkdirSync(bin)
    const save = `for a; do [ "$a" = merge ] && printf mine > "${mine}/page.html"; done`
    writeFileSync(join(bin, 'git'), `#!/bin/sh\n${save}\nexec "${await findGit(env)}" "$@"\n`)
    chmodSync(join(bin, 'git'), 0o755)
    const saved = await pullFastForward(mine, { ...env, PATH: `${bin}:${env.PATH}` })
    expect(saved).toMatchObject({ message: 'Your own changes are in the way' })
    expect(detail(saved)).toContain('\n\n  page.html\n\nNothing in your files changed.')
    expect(files(mine)).toEqual({ ...before, 'page.html': 'mine' })
    git(mine, 'checkout', '--quiet', 'page.html')

    // The failing filter stands in for an editor that saves while git is at it.
    const saves = join(mine, '.git/saves')
    writeFileSync(saves, `#!/bin/sh\ncat > /dev/null\nprintf mine > "${mine}/a.css"\nexit 1\n`)
    chmodSync(saves, 0o755)
    writeFileSync(join(mine, '.git/info/attributes'), 'page.html filter=busy\n')
    git(mine, 'config', 'filter.busy.required', 'true')
    git(mine, 'config', 'filter.busy.smudge', saves)
    git(mine, 'config', 'filter.busy.clean', 'cat')
    const halted = await pullFastForward(mine, env)
    expect(halted).toMatchObject({ message: 'Only part of the new commits came in' })
    expect(detail(halted)).toContain('\n  a.css\n')
    expect(detail(halted)).toContain('keep anything you saved meanwhile')
    expect(read(mine, 'a.css')).toBe('mine')
  })
})
