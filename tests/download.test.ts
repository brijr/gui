import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  type Ask,
  askForTheRest,
  download,
  mayFetchPublicHttps,
  NoConnection,
  WAITS,
} from '../src/main/download'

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

  const directly: Ask = (at, options) => fetch(at, { ...options, redirect: 'manual' })
  const ask = askForTheRest({ quietMs: 300, pauseMs: 20, ways: [directly] })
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
    const response = await ask[0](new URL(url), { signal: new AbortController().signal })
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

describe('a download on a company’s or school’s network', () => {
  const file = Buffer.from(Array.from({ length: 200_000 }, (_, i) => (i * i) % 241))
  const sha512 = createHash('sha512').update(file).digest('hex')
  const url = 'https://registry.example.com/agent.tgz'
  const part = (at: number) =>
    new Response(file.subarray(at), {
      status: at ? 206 : 200,
      headers: {
        etag: '"one"',
        'accept-ranges': 'bytes',
        'content-type': 'application/octet-stream',
        'content-length': `${file.length - at}`,
        ...(at ? { 'content-range': `bytes ${at}-${file.length - 1}/${file.length}` } : {}),
      },
    })
  const page = (status = 200) =>
    new Response('<html>Sign in</html>', { status, headers: { 'content-type': 'text/html' } })
  /** Half the file, then the connection is gone */
  const half = () => {
    let sent = false
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent) return controller.error(new Error('net::ERR_CONNECTION_RESET'))
        sent = true
        controller.enqueue(file.subarray(0, 100_000))
      },
    })
    return new Response(body as unknown as BodyInit, { status: 200, headers: part(0).headers })
  }
  const unreachable = () => {
    throw new TypeError('fetch failed')
  }

  type Answer = (at: number, url: URL, signal: AbortSignal) => Response | Promise<Response>
  /** Who asked, and from which byte on */
  let asked: string[] = []
  const signals: Record<string, AbortSignal> = {}
  /** Gives each of `answers` once, and the last of them from then on. */
  const way =
    (name: string, ...answers: Answer[]): Ask =>
    async (url, { signal, headers }) => {
      signal.throwIfAborted()
      const at = Number(headers?.Range?.match(/\d+/)?.[0] ?? 0)
      asked.push(at ? `${name} ${at}` : name)
      signals[name] = signal
      const answer = answers.length > 1 ? answers.shift() : answers[0]
      return (answer as Answer)(at, url, signal)
    }
  /** Never answers, until it's stopped. */
  const silent: Answer = (_at, _url, signal) =>
    new Promise((_resolve, reject) =>
      signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
    )

  let dir = ''
  const real = { ...WAITS }
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'gui-download-'))
  })
  beforeEach(() => {
    asked = []
  })
  afterEach(() => void Object.assign(WAITS, real))
  afterAll(() => rm(dir, { recursive: true, force: true }))

  async function get(system: Ask, direct: Ask, signal = new AbortController().signal) {
    const path = join(dir, 'file')
    const ask = askForTheRest({ quietMs: 5_000, pauseMs: 1, ways: [system, direct] })
    const digest = await download(url, path, {
      what: 'Claude Code',
      algorithm: 'sha512',
      encoding: 'hex',
      onProgress: () => undefined,
      signal,
      ask,
    })
    return { digest, bytes: await readFile(path) }
  }
  const whole = { digest: sha512, bytes: file }

  test('asks the system’s way alone when that works', async () => {
    expect(await get(way('system', part), way('direct', part))).toEqual(whole)
    expect(asked).toEqual(['system'])
  })

  test.each<[string, Answer]>([
    ['can’t be reached', unreachable],
    ['is a proxy that wants a password', () => page(407)],
    ['is a proxy that gets no further', () => page(502)],
    ['gives a sign-in page for the file', () => page()],
    ['gives an empty answer', () => new Response(null, { status: 200 })],
    [
      'leads to a sign-in page on this network',
      () => new Response(null, { status: 302, headers: { location: 'https://login.corp/' } }),
    ],
    [
      'leads to a sign-in page elsewhere',
      (_at, url) =>
        url.hostname === 'login.example.com'
          ? page()
          : new Response(null, {
              status: 302,
              headers: { location: 'https://login.example.com/' },
            }),
    ],
  ])('asks directly for all of it when the system’s way %s', async (_, answer) => {
    expect(await get(way('system', answer), way('direct', part))).toEqual(whole)
    expect(asked.filter((name) => name !== 'system')).toEqual(['direct'])
  })

  test('says what the network answered when nothing gets the file', async () => {
    const direct = way('direct', unreachable)
    const failure = (answer: Answer) =>
      get(way('system', answer), direct).catch((error: unknown) => error)
    expect(await failure(() => page())).toHaveProperty(
      'message',
      'Couldn’t download Claude Code: a web page came instead of it.',
    )
    expect(await failure(() => page(407))).toHaveProperty(
      'message',
      'Couldn’t download Claude Code (407).',
    )
    const offline = await failure(() => {
      throw new Error('net::ERR_INTERNET_DISCONNECTED')
    })
    expect(offline).toBeInstanceOf(NoConnection)
    expect(offline).toHaveProperty('message', 'fetch failed')
  })

  test('asks directly too when the system’s way is slow, and stops the other', async () => {
    WAITS.aloneMs = 20
    expect(await get(way('system', silent), way('direct', part))).toEqual(whole)
    expect(asked).toEqual(['system', 'direct'])
    expect(signals.system.aborted).toBe(true)
    expect(signals.direct.aborted).toBe(false)
  })

  test('waits for the slow way when the other one fails', async () => {
    WAITS.aloneMs = 20
    const slow: Answer = async (at) => {
      while (!asked.includes('direct')) await sleep(5)
      await sleep(20)
      return part(at)
    }
    expect(await get(way('system', slow), way('direct', unreachable))).toEqual(whole)
    expect(asked).toEqual(['system', 'direct'])
  })

  test('gives up on a way that never answers', async () => {
    Object.assign(WAITS, { aloneMs: 20, stalledMs: 100 })
    const failed = get(way('system', silent), way('direct', unreachable))
    await expect(failed).rejects.toBeInstanceOf(NoConnection)
  })

  test('takes as long as it needs once it’s coming', async () => {
    WAITS.stalledMs = 400
    let at = 0
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        await sleep(20)
        controller.enqueue(file.subarray(at, at + 5_000))
        at += 5_000
        if (at >= file.length) controller.close()
      },
    })
    const steady = new Response(body as unknown as BodyInit, { headers: part(0).headers })
    expect(
      await get(
        way('system', () => steady),
        way('direct', unreachable),
      ),
    ).toEqual(whole)
    expect(asked).toEqual(['system'])
    expect(signals.system.aborted).toBe(false)
  })

  test('stops both when it’s stopped', async () => {
    WAITS.aloneMs = 20
    const stop = new AbortController()
    const direct: Answer = (at, url, signal) => {
      setTimeout(() => stop.abort(), 20)
      return silent(at, url, signal)
    }
    const failed = get(way('system', silent), way('direct', direct), stop.signal)
    await expect(failed).rejects.toHaveProperty('name', 'AbortError')
    expect([signals.system.aborted, signals.direct.aborted]).toEqual([true, true])
  })

  test('goes on the way that brought the first part', async () => {
    expect(await get(way('system', half, part), way('direct', part))).toEqual(whole)
    expect(asked).toEqual(['system', 'system 100000'])
    asked = []
    const direct = way('direct', half, part)
    expect(await get(way('system', unreachable), direct)).toEqual(whole)
    expect(asked).toEqual(['system', 'direct', 'direct 100000'])
  })

  test.each<[string, Answer]>([
    ['a sign-in page', () => page()],
    ['a sign-in page as if it were the rest', () => page(206)],
    ['an error', () => page(502)],
    ['nothing', unreachable],
  ])('gets the rest directly when the system’s way gives %s for it', async (_, answer) => {
    expect(await get(way('system', half, answer), way('direct', part))).toEqual(whole)
    expect(asked).toEqual(['system', 'system 100000', 'direct 100000'])
  })

  test('keeps nothing of a page given for the rest, and asks no more', async () => {
    const failed = get(
      way('system', half, () => page()),
      way('direct', unreachable),
    )
    await expect(failed).rejects.toBeInstanceOf(NoConnection)
    expect(asked).toEqual(['system', 'system 100000', 'direct 100000'])
    expect(await readFile(join(dir, 'file'))).toEqual(file.subarray(0, 100_000))
  })

  test('keeps asking both ways while neither answers', async () => {
    const system = way('system', half, unreachable, unreachable, part)
    expect(await get(system, way('direct', unreachable))).toEqual(whole)
    expect(asked.filter((name) => name === 'system 100000')).toHaveLength(3)
  })

  test('its digest still tells when a proxy changed the file', async () => {
    const changed = () => new Response(Buffer.alloc(file.length))
    const { digest } = await get(way('system', changed), way('direct', part))
    expect(digest).not.toBe(sha512)
  })
})
