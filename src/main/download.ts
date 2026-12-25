import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { open, rm, stat } from 'node:fs/promises'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { ReadableStream } from 'node:stream/web'
import { net } from 'electron'
import { isLocalName, isPrivateIp } from './public-address'

const DOWNLOAD_STALL_MS = 60_000

export interface DownloadProgress {
  received: number
  /** null when the server doesn't say */
  total: number | null
}

/** The server wasn't reached, or went quiet. */
export class NoConnection extends Error {}

/** Whether an address may be asked: the one given (`from` is null), or one `from` redirects to */
export type MayFetch = (url: URL, from: URL | null) => boolean

/**
 * Where a download may be redirected to. The address given is the caller's choice — a pinned
 * vendor URL, or a local test registry on a dev build — but a redirect is the server's choice,
 * so it must be public https: never a downgrade, credentials, an odd port, or this machine or
 * the local network. A public name that resolves to a private address still passes; the
 * caller's hash pin is what refuses that body.
 */
export const mayFetchPublicHttps: MayFetch = (url, from) =>
  from === null ||
  (url.protocol === 'https:' &&
    !url.port &&
    !url.username &&
    !url.password &&
    !isLocalName(url.hostname) &&
    !isPrivateIp(url.hostname))

/** Asks one address, and doesn't follow where it redirects to. */
export type Ask = (
  url: URL,
  options: { signal: AbortSignal; headers?: Record<string, string> },
) => Promise<Response>

const askDirectly: Ask = (url, options) => fetch(url, { ...options, redirect: 'manual' })

/**
 * Asks through the system's proxy, with the certificates the system trusts, which Node's `fetch`
 * doesn't. Electron's own `net.fetch` can't say where it's redirected to.
 */
export const askLikeTheSystem: Ask = (url, { signal, headers = {} }) =>
  new Promise((resolve, reject) => {
    signal.throwIfAborted()
    const request = net.request({
      url: url.href,
      redirect: 'manual',
      credentials: 'omit',
      cache: 'no-store',
    })
    for (const [name, value] of Object.entries(headers)) request.setHeader(name, value)
    const stop = () => {
      request.abort()
      reject(signal.reason)
    }
    signal.addEventListener('abort', stop, { once: true })
    request.on('close', () => signal.removeEventListener('abort', stop))
    request.on('error', reject)
    request.on('redirect', (status, _method, location) => {
      resolve(new Response(null, { status, headers: { location } }))
      request.abort()
    })
    request.on('response', (message) => {
      const { statusCode: status } = message
      const answered = new Headers()
      for (const [name, value] of Object.entries(message.headers))
        for (const each of [value].flat()) answered.append(name, each)
      // Electron types it as an event emitter; it's a stream.
      const body = Readable.toWeb(message as unknown as Readable) as unknown as BodyInit
      // These can't have a body, and a Response refuses one.
      const empty = status === 204 || status === 205 || status === 304
      resolve(new Response(empty ? null : body, { status, headers: answered }))
    })
    request.end()
  })

/** Downloads under way */
let downloads = 0

/** Whether anything is downloading. */
export function downloading() {
  return downloads > 0
}

interface DownloadOptions {
  what: string
  algorithm: 'sha256' | 'sha512'
  encoding: 'hex' | 'base64'
  onProgress: (progress: DownloadProgress) => void
  signal: AbortSignal
  /** A longer file is refused. */
  maxBytes?: number
  mayFetch?: MayFetch
  ask?: Ask
  resume?: boolean
  /** The digest it should have: one that was gone on with and hasn't is got again, whole. */
  pin?: string
  /**
   * For a file with no pin, which one the server gave, filled in as it's downloaded: what `file`
   * has is gone on with only if the server still has that very one.
   */
  served?: ServedFile
  /** How long it waits for the server to say anything (the tests don't wait a minute) */
  stallMs?: number
}

/** A file as its server names it: its strong ETag, which only the same bytes have. */
export interface ServedFile {
  etag: string | null
}

/** What `file` had can't be gone on with. */
class NotTheRest extends Error {}

/**
 * Downloads `url` to `file` (readable only by the user), reporting progress, and returns
 * the file's `algorithm` digest in `encoding` for the caller to check against its pin.
 * Gives up when nothing arrives for a minute. `what` names it in errors ("Node.js"). With
 * `resume`, what `file` has already is kept, and only the rest is asked for; when that turns
 * out to be no part of it, it's downloaded once more, from the start.
 */
export async function download(
  url: string,
  file: string,
  options: DownloadOptions,
): Promise<string> {
  const { resume = false, served } = options
  downloads++
  try {
    const had =
      resume && served?.etag !== null
        ? await stat(file).then(
            ({ size }) => size,
            () => 0,
          )
        : 0
    try {
      return await downloadFile(url, file, had, options)
    } catch (error) {
      if (!had || !(error instanceof NotTheRest)) throw error
      await rm(file, { force: true })
      return await downloadFile(url, file, 0, options)
    }
  } finally {
    downloads--
  }
}

async function downloadFile(
  url: string,
  file: string,
  had: number,
  {
    what,
    algorithm,
    encoding,
    onProgress,
    signal,
    maxBytes = Number.POSITIVE_INFINITY,
    mayFetch = mayFetchPublicHttps,
    ask = askDirectly,
    pin,
    served,
    stallMs = DOWNLOAD_STALL_MS,
  }: DownloadOptions,
): Promise<string> {
  const notTheRest = () => new NotTheRest(`Couldn’t download ${what}: that isn’t the rest of it.`)
  let stall: NodeJS.Timeout | undefined
  const stalled = new AbortController()
  const resetStall = () => {
    clearTimeout(stall)
    stall = setTimeout(() => stalled.abort(), stallMs)
  }
  // From the asking on, through every redirect: a server may take a connection and never answer.
  resetStall()
  const either = AbortSignal.any([signal, stalled.signal])
  try {
    const headers = had ? { Range: `bytes=${had}-` } : undefined
    const response = await follow(new URL(url), what, mayFetch, either, ask, headers)
    if (had && response.status === 416) {
      await response.body?.cancel()
      throw notTheRest()
    }
    if (!response.ok || !response.body) {
      throw new Error(`Couldn’t download ${what} (${response.status}).`)
    }
    // A server may send all of it again.
    const rest = response.status === 206
    const etag = response.headers.get('etag')
    if (
      rest &&
      (!response.headers.get('content-range')?.startsWith(`bytes ${had}-`) ||
        (had && served && served.etag !== etag))
    ) {
      await response.body.cancel()
      throw notTheRest()
    }
    const length = Number(response.headers.get('content-length'))
    const total = Number.isFinite(length) && length > 0 ? length + (rest ? had : 0) : null
    const tooLarge = () => new Error(`Couldn’t download ${what}: it’s larger than expected.`)
    if (total !== null && total > maxBytes) {
      await response.body.cancel()
      throw tooLarge()
    }
    let received = rest ? had : 0
    const meter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        received += chunk.length
        if (received > maxBytes) return callback(tooLarge())
        resetStall()
        onProgress({ received, total })
        callback(null, chunk)
      },
    })
    resetStall()
    if (served) served.etag = etag?.startsWith('"') ? etag : null
    const body = arriving(response.body as ReadableStream<Uint8Array>, signal)
    const out = createWriteStream(file, { mode: 0o600, flags: rest && had ? 'a' : 'w' })
    try {
      await pipeline(body, meter, out, { signal: either })
    } finally {
      // Windows can't delete or replace a file that's still open.
      if (!out.closed) await new Promise((resolve) => out.once('close', resolve).destroy())
    }
  } catch (error) {
    if (stalled.signal.aborted && !signal.aborted) {
      throw new NoConnection(
        'The download stopped responding. Check your connection and try again.',
      )
    }
    throw error
  } finally {
    clearTimeout(stall)
  }
  const digest = await digestOf(file, algorithm, encoding, signal)
  if (had && pin !== undefined && digest !== pin) throw notTheRest()
  return digest
}

/**
 * The digest of `file` as it is on the disk, not of what arrived: its start may be from an
 * earlier try, and its name is one another download could have written to.
 */
async function digestOf(
  file: string,
  algorithm: DownloadOptions['algorithm'],
  encoding: DownloadOptions['encoding'],
  signal: AbortSignal,
) {
  const hash = createHash(algorithm)
  const handle = await open(file)
  try {
    const all = handle.createReadStream({ signal, autoClose: false, highWaterMark: 1024 * 1024 })
    for await (const chunk of all) hash.update(chunk)
  } finally {
    await handle.close()
  }
  return hash.digest(encoding)
}

/** What's at `url`, which may not redirect: at most `maxBytes` of text. */
export async function downloadText(
  url: string,
  { what, signal, maxBytes }: { what: string; signal: AbortSignal; maxBytes: number },
): Promise<string> {
  const own: MayFetch = (_url, from) => from === null
  const response = await follow(new URL(url), what, own, signal, askDirectly)
  if (!response.ok || !response.body) {
    throw new Error(`Couldn’t download ${what} (${response.status}).`)
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  for (let received = 0; ; ) {
    const { done, value } = await reader.read().catch((error: unknown) => {
      throw signal.aborted ? error : lost(error)
    })
    if (done) return Buffer.concat(chunks).toString('utf8')
    received += value.length
    if (received > maxBytes) {
      await reader.cancel()
      throw new Error(`Couldn’t download ${what}: it’s larger than expected.`)
    }
    chunks.push(value)
  }
}

/** `body` as a stream that fails with NoConnection when the connection is what failed. */
function arriving(body: ReadableStream<Uint8Array>, signal: AbortSignal): Readable {
  const reader = body.getReader()
  return Readable.fromWeb(
    new ReadableStream<Uint8Array>({
      async pull(controller) {
        const { done, value } = await reader.read().catch((error: unknown) => {
          throw signal.aborted ? error : lost(error)
        })
        if (done) controller.close()
        else controller.enqueue(value)
      },
      cancel: (reason) => reader.cancel(reason),
    }),
  )
}

const lost = (cause: unknown) =>
  new NoConnection(cause instanceof Error ? cause.message : String(cause), { cause })

const MAX_REDIRECTS = 5

/** The answer at `url`, through redirects `mayFetch` allows. */
async function follow(
  url: URL,
  what: string,
  mayFetch: MayFetch,
  signal: AbortSignal,
  ask: Ask,
  headers?: Record<string, string>,
): Promise<Response> {
  let at = url
  let from: URL | null = null
  for (let hops = 0; hops <= MAX_REDIRECTS; hops++) {
    if (!mayFetch(at, from)) break
    const response = await ask(at, { signal, headers }).catch((error: unknown) => {
      throw signal.aborted ? error : lost(error)
    })
    const location = response.headers.get('location')
    if (response.status < 300 || response.status >= 400 || !location) return response
    await response.body?.cancel()
    from = at
    at = new URL(location, at)
  }
  throw new Error(`Couldn’t download ${what}: it’s somewhere else than expected.`)
}
