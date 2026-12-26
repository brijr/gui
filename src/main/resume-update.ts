import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createReadStream, createWriteStream, WriteStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import type { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { setTimeout as wait } from 'node:timers/promises'

/** As much of Electron's `ClientRequest` as this uses. */
export interface Request {
  on(event: 'error', listener: (error: Error) => void): unknown
  emit(event: 'error', error: Error): unknown
  end(): void
  abort(): void
}

export type Response = Readable & {
  statusCode: number
  headers: Record<string, string | string[] | undefined>
}

interface DownloadOptions {
  headers?: Record<string, string> | null
  sha512?: string | null
}

/** As much of electron-updater's `httpExecutor` as this uses. */
export interface UpdateExecutor {
  createRequest(options: object, callback: (response: Response) => void): Request
  download(url: URL, destination: string, options: DownloadOptions): Promise<string>
}

/** How long a server may send nothing: electron-updater's own limit, which Electron never starts. */
export const SILENCE = 60 * 1000
/** Waits before asking for the rest, one after the other until PROGRESS more has arrived */
export const WAITS = [2000, 10 * 1000, 30 * 1000]
const PROGRESS = 1024 * 1024

/**
 * Lets an update whose connection breaks carry on where it stopped, instead of starting over.
 *
 * electron-updater downloads the file with its own code. Only when that fails because the
 * connection broke partway (or went silent) is the rest asked for and added to the file, which
 * has to match the feed's sha512 as a whole, as electron-updater's own has to. If anything about
 * that goes wrong the update fails with the error it broke with, as it does without this (or
 * with the disk's, when the rest couldn't be written), and the next download is
 * electron-updater's alone.
 */
export function resumeUpdates(
  executor: UpdateExecutor | undefined,
  { silence = SILENCE, waits = WAITS }: { silence?: number; waits?: readonly number[] } = {},
) {
  // Not in electron-updater's types. Without them, updates go on without this.
  if (typeof executor?.download !== 'function') return
  if (typeof executor.createRequest !== 'function') return
  const download = executor.download
  let alone = false

  executor.download = async (url, destination, options) => {
    if (alone || !options.sha512) {
      alone = false
      return download.call(executor, url, destination, options)
    }
    let request: Request | undefined
    let response: Response | undefined
    let file: WriteStream | null = null
    // The same executor, except that the requests of this download are noted.
    const noting: UpdateExecutor = Object.assign(Object.create(executor), {
      createRequest(...[asked, callback]: Parameters<UpdateExecutor['createRequest']>) {
        request = executor.createRequest(asked, (answer) => {
          callback(answer)
          response = answer
          file = writtenTo(answer)
        })
        return request
      },
    })
    const stopWatching = onSilence(
      silence,
      () => file,
      () => {
        const error = new Error('Request timed out')
        // Nothing came yet, or it can't be seen here. A proxy that checks the whole file before it
        // passes it on may just need longer, so the next download has no limit.
        if (!file) alone = true
        if (response) response.destroy(error)
        else request?.emit('error', error)
        request?.abort()
      },
    )
    try {
      return await download.call(noting, url, destination, options)
    } catch (error) {
      stopWatching()
      // Only a connection that broke while the file was being written.
      if (!file || response?.errored !== error) throw error
      try {
        await close(file)
        await addRest(executor, url, destination, options, silence, waits)
        return destination
      } catch (reason) {
        console.error('[gui] the update could not carry on:', reason)
        alone = true
        // A disk that takes no more is what the user can do something about.
        throw isDiskError(reason) ? reason : error
      }
    } finally {
      stopWatching()
    }
  }
}

/** The file electron-updater writes a response to, at the end of what it pipes it through. */
function writtenTo(response: Response) {
  type Piped = { _readableState?: { pipes?: Piped[] } }
  let last = response as Piped
  // Node's own list, only read: electron-updater keeps the file to itself. Not found, the
  // download is electron-updater's alone.
  for (let next = last; next; next = next._readableState?.pipes?.[0] as Piped) last = next
  return last instanceof WriteStream ? last : null
}

/** electron-updater leaves it open, and Windows doesn't run a file someone may still write to. */
async function close(file: WriteStream) {
  if (file.closed) return
  // Not `once`: a write still under way ends as an 'error' first, and that would end the update.
  // How much of it was written is what the file's size says after this.
  const closed = new Promise<void>((resolve) => file.once('close', resolve))
  file.on('error', () => undefined)
  file.destroy()
  await closed
}

/** Opening or writing the file failed; Electron's errors about the connection have no `syscall`. */
function isDiskError(error: unknown) {
  const { syscall } = error as NodeJS.ErrnoException
  return syscall === 'open' || syscall === 'write'
}

/** Calls `stop` when a server sends nothing for `limit`; the result ends the watch. */
export function onSilence(
  limit: number,
  file: () => Pick<WriteStream, 'bytesWritten' | 'writableLength'> | null,
  stop: () => void,
) {
  let before = file()?.bytesWritten ?? 0
  const timer = setInterval(() => {
    const written = file()?.bytesWritten ?? 0
    // Bytes still to be written are a slow disk, not a silent server.
    if (written === before && !file()?.writableLength) stop()
    before = written
  }, limit)
  timer.unref()
  return () => clearInterval(timer)
}

/** The server answered, but not with the rest of the file: asking again wouldn't help. */
export class Refused extends Error {}

/** Asks for the rest of the file until it's all there, and checks the whole of it. */
async function addRest(
  executor: UpdateExecutor,
  url: URL,
  destination: string,
  options: DownloadOptions,
  silence: number,
  waits: readonly number[],
) {
  let progress = (await stat(destination)).size
  for (let tries = 0; ; ) {
    await wait(waits[tries++], undefined, { ref: false })
    const { size } = await stat(destination)
    try {
      await append(executor, url, destination, options, size, silence)
      break
    } catch (error) {
      const now = (await stat(destination)).size
      if (now - progress >= PROGRESS) {
        tries = 0
        progress = now
      }
      if (error instanceof Refused || tries >= waits.length) throw error
    }
  }
  const hash = createHash('sha512')
  await pipeline(createReadStream(destination), hash)
  if (hash.digest('base64') !== options.sha512) throw new Error('The whole file is not the update')
}

/** One request for the file from `size` on, added to its end. */
function append(
  executor: UpdateExecutor,
  url: URL,
  destination: string,
  { headers }: DownloadOptions,
  size: number,
  silence: number,
) {
  let file: WriteStream | null = null
  let stopWatching = () => {}
  return new Promise<void>((resolve, reject) => {
    const asked = { url: url.href, headers: { ...headers, range: `bytes=${size}-` } }
    const request = executor.createRequest(asked, (response) => {
      const range = [response.headers['content-range']].flat()[0]
      if (response.statusCode !== 206 || !range?.startsWith(`bytes ${size}-`)) {
        response.on('error', () => undefined)
        request.abort()
        const message = `The server answered ${response.statusCode} (${range})`
        // A server error may be over in a moment.
        reject(response.statusCode >= 500 ? new Error(message) : new Refused(message))
        return
      }
      file = createWriteStream(destination, { flags: 'a' })
      const closed = once(file, 'close').catch(() => undefined)
      pipeline(response, file)
        .finally(() => closed)
        .then(resolve, reject)
    })
    stopWatching = onSilence(
      silence,
      () => file,
      () => {
        request.abort()
        if (!file) reject(new Error('Request timed out'))
      },
    )
    // Once the file is being written, `pipeline` says how it went.
    request.on('error', (error) => file || reject(error))
    request.end()
  }).finally(() => stopWatching())
}
