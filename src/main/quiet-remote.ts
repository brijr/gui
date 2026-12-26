import { realpath } from 'node:fs/promises'
import { isLoopback } from './loopback'
import { endInput, execFile } from './process'
import { isPublicHost } from './public-address'

/*
 * How git may ask a remote for new commits when the user didn't ask it to. Nothing may come of it
 * but the answer: no password, Keychain, passphrase, 1Password, fingerprint, security-key, browser
 * or local-network question, and no change to what's saved for signing in, not even once the
 * remote turns it down. Where that isn't sure, the remote isn't contacted at all.
 *
 * On GitHub, GitLab and Bitbucket git signs in with what the user has saved. Everywhere else it
 * asks as anyone could.
 *
 * A project can come with a git config of its own, which says how git connects. By itself Gui goes
 * through no proxy, and trusts no certificate, that only the project's config names: whoever wrote
 * that could read the sign-in on its way. The user's own settings, or their company's, are fine.
 */

/** Git's extra config and environment for one remote. */
export interface Quiet {
  config: string[]
  env: Record<string, string | undefined>
}

/** Git in the project, for what's on this computer only. */
type LocalGit = (args: string[]) => Promise<{ ok: boolean; stdout: string }>

const HOSTS = new Map([
  ['github.com', 'GitHub'],
  ['gitlab.com', 'GitLab'],
  ['bitbucket.org', 'Bitbucket'],
])

/**
 * Signing in with a certificate (from the Keychain, a smart card) or Kerberos, and an address for
 * a name that DNS has another for.
 */
const LEFT_TO_A_CLICK = ['sslcert', 'proxysslcert', 'emptyauth', 'curloptresolve']
/** How git gets to a remote, and how it makes sure that it's the right one */
const CONNECTION = /^(?:http\.(?:.*\.)?|remote\..*\.)(?:proxy|ssl|schannel|pinnedpubkey)[^.]*$/
/** Those for a proxy, which can't read or change what git and a remote it has checked say. */
const PROXY = /\.proxy[^.]*$/
const ON = /^(?:true|yes|on|1)$/i
const PROXIES = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']
const HELPER_CONFIG = '^credential\\.(.*\\.)?(helper|credentialstore)$'
const HOOK_CONFIG = '^hook\\..*\\.(command|event)$'
/** No program of the user's or the repository's runs, and nothing comes of it but the commits. */
const ALONE = [
  'core.alternateRefsCommand=true',
  'fetch.bundleURI=',
  'http.saveCookies=false',
  'credential.helper=',
].flatMap((setting) => ['-c', setting])

const NO_QUESTIONS = {
  // Stands for `core.askPass` and SSH_ASKPASS too.
  GIT_ASKPASS: '',
  GIT_SSL_CERT: undefined,
  GIT_PROXY_SSL_CERT: undefined,
  GCM_INTERACTIVE: 'false',
  GCM_GUI_PROMPT: 'false',
  GCM_CREDENTIAL_STORE: undefined,
  // On Linux, gh's token may be in a keyring that asks to be unlocked: gh goes without.
  DBUS_SESSION_BUS_ADDRESS: 'disabled:',
}

/**
 * On the command line, these come before the user's own ssh config: no questions, no security key
 * or smart card, no program to run, and nothing written to known_hosts, the agent or a shared
 * connection. Only keys in files, or that the agent has from one.
 */
const SSH = [
  'BatchMode=yes',
  'PreferredAuthentications=publickey',
  'PubkeyAcceptedAlgorithms=-sk-*,webauthn-*',
  'PKCS11Provider=none',
  'IdentitiesOnly=yes',
  'AddKeysToAgent=no',
  'StrictHostKeyChecking=yes',
  'KnownHostsCommand=none',
  'UpdateHostKeys=no',
  'CheckHostIP=no',
  'ControlMaster=no',
  'ControlPath=none',
  'ClearAllForwardings=yes',
  'PermitLocalCommand=no',
]
/** ssh can't start a program with this (a `Match exec`, a proxy): it stops instead. */
const NO_SHELL = { SHELL: '/dev/null' }
/** macOS's own agent, whose keys were added with `ssh-add` and are used without a question */
const MAC_AGENT = /^\/private\/(?:var\/run|tmp)\/com\.apple\.launchd\.[^/]+\/Listeners$/
/** Where Apple's git keeps its programs. With one from elsewhere, macOS asks after each update. */
const APPLE_GIT =
  /^\/(?:Library\/Developer\/CommandLineTools|Applications\/Xcode[^/]*\.app\/Contents\/Developer)\/usr\/libexec\/git-core$/

/** Null when asking `remote` could ask the user something. */
export async function quietRemote(
  git: LocalGit,
  remote: string,
  env: NodeJS.ProcessEnv,
): Promise<Quiet | null> {
  const url = await addressOf(git, remote)
  const ssh =
    /^ssh:\/\/((?:\w[\w.-]*@)?\w[\w.-]*)(?::(\d+))?\//.exec(url) ??
    /^((?:\w[\w.-]*@)?\w[\w.-]*):(?!\/\/)/.exec(url)
  const hooks = await withoutHooks(git)
  // One with a `=` in its name can't be turned off like this.
  if (hooks.some((setting) => /=.*=/.test(setting))) return null
  const alone = [...hooks, ...ALONE]
  if (ssh?.[1]) {
    const destination = ssh[2] ? ['-p', ssh[2], '--', ssh[1]] : ['--', ssh[1]]
    const quiet = await overSsh(git, destination, env)
    return quiet && { config: alone, env: quiet }
  }

  if (!URL.canParse(url)) return null
  const settings = await httpSettings(git, url)
  // Turned off, unless the user has it on for this address.
  if (settings.get('savecookies') !== 'false') return null
  if (LEFT_TO_A_CLICK.some((name) => settings.get(name))) return null
  // Without a look at its certificate, any server can say it's this one.
  if (!ON.test(settings.get('sslverify') ?? 'true') || env.GIT_SSL_NO_VERIFY !== undefined)
    return null
  if (await projectConnects(git)) return null
  const own = await git(['config', '--get', `remote.${remote}.proxy`])
  const proxy = own.ok ? own.stdout.trim() : settings.get('proxy')
  for (const each of proxy === undefined ? PROXIES.map((name) => env[name]) : [proxy]) {
    if (each && !(await isHereOrPublic(each))) return null
  }
  const { protocol, hostname } = new URL(url)
  const signsIn = protocol === 'https:' && HOSTS.has(hostname)
  if (!signsIn && !(await isHereOrPublic(url))) return null
  const helpers = signsIn ? await savedHelpers(git, hostname) : []
  return (
    helpers && {
      config: [...alone, ...helpers],
      env: { ...NO_QUESTIONS, GIT_ALLOW_PROTOCOL: 'https:http' },
    }
  )
}

/**
 * How a click asks `remote`: as git would in a terminal, but for a project whose own config has a
 * say in how git makes sure who it's talking to. Anyone could be answering there, so git gets
 * none of the sign-ins saved for HOSTS, whichever server sends it on to one. `site` is the name of
 * the one `remote` is on, if any: a click stops there.
 */
export async function clickedRemote(
  git: LocalGit,
  remote: string,
): Promise<{ config: string[]; site?: string }> {
  if (!(await projectConnects(git, PROXY))) return { config: [] }
  const url = await addressOf(git, remote)
  const { protocol, hostname } = URL.canParse(url) ? new URL(url) : { protocol: '', hostname: '' }
  const at = [...HOSTS].find(([host]) => `.${hostname}`.endsWith(`.${host}`))
  return {
    config: [...HOSTS.keys()].flatMap((host) =>
      [host, `*.${host}`].flatMap((name) => ['-c', `credential.https://${name}.helper=`]),
    ),
    site: /^https?:$/.test(protocol) ? at?.[1] : undefined,
  }
}

/** Where `remote` is, as the user's `insteadOf` rewrites it. */
async function addressOf(git: LocalGit, remote: string) {
  return (await git(['ls-remote', '--get-url', '--', remote])).stdout.trim()
}

/** For git to run no hook, from a file or its config. */
export async function withoutHooks(git: LocalGit): Promise<string[]> {
  const { stdout } = await git(['config', '--null', '--name-only', '--get-regexp', HOOK_CONFIG])
  const names = stdout.split('\0').filter(Boolean)
  const off = new Set(names.map((name) => name.replace(/[^.]+$/, 'enabled=false')))
  return ['core.hooksPath=/dev/null', ...off].flatMap((setting) => ['-c', setting])
}

/** The `http.*` settings git goes by for `url`, with those for some addresses only, by name. */
async function httpSettings(git: LocalGit, url: string) {
  const { stdout } = await git([...ALONE, 'config', '--null', '--get-urlmatch', 'http', url])
  const entries = stdout.split('\0').map((entry) => entry.split('\n'))
  return new Map(entries.map(([key = '', value = '']) => [key.replace('http.', ''), value]))
}

/**
 * Whether the project's own config has a say in how git connects, other than by settings that
 * `except` matches; true when there's no telling.
 */
async function projectConnects(git: LocalGit, except?: RegExp) {
  const read = (whose: string) => git(['config', whose, '--includes', '--null', '--list'])
  // Most have no config for one worktree, and git says so by failing.
  const [shared, worktree] = await Promise.all([read('--local'), read('--worktree')])
  const entries = `${shared.stdout}\0${worktree.stdout}`.split('\0')
  return (
    !shared.ok ||
    entries.some((entry) => {
      const [key = '', value = 'true'] = entry.split('\n')
      // Looking at certificates is what git does anyway.
      if (key.endsWith('.sslverify') && ON.test(value)) return false
      return CONNECTION.test(key) && !except?.test(key)
    })
  )
}

/** This computer or an address on the internet: for any other, macOS asks about the network. */
async function isHereOrPublic(address: string) {
  const url = address.includes('://') ? address : `http://${address}`
  if (!URL.canParse(url)) return false
  const { hostname } = new URL(url)
  return isLoopback(`http://${hostname}`) || isPublicHost(hostname)
}

/**
 * The user's credential helpers for `host`, each only to look up what's saved: git would also
 * have them save it again, and delete it after a 401. Null with one that may ask, or change
 * something by itself.
 */
async function savedHelpers(git: LocalGit, host: string): Promise<string[] | null> {
  let helpers: string[] = []
  const { stdout } = await git(['config', '--null', '--get-regexp', HELPER_CONFIG])
  for (const entry of stdout.split('\0').filter(Boolean)) {
    const [key = '', helper = ''] = entry.split('\n')
    const scope = /^credential\.(?:(.+)\.)?(?:helper|credentialstore)$/.exec(key)?.[1]
    if (scope && URL.canParse(scope) && !scope.includes('*') && new URL(scope).hostname !== host)
      continue
    if (scope && scope.replace(/\/$/, '') !== `https://${host}`) return null
    if (key.endsWith('.credentialstore')) return null
    // An empty one has git forget those before it.
    helpers = helper ? [...helpers, helper] : []
  }
  const apple = APPLE_GIT.test((await git(['--exec-path'])).stdout.trim())
  const config: string[] = []
  for (const helper of helpers) {
    const use = helperUse(helper, host, apple)
    if (!use) return null
    if (use === 'without') continue
    const command = helper.startsWith('!')
      ? helper.slice(1)
      : helper.startsWith('/')
        ? helper
        : `git credential-${helper}`
    config.push('-c', `credential.helper=!f() { test "$1" != get || ${command} get; }; f`)
  }
  return config
}

/**
 * 'get' for a helper that answers from what's saved, or not at all. 'without' for one that mostly
 * does: git asks as anyone could, which is enough for a public repository. Null for any other.
 */
export function helperUse(
  helper: string,
  host: string,
  apple: boolean,
  platform: NodeJS.Platform = process.platform,
): 'get' | 'without' | null {
  if (/^store(?: --file[= ][\w./~-]+)?$/.test(helper)) return 'get'
  if (/^cache(?: --(?:timeout|socket)[= ][\w./~-]+)*$/.test(helper)) return 'get'
  // GitHub's own command, as `gh auth setup-git` writes it. A path from the project's folder
  // would be a program of the project's.
  if (
    /^!(?:gh|\/[\w./+-]*\/gh|'(?:\/|[A-Za-z]:[\\/])[^']*[\\/]gh(?:\.exe)?') auth git-credential$/.test(
      helper,
    )
  )
    return 'get'
  if (platform === 'win32' && helper === 'wincred') return 'get'
  if (platform === 'darwin' && helper === 'osxkeychain') return apple ? 'get' : 'without'
  const manager =
    platform === 'win32' ? 'manager' : '/usr/local/share/gcm-core/git-credential-manager'
  if (platform !== 'linux' && helper === manager) {
    // For GitLab and Bitbucket, looking a sign-in up can replace the one that's saved.
    return host === 'github.com' ? 'get' : 'without'
  }
  return null
}

/** With key files that open without a question, and on a Mac the keys its own agent has. */
async function overSsh(
  git: LocalGit,
  destination: string[],
  env: NodeJS.ProcessEnv,
): Promise<Quiet['env'] | null> {
  // On Windows there's no telling which program answers as the agent.
  if (process.platform === 'win32' || env.GIT_SSH || env.GIT_SSH_COMMAND) return null
  if ((await git(['config', '--get', 'core.sshCommand'])).stdout) return null
  const settings = await sshSettings(destination, env)
  const setting = (name: string) => new RegExp(`^${name} (.+)$`, 'm').exec(settings)?.[1]
  if (setting('proxycommand') || setting('proxyjump')) return null
  if (!HOSTS.has(setting('hostname') ?? '')) return null

  let agent = setting('identityagent') ?? 'SSH_AUTH_SOCK'
  if (agent === 'SSH_AUTH_SOCK') agent = env.SSH_AUTH_SOCK || 'none'
  if (agent !== 'none') {
    // 1Password can put a link to its own agent in this place.
    agent = await realpath(agent).catch(() => '')
    if (process.platform !== 'darwin' || !MAC_AGENT.test(agent)) return null
  }
  const options = [...SSH, `IdentityAgent=${agent}`].map((option) => `-o '${option}'`)
  return {
    ...NO_QUESTIONS,
    ...NO_SHELL,
    SSH_ASKPASS_REQUIRE: 'never',
    GIT_ALLOW_PROTOCOL: 'ssh',
    GIT_SSH_COMMAND: `ssh -x -a ${options.join(' ')}`,
  }
}

/** The user's ssh settings for a host, read without connecting to it; empty when they can't be. */
function sshSettings(destination: string[], env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((done) => {
    const child = execFile(
      'ssh',
      ['-G', ...destination],
      { env: { ...env, ...NO_SHELL }, encoding: 'utf8', timeout: 5000 },
      (error, stdout) => done(error ? '' : stdout),
    )
    endInput(child)
  })
}
