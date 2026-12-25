import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { ReadableStream } from 'node:stream/web'
import { setTimeout as sleep } from 'node:timers/promises'
import { net } from 'electron'
import { isLocalName, isPrivateIp } from './public-address'

const DOWNLOAD_STALL_MS = 60_000
const STALLED = 'The download stopped responding. Check your connection and try again.'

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

/**
 * Asks as `askDirectly` does. When the connection then breaks partway, or brings nothing for a
 * while, the answer goes on with the rest of the file from a new one, so whoever reads it sees
 * one whole file. It keeps asking until `download` gives up, a minute after the last byte. Given
 * anything but exactly the rest, it fails as the lost connection did. Only for files whose hash
 * the caller checks: that, not the server's word, is what tells the parts make up the file.
 */
export const askForTheRest =
  ({ quietMs = 30_000, pauseMs = 1_000 } = {}): Ask =>
  async (url, options) => {
    const answer = await askDirectly(url, options)
    const { status, headers, body } = answer
    const total = Number(headers.get('content-length'))
    const inParts = headers.get('accept-ranges') === 'bytes' && !headers.has('content-encoding')
    if (status !== 200 || !body || !total || !inParts) return answer

    const over = new AbortController()
    const signal = AbortSignal.any([options.signal, over.signal])
    let reader = body.getReader()
    let at = 0

    const read = async () => {
      // Cancelled, a read ends with nothing.
      const quiet = setTimeout(() => void reader.cancel().catch(() => undefined), quietMs)
      const { value } = await reader.read().finally(() => clearTimeout(quiet))
      if (!value && at < total) throw new Error(STALLED)
      return value
    }
    const rest = async (lost: unknown) => {
      const range = `bytes ${at}-${total - 1}/${total}`
      for (;;) {
        await sleep(pauseMs, undefined, { signal }).catch(() => {
          throw lost
        })
        const more = await askDirectly(url, {
          signal,
          headers: { ...options.headers, Range: `bytes=${at}-` },
        }).catch(() => null)
        if (!more) continue
        const isRest =
          more.status === 206 &&
          more.headers.get('content-range') === range &&
          more.headers.get('etag') === headers.get('etag') &&
          !more.headers.has('content-encoding')
        if (isRest && more.body) return more.body.getReader()
        await more.body?.cancel()
        throw lost
      }
    }
    const whole = new ReadableStream<Uint8Array>({
      async pull(controller) {
        for (;;) {
          try {
            const value = await read()
            if (!value) return controller.close()
            at += value.length
            return controller.enqueue(value)
          } catch (error) {
            reader = await rest(error)
          }
        }
      },
      async cancel(reason) {
        over.abort()
        // The last connection may be the one that broke.
        await reader.cancel(reason).catch(() => undefined)
      },
    })
    return new Response(whole as unknown as BodyInit, { status, headers })
  }

/** Downloads under way */
let downloads = 0

/** Whether anything is downloading. */
export function downloading() {
  return downloads > 0
}

/**
 * Downloads `url` to `file` (readable only by the user), reporting progress, and returns
 * the file's `algorithm` digest in `encoding` for the caller to check against its pin.
 * Gives up when no bytes arrive for a minute. `what` names it in errors ("Node.js"). With
 * `resume`, what `file` has already is kept, and only the rest is asked for.
 */
export async function download(...args: Parameters<typeof downloadFile>): Promise<string> {
  downloads++
  try {
    return await downloadFile(...args)
  } finally {
    downloads--
  }
}

async function downloadFile(
  url: string,
  file: string,
  {
    what,
    algorithm,
    encoding,
    onProgress,
    signal,
    maxBytes = Number.POSITIVE_INFINITY,
    mayFetch = mayFetchPublicHttps,
    ask = askDirectly,
    resume = false,
  }: {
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
  },
): Promise<string> {
  const had = resume
    ? await stat(file).then(
        ({ size }) => size,
        () => 0,
      )
    : 0
  const headers = had ? { Range: `bytes=${had}-` } : undefined
  const response = await follow(new URL(url), what, mayFetch, signal, ask, headers)
  if (!response.ok || !response.body) {
    throw new Error(`Couldn’t download ${what} (${response.status}).`)
  }
  // A server may send all of it again.
  const rest = response.status === 206
  if (rest && !response.headers.get('content-range')?.startsWith(`bytes ${had}-`)) {
    await response.body.cancel()
    throw new Error(`Couldn’t download ${what}: that isn’t the rest of it.`)
  }
  const length = Number(response.headers.get('content-length'))
  const total = Number.isFinite(length) && length > 0 ? length + (rest ? had : 0) : null
  const tooLarge = () => new Error(`Couldn’t download ${what}: it’s larger than expected.`)
  if (total !== null && total > maxBytes) {
    await response.body.cancel()
    throw tooLarge()
  }
  const hash = createHash(algorithm)
  if (rest) for await (const chunk of createReadStream(file, { signal })) hash.update(chunk)
  let received = rest ? had : 0
  let stall: NodeJS.Timeout | undefined
  const stalled = new AbortController()
  const resetStall = () => {
    clearTimeout(stall)
    stall = setTimeout(() => stalled.abort(), DOWNLOAD_STALL_MS)
  }
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      hash.update(chunk)
      received += chunk.length
      if (received > maxBytes) return callback(tooLarge())
      resetStall()
      onProgress({ received, total })
      callback(null, chunk)
    },
  })
  resetStall()
  const body = arriving(response.body as ReadableStream<Uint8Array>, signal)
  const out = createWriteStream(file, { mode: 0o600, flags: rest ? 'a' : 'w' })
  try {
    await pipeline(body, meter, out, { signal: AbortSignal.any([signal, stalled.signal]) })
  } catch (error) {
    if (stalled.signal.aborted && !signal.aborted) {
      throw new NoConnection(STALLED)
    }
    throw error
  } finally {
    clearTimeout(stall)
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
