import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { download, mayFetchPublicHttps, NoConnection } from '../src/main/download'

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

describe('a download that goes on from what’s here', () => {
  const contents = Buffer.alloc(300_000, 'abcdefg')
  const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
  const pin = sha256(contents)

  type Answer = (request: IncomingMessage, response: ServerResponse) => unknown
  /** Gives the file, or the range of it that's asked for, as a server should. */
  const give: Answer = ({ headers }, response) => {
    const from = Number(headers.range?.match(/^bytes=(\d+)-$/)?.[1] ?? 0)
    if (from >= contents.length) {
      response.writeHead(416, { 'content-range': `bytes */${contents.length}` }).end()
      return
    }
    const rest = contents.subarray(from)
    const range = `bytes ${from}-${contents.length - 1}/${contents.length}`
    response.writeHead(from ? 206 : 200, {
      etag,
      'content-length': rest.length,
      ...(from ? { 'content-range': range } : {}),
    })
    response.end(rest)
  }
  /** Says it has all of it, gives this much, and does no more. */
  const give100k = (response: ServerResponse) => {
    response.writeHead(200, { etag, 'content-length': contents.length })
    response.write(contents.subarray(0, 100_000))
  }
  let etag = '"one"'
  let answer = give
  /** The range each request asked for */
  const asked: (string | null)[] = []
  const server = createServer((request, response) => {
    asked.push(request.headers.range ?? null)
    answer(request, response)
  })
  let origin = ''
  let dir = ''
  let file = ''
  let files = 0
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'gui-download-'))
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })
  afterAll(async () => {
    server.closeAllConnections()
    server.close()
    await rm(dir, { recursive: true, force: true })
  })
  beforeEach(() => {
    asked.length = 0
    etag = '"one"'
    answer = give
    file = join(dir, `file-${++files}`)
  })

  type Options = Parameters<typeof download>[2]
  const get = (options: Partial<Options> = {}) =>
    download(`${origin}/file`, file, {
      what: 'the file',
      algorithm: 'sha256',
      encoding: 'hex',
      onProgress: () => undefined,
      signal: new AbortController().signal,
      mayFetch: () => true,
      resume: true,
      ...options,
    })
  /** A first try whose connection is lost once some of it is here; how much that is. */
  async function loseConnection(options: Partial<Options> = {}) {
    answer = async (_request, response) => {
      give100k(response)
      const here = () =>
        stat(file).then(
          ({ size }) => size === 100_000,
          () => false,
        )
      while (!(await here())) await new Promise((resolve) => setTimeout(resolve, 5))
      response.destroy()
    }
    const error = await get(options).catch((error: unknown) => error)
    expect(error).toBeInstanceOf(NoConnection)
    answer = give
    asked.length = 0
    return (await stat(file)).size
  }

  test('with nothing here, asks once for all of it', async () => {
    const got: number[] = []
    expect(await get({ pin, onProgress: ({ received }) => got.push(received) })).toBe(pin)
    expect(asked).toEqual([null])
    expect(got.at(-1)).toBe(contents.length)
    expect(await readFile(file)).toEqual(contents)
  })

  test('asks only for the rest once the connection was lost', async () => {
    const had = await loseConnection()
    expect(had).toBe(100_000)
    const got: { received: number; total: number | null }[] = []
    expect(await get({ pin, onProgress: (progress) => got.push(progress) })).toBe(pin)
    expect(asked).toEqual([`bytes=${had}-`])
    expect(got[0]?.received).toBeGreaterThan(had)
    expect(got.at(-1)).toEqual({ received: contents.length, total: contents.length })
    expect(await readFile(file)).toEqual(contents)
  })

  test('starts over when what’s here is all of it, or longer', async () => {
    for (const here of [contents, Buffer.concat([contents, contents])]) {
      asked.length = 0
      await writeFile(file, here)
      expect(await get({ pin })).toBe(pin)
      expect(asked).toEqual([`bytes=${here.length}-`, null])
      expect(await readFile(file)).toEqual(contents)
    }
  })

  test('starts over, once, when what’s here was damaged', async () => {
    await writeFile(file, Buffer.alloc(1000))
    expect(await get({ pin })).toBe(pin)
    expect(asked).toEqual(['bytes=1000-', null])
    expect(await readFile(file)).toEqual(contents)

    // What the server has isn't it either: that's for the caller to refuse.
    asked.length = 0
    await writeFile(file, Buffer.alloc(1000))
    expect(await get({ pin: 'another' })).toBe(pin)
    expect(asked).toEqual(['bytes=1000-', null])
  })

  test('takes all of it from a server that knows no ranges', async () => {
    await writeFile(file, Buffer.alloc(1000))
    answer = (_request, response) => response.end(contents)
    expect(await get({ pin })).toBe(pin)
    expect(asked).toEqual(['bytes=1000-'])
    expect(await readFile(file)).toEqual(contents)
  })

  test('starts over when it’s given another range than the rest', async () => {
    await writeFile(file, contents.subarray(0, 1000))
    answer = (request, response) => {
      if (!request.headers.range) return give(request, response)
      response.writeHead(206, { 'content-range': `bytes 5-99/${contents.length}` })
      response.end(contents.subarray(5, 100))
    }
    expect(await get({ pin })).toBe(pin)
    expect(asked).toEqual(['bytes=1000-', null])
    expect(await readFile(file)).toEqual(contents)
  })

  test('with no pin, goes on only with the very file it began', async () => {
    const served = { etag: null as string | null }
    let had = await loseConnection({ served })
    expect(served.etag).toBe('"one"')
    expect(await get({ served })).toBe(pin)
    expect(asked).toEqual([`bytes=${had}-`])

    had = await loseConnection({ served })
    etag = '"two"'
    expect(await get({ served })).toBe(pin)
    expect(asked).toEqual([`bytes=${had}-`, null])
    expect(served.etag).toBe('"two"')

    // A server that doesn't say, or won't promise, which file it is
    for (const said of ['', 'W/"one"']) {
      etag = said
      await loseConnection({ served })
      expect(served.etag).toBeNull()
      expect(await get({ served })).toBe(pin)
      expect(asked).toEqual([null])
    }
  })

  test('its digest is of what’s on the disk', async () => {
    await writeFile(file, contents.subarray(0, 1000))
    let written = false
    const digest = await get({
      onProgress: () => {
        if (!written) appendFileSync(file, 'from another download')
        written = true
      },
    })
    expect(digest).toBe(sha256(await readFile(file)))
    expect(digest).not.toBe(pin)
  })

  test('gives up on a server that never answers, also after a redirect', async () => {
    const message = 'The download stopped responding. Check your connection and try again.'
    answer = () => undefined
    const silent = await get({ stallMs: 50 }).catch((error: unknown) => error)
    expect(silent).toBeInstanceOf(NoConnection)
    expect(silent).toHaveProperty('message', message)
    expect(asked).toHaveLength(1)

    asked.length = 0
    answer = ({ url }, response) =>
      url === '/file' && response.writeHead(302, { location: '/elsewhere' }).end()
    const redirected = await get({ stallMs: 50 }).catch((error: unknown) => error)
    expect(redirected).toBeInstanceOf(NoConnection)
    expect(redirected).toHaveProperty('message', message)
    expect(asked).toHaveLength(2)
  })

  test('gives up on one that stops partway, and keeps what came', async () => {
    answer = (_request, response) => give100k(response)
    const error = await get({ stallMs: 50 }).catch((error: unknown) => error)
    expect(error).toBeInstanceOf(NoConnection)
    expect((await stat(file)).size).toBeGreaterThan(0)
  })

  test('stopped while it waits for an answer, it ends as stopped', async () => {
    const stop = new AbortController()
    answer = () => stop.abort()
    const error = await get({ signal: stop.signal }).catch((error: unknown) => error)
    expect(error).not.toBeInstanceOf(NoConnection)
    expect(error).toHaveProperty('name', 'AbortError')
  })
})
