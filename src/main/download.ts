import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { ReadableStream } from 'node:stream/web'
import { setTimeout as sleep } from 'node:timers/promises'
import { net, session } from 'electron'
import { isLocalName, isPrivateIp } from './public-address'

/** The tests give shorter ones. */
export const WAITS = {
  /** With no byte for this long, a download gives up. */
  stalledMs: 60_000,
  /** A way that's asked and hasn't answered for this long isn't the only one asked any more. */
  aloneMs: 2_000,
}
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
 * doesn't. Electron's own `net.fetch` can't say where it's redirected to. The session is one that
 * keeps nothing: no cookies, and no second copy of the file in a cache.
 */
export const askLikeTheSystem: Ask = (url, { signal, headers = {} }) =>
  new Promise((resolve, reject) => {
    signal.throwIfAborted()
    const request = net.request({
      url: url.href,
      redirect: 'manual',
      credentials: 'omit',
      cache: 'no-store',
      session: session.fromPartition('downloads', { cache: false }),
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
 * The first answer `get` finds good, by any of `ways`: the next one is asked when those before it
 * fail or are slow, as where a firewall drops what doesn't go through the proxy. The others are
 * stopped.
 */
async function firstOf(
  ways: Ask[],
  signal: AbortSignal,
  get: (ask: Ask, signal: AbortSignal) => Promise<Response>,
): Promise<Response> {
  if (ways.length === 1) return get(ways[0], signal)
  const others = new Set<AbortController>()
  const answers: Promise<{ response: Response; stop: AbortController }>[] = []
  for (const ask of ways) {
    const stop = new AbortController()
    const silent = setTimeout(() => stop.abort(new NoConnection(STALLED)), WAITS.stalledMs)
    others.add(stop)
    answers.push(
      get(ask, AbortSignal.any([signal, stop.signal]))
        .then((response) => ({ response, stop }))
        .finally(() => clearTimeout(silent)),
    )
    const good = Promise.any(answers).catch(() => null)
    if (await Promise.race([good, sleep(WAITS.aloneMs, null, { ref: false })])) break
  }
  try {
    const { response, stop } = await Promise.any(answers)
    others.delete(stop)
    return response
  } catch (error) {
    // What a server said tells more than that another way brought no answer.
    const { errors } = error as AggregateError
    throw errors.find((each) => !(each instanceof NoConnection)) ?? errors[0]
  } finally {
    for (const other of others) other.abort()
  }
}

/**
 * Asks directly, or like the system where that doesn't get the file. When the connection then
 * breaks partway, or brings nothing for a while, the answer goes on with the rest of the file from
 * a new one, so whoever reads it sees one whole file. It keeps asking until `download` gives up, a
 * minute after the last byte. Given anything but exactly the rest, it fails as the lost connection
 * did. Only for files whose hash the caller checks: that, not the word of a server or of a proxy
 * on the way, is what tells the parts make up the file.
 */
export const askForTheRest = ({
  quietMs = 30_000,
  pauseMs = 1_000,
  ways = [askDirectly, askLikeTheSystem],
} = {}): Ask[] =>
  ways.map((ask) => async (url, options) => {
    const answer = await ask(url, options)
    const { status, headers, body } = answer
    // Asked for the rest of a file from the start (`resume`), it begins where that does.
    const part = headers.get('content-range')?.match(/^bytes (\d+)-\d+\/(\d+)$/)
    const from = status === 206 && part ? Number(part[1]) : 0
    const total = from ? Number(part?.[2]) : Number(headers.get('content-length'))
    const inParts = headers.get('accept-ranges') === 'bytes' && !headers.has('content-encoding')
    if ((status !== 200 && !from) || !body || !total || !inParts) return answer

    const over = new AbortController()
    const signal = AbortSignal.any([options.signal, over.signal])
    let reader = body.getReader()
    let at = from

    const read = async () => {
      // Cancelled, a read ends with nothing.
      const quiet = setTimeout(() => void reader.cancel().catch(() => undefined), quietMs)
      const { value } = await reader.read().finally(() => clearTimeout(quiet))
      if (!value && at < total) throw new Error(STALLED)
      return value
    }
    // The way that brought the file goes first.
    const again = [ask, ...ways.filter((way) => way !== ask)]
    const rest = async (broken: unknown) => {
      const range = `bytes ${at}-${total - 1}/${total}`
      const isRest = (given: Response) =>
        given.status === 206 &&
        given.body !== null &&
        given.headers.get('content-range') === range &&
        given.headers.get('etag') === headers.get('etag') &&
        !given.headers.has('content-encoding')
      for (;;) {
        await sleep(pauseMs, undefined, { signal }).catch(() => {
          throw broken
        })
        const more = await firstOf(again, signal, async (ask, signal) => {
          const headers = { ...options.headers, Range: `bytes=${at}-` }
          const given = await ask(url, { signal, headers }).catch((error: unknown) => {
            throw lost(error)
          })
          if (isRest(given)) return given
          await given.body?.cancel()
          throw new Error('Not the rest')
        }).catch((error: unknown) => {
          if (error instanceof NoConnection) return null
          throw broken
        })
        if (more?.body) return more.body.getReader()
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
  })

/** What the file has isn't the beginning of the one that's there. */
class NotTheRest extends Error {}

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
 * `resume`, what `file` has already is kept, and only the rest is asked for: where the server has
 * no such rest, all of it.
 */
export async function download(...args: Parameters<typeof downloadFile>): Promise<string> {
  const [url, file, options] = args
  downloads++
  try {
    return await downloadFile(...args).catch((error: unknown) => {
      if (!(error instanceof NotTheRest)) throw error
      return downloadFile(url, file, { ...options, resume: false })
    })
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
    /** Several: the first that brings the file. Only when the caller checks the hash. */
    ask?: Ask | Ask[]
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
  const response = await firstOf([ask].flat(), signal, async (ask, signal) => {
    const answer = await follow(new URL(url), what, mayFetch, signal, ask, headers)
    if (had && answer.status === 416) throw new NotTheRest(`Couldn’t download ${what} (416).`)
    if (!answer.ok || !answer.body) {
      throw new Error(`Couldn’t download ${what} (${answer.status}).`)
    }
    // A network that wants a sign-in, or blocks the address, answers with a page of its own.
    if (answer.headers.get('content-type')?.startsWith('text/html')) {
      await answer.body.cancel()
      throw new Error(`Couldn’t download ${what}: a web page came instead of it.`)
    }
    return answer
  })
  // A server may send all of it again.
  const rest = response.status === 206
  if (rest && (had === 0 || !response.headers.get('content-range')?.startsWith(`bytes ${had}-`))) {
    await response.body?.cancel()
    throw new NotTheRest(`Couldn’t download ${what}: that isn’t the rest of it.`)
  }
  const length = Number(response.headers.get('content-length'))
  const total = Number.isFinite(length) && length > 0 ? length + (rest ? had : 0) : null
  const tooLarge = () => new Error(`Couldn’t download ${what}: it’s larger than expected.`)
  if (total !== null && total > maxBytes) {
    await response.body?.cancel()
    throw tooLarge()
  }
  const hash = createHash(algorithm)
  if (rest) for await (const chunk of createReadStream(file, { signal })) hash.update(chunk)
  let received = rest ? had : 0
  let stall: NodeJS.Timeout | undefined
  const stalled = new AbortController()
  const resetStall = () => {
    clearTimeout(stall)
    stall = setTimeout(() => stalled.abort(), WAITS.stalledMs)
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
