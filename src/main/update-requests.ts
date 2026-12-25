import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'

/** As much of an Electron `ClientRequest` as electron-updater uses. */
export interface UpdateRequest extends EventEmitter {
  end(): void
  abort(): void
  followRedirect(): void
}

/** As much of an Electron `IncomingMessage` as electron-updater uses. */
export type UpdateResponse = Readable & {
  statusCode: number
  statusMessage: string
  headers: Record<string, string | string[] | undefined>
}

export interface UpdateRequestOptions {
  path?: string
  headers?: Record<string, string>
}

type CreateRequest = (
  options: UpdateRequestOptions,
  callback: (response: UpdateResponse) => void,
) => UpdateRequest

interface Opened {
  request: UpdateRequest
  response: UpdateResponse
}

/** The bytes a response said it would send, both ends included, and of which file */
interface Part {
  start: number
  end: number
  size: number
  etag: string
}

/** How long a server may send nothing: electron-updater's own limit, which never starts. */
const SILENCE = 60 * 1000
/** Waits before asking again, one after the other until PROGRESS more has arrived */
const WAITS = [1000, 5000, 15 * 1000, 30 * 1000, 60 * 1000]
/** What has to arrive before the waits start over, so asking again always comes to an end */
const PROGRESS = 1024 * 1024

/**
 * Makes electron-updater's requests give up on a server that goes silent, and carry on where a
 * broken download stopped.
 *
 * electron-updater limits a silent connection by the request's 'socket' event, which Electron's
 * requests don't have, so one that went silent was waited for until Gui quit. And one break
 * loses everything: the whole file starts over, and a small update of only the changed parts
 * becomes the whole file.
 *
 * Every request goes through `createRequest`, on every platform. A response to a download is
 * replaced with one that asks for the rest when the connection breaks, so electron-updater sees
 * one response with all the bytes, and writes and checks (sha512, signature) the file as it
 * always does. Nothing is kept on disk for it. The rest is only taken from the same file (its
 * ETag and size); with any other answer the download fails with the error it broke with, as it
 * would have, and the schedule tries again (update-schedule.ts).
 *
 * The feed (.yml) is only given a time limit.
 */
export function steadyUpdateRequests(
  executor: { createRequest: CreateRequest } | undefined,
  { silence = SILENCE, waits = WAITS }: { silence?: number; waits?: readonly number[] } = {},
) {
  // Not in electron-updater's types. Without it, updates go on without this.
  if (typeof executor?.createRequest !== 'function') return
  const create: CreateRequest = executor.createRequest.bind(executor)
  executor.createRequest = (options, callback) =>
    /\.yml(\?|$)/.test(options.path ?? '')
      ? limited(create, options, callback, silence)
      : steady(create, options, callback, silence, waits)
}

const timedOut = () => new Error('Request timed out')

function timer(run: () => void, ms: number) {
  const timeout = setTimeout(run, ms)
  timeout.unref()
  return timeout
}

/** The request as it is, ended with an error when it isn't over in time. */
function limited(
  create: CreateRequest,
  options: UpdateRequestOptions,
  callback: (response: UpdateResponse) => void,
  limit: number,
) {
  const request = create(options, (response) => {
    response.once('close', () => clearTimeout(late))
    callback(response)
  })
  const late = timer(() => {
    request.abort()
    request.emit('error', timedOut())
  }, limit)
  request.once('error', () => clearTimeout(late))
  request.once('abort', () => clearTimeout(late))
  return request
}

function steady(
  create: CreateRequest,
  options: UpdateRequestOptions,
  callback: (response: UpdateResponse) => void,
  silence: number,
  waits: readonly number[],
): UpdateRequest {
  // electron-updater changes the options for its next request while this one is still going.
  const headers = { ...options.headers }
  const asked = { ...options }
  let current: UpdateRequest | null = null
  let silent: NodeJS.Timeout | undefined

  /** Sends the request, for `range` instead of what was asked when it carries on. */
  const open = (range?: string) =>
    new Promise<Opened>((resolve, reject) => {
      const request = create(
        { ...asked, headers: range ? { ...headers, range } : { ...headers } },
        (response) => {
          clearTimeout(silent)
          // A break before anyone reads it; reading it then says so.
          response.on('error', () => undefined)
          resolve({ request, response })
        },
      )
      current = request
      silent = timer(() => {
        request.abort()
        reject(timedOut())
      }, silence)
      // Also after the response, which then fails too.
      request.on('error', (error: Error) => {
        clearTimeout(silent)
        reject(error)
      })
      request.on('redirect', (...args: unknown[]) => {
        if (range) request.followRedirect()
        else asRequest.emit('redirect', ...args)
      })
      request.end()
    })

  const start = async () => {
    let first: Opened | null = null
    for (let tries = 0; !first; tries++) {
      try {
        first = await open()
      } catch (error) {
        if (tries >= waits.length) {
          asRequest.emit('error', error)
          return
        }
        await wait(waits[tries])
      }
    }
    const { request, response } = first
    const { statusCode, statusMessage } = response
    if (statusCode !== 200 && statusCode !== 206) return callback(response)
    if (headers.range && statusCode === 200) {
      // electron-updater would take the whole file for each part of it.
      request.abort()
      asRequest.emit('error', new Error('The server sent the whole update instead of a part'))
      return
    }
    const whole = Readable.from(
      bytes(first, partSent(response, headers.range), open, silence, waits),
      {
        objectMode: false,
      },
    )
    callback(Object.assign(whole, { statusCode, statusMessage, headers: response.headers }))
  }

  const asRequest: UpdateRequest = Object.assign(new EventEmitter(), {
    end: () => void start(),
    abort: () => {
      clearTimeout(silent)
      current?.abort()
    },
    followRedirect: () => current?.followRedirect(),
  })
  return asRequest
}

const wait = (ms: number) => new Promise<void>((resolve) => void timer(resolve, ms))

/** What `first` sends and, when it breaks partway, the rest of it from further requests. */
async function* bytes(
  first: Opened,
  part: Part | null,
  open: (range: string) => Promise<Opened>,
  silence: number,
  waits: readonly number[],
) {
  let { request, response } = first
  let at = part?.start ?? 0
  let tries = 0
  let progress = at
  for (;;) {
    let broke: unknown = new Error('Request has been aborted by the server')
    const chunks = response[Symbol.asyncIterator]()
    for (;;) {
      // Only while waiting for the server: a slow disk isn't its silence.
      const silent = timer(() => response.destroy(timedOut()), silence)
      let next: IteratorResult<Buffer>
      try {
        next = await chunks.next()
      } catch (error) {
        broke = error
        break
      } finally {
        clearTimeout(silent)
      }
      if (next.done) {
        if (!part) return
        break
      }
      at += next.value.length
      yield next.value
    }
    if (part && at > part.end) return
    request.abort()
    if (!part) throw broke

    if (at - progress >= PROGRESS) {
      tries = 0
      progress = at
    }
    let rest: Opened | null = null
    while (!rest) {
      if (tries >= waits.length) throw broke
      await wait(waits[tries++])
      const range = `bytes=${at}-${part.end}`
      rest = await open(range).catch(() => null)
      if (!rest) continue
      const sent = partSent(rest.response, range)
      if (sent?.etag !== part.etag || sent.size !== part.size) {
        rest.request.abort()
        throw broke
      }
    }
    ;({ request, response } = rest)
  }
}

/** The part a response sends, or null when the rest of it couldn't safely be asked for. */
function partSent({ statusCode, headers }: UpdateResponse, range?: string): Part | null {
  const header = (name: string) => [headers[name]].flat()[0] ?? ''
  const etag = header('etag')
  // A weak one doesn't promise the same bytes, and an encoded body isn't the file's bytes.
  if (!etag.startsWith('"') || header('content-encoding')) return null
  if (!range) {
    const size = Number(header('content-length'))
    return statusCode === 200 && size > 0 ? { start: 0, end: size - 1, size, etag } : null
  }
  const [, start, end, size] = header('content-range').match(/^bytes (\d+)-(\d+)\/(\d+)$/) ?? []
  if (statusCode !== 206 || range !== `bytes=${start}-${end}`) return null
  return { start: Number(start), end: Number(end), size: Number(size), etag }
}
