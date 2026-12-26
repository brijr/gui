import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { setTimeout as wait } from 'node:timers/promises'
import {
  onSilence,
  Refused,
  type Request,
  type Response,
  SILENCE,
  type UpdateExecutor,
  WAITS,
} from './resume-update'

/** How often one update may ask again, all its parts together: a server that keeps failing must end. */
const RETRIES = 20

interface ListOptions {
  cancellationToken?: { cancelled: boolean }
}

/** As much more of electron-updater's `httpExecutor` as this uses. */
type PartsExecutor = UpdateExecutor & {
  downloadToBuffer?(url: URL, options: ListOptions): Promise<Buffer>
}

/** Electron's request for one part, which follows a redirect only when it's told to. */
type PartRequest = Request & {
  on(event: 'redirect', listener: (...args: unknown[]) => void): unknown
  followRedirect(): void
}

interface Limits {
  silence: number
  waits: readonly number[]
}

/**
 * Lets an update that downloads only what changed live through a bad connection.
 *
 * electron-updater fetches two lists of blocks and then each changed part, about a hundred on a
 * Mac, with one request after the other. When one of them broke, all of it was thrown away for
 * the whole file, and one that went silent was waited for until Gui quit. Here what a part still
 * lacks is asked for again; electron-updater sees one request with one answer. A part that can't
 * be had fails as it did, and electron-updater downloads the whole file. Either way it checks
 * the finished file against the feed's sha512.
 */
export function retryUpdateParts(
  executor: PartsExecutor | undefined,
  {
    silence = SILENCE,
    waits = WAITS,
    retries = RETRIES,
  }: Partial<Limits> & { retries?: number } = {},
) {
  // Not in electron-updater's types. Without them, updates go on without this.
  if (typeof executor?.createRequest === 'function') {
    const { createRequest } = executor
    let left = retries
    executor.createRequest = (options, callback) => {
      const { range } = (options as { headers?: Record<string, string> }).headers ?? {}
      const [, start, end] = range?.match(/^bytes=(\d+)-(\d+)$/) ?? []
      if (start && end) {
        const ask = createRequest.bind(executor)
        const mayRetry = () => left-- > 0
        return askForPart(ask, options, [+start, +end], callback, { silence, waits }, mayRetry)
      }
      // The feed and the lists come before the parts, so this is another update.
      left = retries
      return createRequest.call(executor, options, callback)
    }
  }
  if (typeof executor?.downloadToBuffer === 'function') {
    const { downloadToBuffer } = executor
    executor.downloadToBuffer = async (url, options) => {
      for (let tries = 0; ; tries++) {
        try {
          return await inTime(downloadToBuffer.call(executor, url, options), silence)
        } catch (error) {
          // A list that isn't there won't be there next time.
          const refused = /\bstatus 4\d\d\b/.test(String(error))
          if (refused || options.cancellationToken?.cancelled || tries >= waits.length) throw error
          await wait(waits[tries], undefined, { ref: false })
        }
      }
    }
  }
}

/** `promise`, or an error once `limit` is over: a list is small enough for a limit on all of it. */
function inTime<T>(promise: Promise<T>, limit: number) {
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('Request timed out')), limit)
    timer.unref()
  })
  return Promise.race([promise, late]).finally(() => clearTimeout(timer))
}

/** One request to electron-updater, for the bytes from `start` to `end`: as many as it takes. */
function askForPart(
  ask: UpdateExecutor['createRequest'],
  options: object,
  [start, end]: [number, number],
  callback: (response: Response) => void,
  { silence, waits }: Limits,
  mayRetry: () => boolean,
): Request {
  // electron-updater changes its options for the next part.
  const { headers, ...others } = options as { headers: Record<string, string> }
  const request = new EventEmitter()
  const part = new PassThrough()
  let current: PartRequest | undefined
  let stopWatching = () => {}
  let got = 0
  let tries = 0
  let answered = false
  let over = false

  const finish = (error?: Error) => {
    over = true
    if (!error) part.end()
    else if (answered) part.destroy(error)
    else request.emit('error', error)
  }

  const attempt = () => {
    if (over) return
    const from = start + got
    let ended = false
    /** The answer is over, for whatever reason: there is all of the part, or the rest is asked for. */
    const answerOver = (error: Error) => {
      if (ended || over) return
      ended = true
      stopWatching()
      if (start + got > end) return finish()
      current?.abort()
      if (error instanceof Refused || tries >= waits.length || !mayRetry()) return finish(error)
      setTimeout(attempt, waits[tries++]).unref()
    }
    try {
      const range = `bytes=${from}-${end}`
      current = ask({ ...others, headers: { ...headers, range } }, (response) => {
        response.on('error', answerOver)
        if (ended || over) return
        const refusal = refused(response, from, end)
        if (refusal) return answerOver(refusal)
        response.on('data', (chunk: Buffer) => {
          if (ended || over) return
          if (start + got + chunk.length > end + 1) {
            return answerOver(new Refused('The server sent more than was asked for'))
          }
          got += chunk.length
          if (part.write(chunk)) return
          response.pause()
          part.once('drain', () => response.resume())
        })
        response.on('end', () => answerOver(new Error('The server sent less than was asked for')))
        if (answered) return
        answered = true
        callback(Object.assign(part, { statusCode: 206, headers: response.headers }))
      }) as PartRequest
      current.on('error', answerOver)
      current.on('redirect', (...args) => request.emit('redirect', ...args))
      stopWatching = onSilence(
        silence,
        () => ({ bytesWritten: got, writableLength: part.writableLength }),
        () => answerOver(new Error('Request timed out')),
      )
      current.end()
    } catch (error) {
      answerOver(error as Error)
    }
  }

  return Object.assign(request, {
    end: attempt,
    abort() {
      over = true
      stopWatching()
      current?.abort()
    },
    followRedirect: () => current?.followRedirect(),
  })
}

/** Why an answer can't be the bytes from `from` to `end`, or null. */
function refused({ statusCode, headers }: Response, from: number, end: number) {
  const range = [headers['content-range']].flat()[0]
  // Without a Content-Range electron-updater takes it for the right part, and the checksum decides.
  if (statusCode === 206 && (!range || range.startsWith(`bytes ${from}-${end}/`))) return null
  const message = `The server answered ${statusCode} (${range})`
  return statusCode >= 500 ? new Error(message) : new Refused(message)
}
