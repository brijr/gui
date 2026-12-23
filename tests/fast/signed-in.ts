import { afterAll, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Isolated process, run by tests/signed-in.test.ts with `bun test`: account.ts's Electron,
// browser, usage data and account service are stand-ins here, and a run keeps the first
// stand-ins it loads. Nothing leaves the machine: the service is a fake `net.fetch`, and the
// browser coming back is a request to Gui's own loopback port.
//
// `signed_in` is sent once each time a Gui sign-in the user started ends, and never for
// connecting GitHub or for using the saved session.

const userData = mkdtempSync(join(tmpdir(), 'gui-signed-in-'))
const tracked: { event: string; props: unknown }[] = []
const opened: string[] = []
let onOpened: (() => void) | null = null
let onEncrypt: (() => void) | null = null
let beforeReplace: (() => Promise<void>) | null = null
let encryption = true
/** The Linux store Electron reports, when not the one `encryption` implies */
let backend: string | null = null
/** The platform account.ts sees: the keyring cases are Linux's, the Keychain one a Mac's. */
const realPlatform = process.platform
const onPlatform = (platform: NodeJS.Platform) =>
  Object.defineProperty(process, 'platform', { value: platform, configurable: true })

const waitOpened = (count: number) =>
  new Promise<void>((resolve, reject) => {
    if (opened.length >= count) {
      resolve()
      return
    }
    const timer = setTimeout(() => {
      onOpened = null
      reject(new Error(`Browser was not opened (${opened.length}/${count})`))
    }, 2000)
    onOpened = () => {
      if (opened.length < count) return
      clearTimeout(timer)
      onOpened = null
      resolve()
    }
  })

mock.module('electron', () => ({
  app: { isPackaged: false, getPath: () => userData, getVersion: () => '1.2.3' },
  net: { fetch: (url: string, init: RequestInit) => service(url, init) },
  safeStorage: {
    isEncryptionAvailable: () => encryption,
    getSelectedStorageBackend: () => backend ?? (encryption ? 'gnome_libsecret' : 'unknown'),
    encryptString: (value: string) => {
      onEncrypt?.()
      return Buffer.from(`sealed:${value}`)
    },
    decryptString: (value: Buffer) => value.toString().replace(/^sealed:/, ''),
  },
}))
mock.module('../../src/main/analytics', () => ({
  track: (event: string, props: unknown) => tracked.push({ event, props }),
}))
mock.module('../../src/main/desktop-open', () => ({
  openExternal: async (url: string) => {
    opened.push(url)
    onOpened?.()
  },
}))
mock.module('../../src/main/official-build', () => ({ officialBuild: false }))
const realAtomicFile = await import('../../src/main/atomic-file')
const realReplaceFile = realAtomicFile.replaceFile
mock.module('../../src/main/atomic-file', () => ({
  ...realAtomicFile,
  replaceFile: async (
    ...args: Parameters<typeof realReplaceFile>
  ): ReturnType<typeof realReplaceFile> => {
    await beforeReplace?.()
    return realReplaceFile(...args)
  },
}))

const SERVICE = 'http://127.0.0.1:9'
process.env.GUI_ACCOUNTS_URL = SERVICE

/** How the fake service answers: per path, a status and body, or what `net.fetch` itself gives. */
type Answer = { status: number; body: unknown } | Response
let answers: Record<string, (init: RequestInit) => Answer | Promise<Answer>> = {}
/** Every call, as Gui handed it to Electron */
const calls: { path: string; init: RequestInit }[] = []
/** The loopback port Gui asked the service to send the browser back to */
let port = 0
/** How long the next attempt lasts */
let lasts = 60_000
async function service(input: string, init: RequestInit) {
  const { origin, pathname: path } = new URL(input)
  expect(origin).toBe(SERVICE)
  calls.push({ path, init })
  const body = init.body ? JSON.parse(String(init.body)) : {}
  if (path === '/auth/start') port = body.port
  const answer = (await answers[path]?.(init)) ?? { status: 404, body: { error: 'Not found' } }
  if (answer instanceof Response) return answer
  return new Response(JSON.stringify(answer.body), { status: answer.status })
}

const account = await import('../../src/main/account')
const { NO_KEYRING } = await import('../../src/main/secure-storage')

/** The browser comes back to Gui's loopback port with a code. */
const comeBack = () => fetch(`http://127.0.0.1:${port}/callback?code=one-time`)
const results = () =>
  tracked.map(({ event, props }) => {
    expect(event).toBe('signed_in')
    return (props as { result: string }).result
  })

beforeEach(async () => {
  await account.cancelSignIn()
  rmSync(join(userData, 'github-session'), { force: true })
  tracked.length = 0
  opened.length = 0
  calls.length = 0
  onOpened = null
  onEncrypt = null
  beforeReplace = null
  port = 0
  encryption = true
  backend = null
  onPlatform(realPlatform)
  lasts = 60_000
  answers = {
    '/auth/start': () => ({
      status: 200,
      body: { attempt: 'attempt-token', id: 'attempt-id', expiresAt: Date.now() + lasts },
    }),
    '/auth/token': () => ({ status: 200, body: { session: 'session-token' } }),
    '/auth/cancel': () => ({ status: 200, body: {} }),
    '/logout': () => ({ status: 200, body: {} }),
    '/account': () => ({ status: 200, body: { account: { id: 'a', email: 'a@b.c' } } }),
  }
})

afterAll(() => rmSync(userData, { recursive: true, force: true }))

test('signing in sends done once, even when the browser is opened again', async () => {
  const first = account.signIn()
  await waitOpened(1)
  const again = account.signIn()
  await waitOpened(2)
  expect(opened).toHaveLength(2)
  expect((await comeBack()).status).toBe(200)
  await Promise.all([first, again])
  expect(results()).toEqual(['done'])
  expect(account.accountState().signedIn).toBe(true)
})

test('Cancel sends cancelled once; a second Cancel and a late callback send nothing', async () => {
  const signing = account.signIn().catch((error: Error) => error.message)
  await waitOpened(1)
  await account.cancelSignIn()
  expect(await signing).toBe(account.CANCELLED)
  await account.cancelSignIn()
  expect((await comeBack().catch(() => null))?.status ?? 'closed').not.toBe(200)
  expect(results()).toEqual(['cancelled'])
})

test('no answer before the attempt runs out sends expired once', async () => {
  lasts = 30
  const signing = account.signIn().catch((error: Error) => error.message)
  expect(await signing).toBe('Sign-in expired. Try again.')
  await account.cancelSignIn()
  expect(results()).toEqual(['expired'])
})

test('the service refusing to start sends failed', async () => {
  answers['/auth/start'] = () => ({ status: 503, body: { error: 'Down for a moment.' } })
  await expect(account.signIn()).rejects.toThrow('Down for a moment.')
  expect(results()).toEqual(['failed'])
})

test('the code exchange failing sends failed once', async () => {
  answers['/auth/token'] = () => ({ status: 401, body: { error: 'Sign-in did not finish.' } })
  const signing = account.signIn().catch((error: Error) => error.message)
  await waitOpened(1)
  expect((await comeBack()).status).toBe(400)
  expect(await signing).toBe('Sign-in did not finish.')
  expect(results()).toEqual(['failed'])
  expect(account.accountState().signedIn).toBe(false)
})

test('no Keychain on a Mac sends no_keyring, before the browser opens', async () => {
  onPlatform('darwin')
  encryption = false
  await expect(account.signIn()).rejects.toThrow()
  expect(opened).toEqual([])
  expect(results()).toEqual(['no_keyring'])
})

test('connecting GitHub and using the saved session send nothing', async () => {
  const signing = account.signIn()
  await waitOpened(1)
  await comeBack()
  await signing
  tracked.length = 0

  answers['/auth/token'] = () => ({ status: 200, body: { session: null } })
  const linking = account.connectGitHub()
  await waitOpened(2)
  expect((await comeBack()).status).toBe(200)
  await linking
  const cancelled = account.connectGitHub().catch((error: Error) => error.message)
  await waitOpened(3)
  await account.cancelSignIn()
  expect(await cancelled).toBe(account.CANCELLED)
  answers['/auth/start'] = () => ({ status: 503, body: { error: 'Down for a moment.' } })
  await expect(account.connectGitHub()).rejects.toThrow()
  encryption = false
  await expect(account.connectGitHub()).rejects.toThrow()
  encryption = true

  expect(await account.getAccount()).toMatchObject({ id: 'a' })
  expect(tracked).toEqual([])
})

test('cancelling or signing out while saving the session never leaves the user signed in', async () => {
  const signing = account.signIn().catch((error: Error) => error.message)
  await waitOpened(1)
  let signOutTask: Promise<void> | null = null
  onEncrypt = () => {
    onEncrypt = null
    signOutTask = account.signOut()
  }
  const response = await comeBack()
  expect(response.status).toBe(400)
  await signOutTask
  expect(await signing).toBe(account.CANCELLED)
  expect(account.accountState().signedIn).toBe(false)
  expect(await account.savedSession()).toBeNull()
})

test('a duplicate callback arriving while saving the session does not drop the valid session', async () => {
  let tokenCalls = 0
  answers['/auth/token'] = () => {
    tokenCalls++
    if (tokenCalls === 1) return { status: 200, body: { session: 'session-token' } }
    return { status: 401, body: { error: 'Code already used.' } }
  }
  const signing = account.signIn()
  await waitOpened(1)
  let duplicateStatus = 0
  beforeReplace = async () => {
    beforeReplace = null
    duplicateStatus = (await comeBack()).status
  }
  const first = await comeBack()
  await signing
  expect(duplicateStatus).toBe(410)
  expect(first.status).toBe(200)
  expect(tokenCalls).toBe(1)
  expect(results()).toEqual(['done'])
  expect(account.accountState().signedIn).toBe(true)
  expect(await account.savedSession()).toBe('session-token')
})

test('on Linux with no keyring, signing in keeps the session in memory only, never on disk', async () => {
  onPlatform('linux')
  // The fixed-key store: Electron would "encrypt" with a key anyone has, so it isn't used.
  backend = 'basic_text'
  let encrypted = 0
  onEncrypt = () => encrypted++
  expect(account.accountState().note).toBeNull()
  const signing = account.signIn()
  await waitOpened(1)
  // Said once Gui knows, while the browser is open: Gui asks the keyring only when signing in.
  expect(account.accountState().note).toBe(NO_KEYRING)
  expect((await comeBack()).status).toBe(200)
  await signing
  expect(results()).toEqual(['done'])
  expect(account.accountState().signedIn).toBe(true)
  expect(await account.savedSession()).toBe('session-token')
  expect(await account.getAccount()).toMatchObject({ id: 'a' })
  // Nothing written, encrypted or not: the next launch asks again.
  expect(encrypted).toBe(0)
  expect(readdirSync(userData)).toEqual([])

  // Connecting GitHub uses the session in memory.
  answers['/auth/token'] = () => ({ status: 200, body: { session: null } })
  const linking = account.connectGitHub()
  await waitOpened(2)
  expect((await comeBack()).status).toBe(200)
  await linking

  await account.signOut()
  expect(account.accountState().signedIn).toBe(false)
  expect(await account.savedSession()).toBeNull()
  expect(results()).toEqual(['done'])
})

test('on Linux with no keyring running, a sign-in cancelled or failed keeps nothing', async () => {
  onPlatform('linux')
  encryption = false
  const cancelled = account.signIn().catch((error: Error) => error.message)
  await waitOpened(1)
  await account.cancelSignIn()
  expect(await cancelled).toBe(account.CANCELLED)

  answers['/auth/token'] = () => ({ status: 401, body: { error: 'Sign-in did not finish.' } })
  const failed = account.signIn().catch((error: Error) => error.message)
  await waitOpened(2)
  expect((await comeBack()).status).toBe(400)
  expect(await failed).toBe('Sign-in did not finish.')

  expect(results()).toEqual(['cancelled', 'failed'])
  expect(account.accountState().signedIn).toBe(false)
  expect(await account.savedSession()).toBeNull()
  expect(readdirSync(userData)).toEqual([])
})

/** What a sign-in fails with when the service, asked to start one, answers like this. */
async function failure(answer: (typeof answers)[string]) {
  answers['/auth/start'] = answer
  const error = await account.signIn().catch((reason: Error) => reason)
  if (!(error instanceof Error)) throw new Error('It signed in')
  return error
}
const NO_ANSWER = 'Couldn’t reach Gui accounts. Check your internet connection, then try again.'

test('every call keeps the token to the service, and says only that it is Gui', async () => {
  const signing = account.signIn()
  await waitOpened(1)
  await comeBack()
  await signing
  await account.getAccount()
  // No cookies either way, nothing cached, and never on to another address.
  for (const { init } of calls)
    expect(init).toMatchObject({ credentials: 'omit', cache: 'no-store', redirect: 'error' })
  const own = { 'Content-Type': 'application/json', 'User-Agent': 'Gui/1.2.3' }
  expect(calls.map(({ path, init }) => [path, init.method, init.headers])).toEqual([
    ['/auth/start', 'POST', own],
    ['/auth/token', 'POST', { ...own, Authorization: 'Bearer attempt-token' }],
    ['/account', 'GET', { ...own, Authorization: 'Bearer session-token' }],
  ])
})

test('no way to the service says why in plain words, and keeps the error as the cause', async () => {
  for (const [code, words] of [
    ['ERR_INTERNET_DISCONNECTED', /^You’re offline\./],
    ['ERR_PROXY_CONNECTION_FAILED', /^Couldn’t reach Gui accounts through your proxy\./],
    ['ERR_CERT_AUTHORITY_INVALID', /^Couldn’t reach Gui accounts securely\./],
    ['ERR_NAME_NOT_RESOLVED', /^Couldn’t reach Gui accounts\. Check your internet connection/],
  ] as const) {
    const problem = new Error(`net::${code}`)
    const error = await failure(() => Promise.reject(problem))
    expect(error.message).toMatch(words)
    expect(error.cause).toBe(problem)
    // Only an answer from the service is one (github.ts tells them apart).
    expect(error).not.toBeInstanceOf(account.AccountError)
  }
  expect(opened).toEqual([])
  expect(results()).toEqual(['failed', 'failed', 'failed', 'failed'])
})

test('a service that never answers is given up on after 30 seconds', async () => {
  const realTimeout = AbortSignal.timeout.bind(AbortSignal)
  const limit = spyOn(AbortSignal, 'timeout').mockImplementation(() => realTimeout(1))
  try {
    const error = await failure(
      ({ signal }) =>
        new Promise((_, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason))
        }),
    )
    expect(limit).toHaveBeenCalledWith(30_000)
    expect(error.message).toBe(NO_ANSWER)
    expect(error.cause).toMatchObject({ name: 'TimeoutError' })
  } finally {
    limit.mockRestore()
  }
})

test('an answer that isn’t the service’s, or breaks off, reads as no way to it', async () => {
  const breaksOff = new ReadableStream({
    pull(body) {
      body.enqueue(new TextEncoder().encode('{"attempt":'))
      body.error(new Error('net::ERR_CONTENT_LENGTH_MISMATCH'))
    },
  })
  // A Wi-Fi's own sign-in page, for one.
  for (const page of ['<!doctype html><title>Welcome</title>', '', breaksOff]) {
    const error = await failure(() => new Response(page))
    expect(error.message).toBe(NO_ANSWER)
    expect(error).not.toBeInstanceOf(account.AccountError)
  }
  // Electron hands over a proxy's request for a sign-in as if the service had answered.
  const proxy = await failure(() => new Response('', { status: 407 }))
  expect(proxy.message).toMatch(/^Couldn’t reach Gui accounts through your proxy\./)
  expect(proxy).not.toBeInstanceOf(account.AccountError)
})

test('what the service answers with a status is still its own error', async () => {
  const refused = await failure(() => ({ status: 429, body: { error: 'Too many. Wait a bit.' } }))
  expect(refused).toBeInstanceOf(account.AccountError)
  expect(refused).toMatchObject({ status: 429, message: 'Too many. Wait a bit.' })
  // Cloudflare's page while the service is down
  const down = await failure(() => new Response('<!doctype html>', { status: 502 }))
  expect(down).toBeInstanceOf(account.AccountError)
  expect(down).toMatchObject({ status: 502, message: 'Couldn’t reach Gui accounts. Try again.' })
})

test('only the service can end the session, not a network in the way', async () => {
  const signing = account.signIn()
  await waitOpened(1)
  await comeBack()
  await signing
  answers['/account'] = () => Promise.reject(new Error('net::ERR_CERT_AUTHORITY_INVALID'))
  await expect(account.getAccount()).rejects.toThrow('Couldn’t reach Gui accounts securely.')
  answers['/account'] = () => new Response('', { status: 407 })
  await expect(account.getAccount()).rejects.toThrow('through your proxy')
  expect(account.accountState().signedIn).toBe(true)
  answers['/account'] = () => ({ status: 401, body: { error: 'Signed out.' } })
  expect(await account.getAccount()).toBeNull()
  expect(account.accountState().signedIn).toBe(false)
})
