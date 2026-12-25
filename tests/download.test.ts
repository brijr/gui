import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { askForTheRest, download, mayFetchPublicHttps, NoConnection } from '../src/main/download'

describe('redirects', () => {
  const may = (url: string, from: string | null = null) =>
    mayFetchPublicHttps(new URL(url), from === null ? null : new URL(from))

  test('the address given is the caller’s choice, over any scheme', () => {
    // A dev build's local test registry, and the pinned vendor URLs, ask as given.
    expect(may('http://127.0.0.1:5173/example/-/example-1.0.0.tgz')).toBe(true)
    expect(may('https://nodejs.org/dist/v22.0.0/node-v22.0.0-darwin-arm64.tar.gz')).toBe(true)
    expect(may('https://registry.npmjs.org/example/-/example-1.0.0.tgz')).toBe(true)
  })

  test('a redirect is public https or nothing', () => {
    const from = 'https://registry.npmjs.org/example/-/example-1.0.0.tgz'
    expect(may('https://storage.googleapis.com/example/example-1.0.0.tgz', from)).toBe(true)
    expect(may('https://nodejs.org:443/dist/v22.0.0/node.tar.gz', from)).toBe(true)

    const refused = [
      // A downgrade, or plain http to begin with.
      'http://storage.googleapis.com/example/example-1.0.0.tgz',
      // This machine and the local network, by name or by address.
      'https://localhost/example.tgz',
      'https://printer.local/example.tgz',
      'https://router/example.tgz',
      'https://127.0.0.1/example.tgz',
      'https://[::1]/example.tgz',
      'https://10.0.0.5/example.tgz',
      'https://172.16.0.5/example.tgz',
      'https://192.168.1.5/example.tgz',
      // Credentials or an odd port smuggled into the address.
      'https://user:pass@storage.googleapis.com/example.tgz',
      'https://storage.googleapis.com:8443/example.tgz',
    ]
    for (const url of refused) expect(may(url, from), url).toBe(false)
  })
})

describe('a download whose connection breaks', () => {
  const contents = Buffer.from(Array.from({ length: 300_000 }, (_, i) => (i * i) % 251))
  const sha256 = createHash('sha256').update(contents).digest('hex')
  const size = contents.length

  type Answer = (request: IncomingMessage, response: ServerResponse) => unknown
  const from = ({ headers }: IncomingMessage) =>
    Number(headers.range?.match(/^bytes=(\d+)-$/)?.[1] ?? 0)
  const head = (at: number) => ({
    etag: '"one"',
    'accept-ranges': 'bytes',
    'content-length': size - at,
    ...(at ? { 'content-range': `bytes ${at}-${size - 1}/${size}` } : {}),
  })
  /** Gives the file, or the rest of it, as a server should. */
  const give: Answer = (request, response) => {
    const at = from(request)
    response.writeHead(at ? 206 : 200, head(at)).end(contents.subarray(at))
  }
  /** Gives 100,000 bytes, with these headers over a server's own, then breaks or goes quiet. */
  const giveSome =
    (then: 'breaks' | 'goes quiet' = 'breaks', headers = {}): Answer =>
    (request, response) => {
      const at = from(request)
      response.writeHead(at ? 206 : 200, { ...head(at), ...headers })
      response.write(contents.subarray(at, at + 100_000))
      if (then === 'breaks') setTimeout(() => response.destroy(), 50)
    }

  /** What each request gets; the last one's goes for those after it */
  let answers: Answer[] = [give]
  /** The range each request asked for */
  const asked: (string | undefined)[] = []
  const server = createServer((request, response) => {
    asked.push(request.headers.range)
    const answer = answers.length > 1 ? answers.shift() : answers[0]
    answer?.(request, response)
  })
  let url = ''
  let dir = ''
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'gui-download-'))
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/file`
  })
  afterAll(async () => {
    server.closeAllConnections()
    server.close()
    await rm(dir, { recursive: true, force: true })
  })
  beforeEach(() => {
    asked.length = 0
  })

  const ask = askForTheRest({ quietMs: 300, pauseMs: 20 })
  async function get(signal = new AbortController().signal) {
    const file = join(dir, 'file')
    const progress: { received: number; total: number | null }[] = []
    const digest = await download(url, file, {
      what: 'the file',
      algorithm: 'sha256',
      encoding: 'hex',
      onProgress: (now) => progress.push(now),
      signal,
      ask,
      mayFetch: () => true,
    })
    return { digest, progress, bytes: await readFile(file) }
  }

  test('asks once, for all of it, when nothing goes wrong', async () => {
    answers = [give]
    const { digest, bytes } = await get()
    expect(digest).toBe(sha256)
    expect(bytes).toEqual(contents)
    expect(asked).toEqual([undefined])
  })

  test('asks only for the rest, each time it breaks', async () => {
    answers = [giveSome(), giveSome(), give]
    const { digest, bytes, progress } = await get()
    expect(digest).toBe(sha256)
    expect(bytes).toEqual(contents)
    expect(asked).toEqual([undefined, 'bytes=100000-', 'bytes=200000-'])
    const received = progress.map((now) => now.received)
    expect(received).toEqual(received.toSorted((a, b) => a - b))
    expect(progress.every(({ total }) => total === size)).toBe(true)
  })

  test('asks for the rest on another connection when one goes quiet', async () => {
    answers = [giveSome('goes quiet'), give]
    expect((await get()).digest).toBe(sha256)
    expect(asked).toEqual([undefined, 'bytes=100000-'])
  })

  test('asks for the rest where it was redirected to', async () => {
    const paths: (string | undefined)[] = []
    const seen =
      (answer: Answer): Answer =>
      (request, response) => {
        paths.push(request.url)
        answer(request, response)
      }
    const redirect: Answer = (_request, response) =>
      response.writeHead(302, { location: '/moved' }).end()
    answers = [seen(redirect), seen(giveSome()), seen(give)]
    expect((await get()).digest).toBe(sha256)
    expect(paths).toEqual(['/file', '/moved', '/moved'])
  })

  test('keeps asking while there’s no answer', async () => {
    const hangUp: Answer = (request) => request.socket.destroy()
    answers = [giveSome(), hangUp, hangUp, hangUp, give]
    expect((await get()).digest).toBe(sha256)
    expect(asked).toHaveLength(5)
  })

  const rest = { ...head(100_000), 'content-length': undefined }
  const surprises: [string, number, Record<string, string | number | undefined>][] = [
    ['all of it again', 200, head(0)],
    ['another part', 206, { ...rest, 'content-range': `bytes 5-${size - 1}/${size}` }],
    ['less than the rest', 206, { ...rest, 'content-range': `bytes 100000-100009/${size}` }],
    ['a file of another size', 206, { ...rest, 'content-range': 'bytes 100000-299999/300001' }],
    ['a part of no said place', 206, { ...rest, 'content-range': undefined }],
    ['another file', 206, { ...rest, etag: '"two"' }],
    ['it compressed', 206, { ...rest, 'content-encoding': 'its-own' }],
    ['a refusal of the range', 416, {}],
    ['an error', 503, {}],
    ['a redirect', 302, { location: '/elsewhere' }],
  ]
  test.each(surprises)('given %s for the rest, fails as it used to', async (_, status, headers) => {
    const given = Object.entries(headers).filter(([, value]) => value !== undefined)
    answers = [
      giveSome(),
      (_request, response) => {
        response.writeHead(status, Object.fromEntries(given) as Record<string, string>)
        response.end(contents.subarray(status === 200 ? 0 : 100_000))
      },
    ]
    await expect(get()).rejects.toBeInstanceOf(NoConnection)
    expect(asked).toEqual([undefined, 'bytes=100000-'])
  })

  test.each([
    ['says nothing of parts', { 'accept-ranges': 'none' }],
    ['compresses it', { 'content-encoding': 'its-own' }],
  ])('never asks again a server that %s', async (_, headers) => {
    answers = [giveSome('breaks', headers), give]
    await expect(get()).rejects.toBeInstanceOf(NoConnection)
    expect(asked).toEqual([undefined])
  })

  test('its digest tells when the rest isn’t what was asked for', async () => {
    const damaged: Answer = (request, response) =>
      response.writeHead(206, head(from(request))).end(Buffer.alloc(size - from(request)))
    answers = [giveSome(), damaged]
    expect((await get()).digest).not.toBe(sha256)
  })

  test('stops asking when it’s stopped', async () => {
    const stop = new AbortController()
    answers = [
      giveSome(),
      (request) => {
        request.socket.destroy()
        stop.abort()
      },
    ]
    const error = await get(stop.signal).catch((error: unknown) => error)
    expect(error).toHaveProperty('name', 'AbortError')
    const before = asked.length
    await sleep(100)
    expect(asked).toHaveLength(before)
  })

  test('stops asking when nobody reads it any more', async () => {
    let refused = () => {}
    const refusal = new Promise<void>((resolve) => {
      refused = resolve
    })
    answers = [
      giveSome(),
      (request) => {
        request.socket.destroy()
        refused()
      },
    ]
    const response = await ask(new URL(url), { signal: new AbortController().signal })
    const reader = response.body?.getReader()
    const reading = (async () => {
      while (!(await reader?.read())?.done);
    })()
    await refusal
    await reader?.cancel()
    await reading
    const before = asked.length
    await sleep(100)
    expect(asked).toHaveLength(before)
  })
})
