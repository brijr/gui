import { afterEach, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DevServer } from '../src/main/dev-server'
import { isIgnoredWatchPath } from '../src/main/site-watch'
import { StaticServer } from '../src/main/static-server'
import { CAN_SYMLINK_FILES } from './symlinks'

const dirs: string[] = []
const servers: StaticServer[] = []

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()))
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function makeSite(files: Record<string, string>) {
  const base = await mkdtemp(join(await realpath(tmpdir()), 'gui-static-'))
  dirs.push(base)
  const root = join(base, 'site')
  await mkdir(root, { recursive: true })
  for (const [rel, body] of Object.entries(files)) {
    const file = join(root, rel)
    await mkdir(join(file, '..'), { recursive: true })
    await writeFile(file, body)
  }
  return { base, root }
}

function rawGet(
  port: number,
  path: string,
  options: { method?: string; host?: string; range?: string } = {},
): Promise<{
  status: number
  headers: Record<string, string | string[] | undefined>
  body: string
}> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {}
    if (options.host !== undefined) headers.Host = options.host
    if (options.range !== undefined) headers.Range = options.range
    const req = request(
      {
        host: '127.0.0.1',
        port,
        path,
        method: options.method ?? 'GET',
        headers: Object.keys(headers).length ? headers : undefined,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        )
      },
    )
    req.on('error', reject)
    req.end()
  })
}

describe('StaticServer', () => {
  test('serves index.html, static assets with MIME types, and subdirectory indexes', async () => {
    const { root } = await makeSite({
      'index.html': '<!doctype html><h1>Hello static</h1>',
      'css/style.css': 'body { color: black; }',
      'js/app.js': 'console.log("ok")',
      'about/index.html': '<h1>About</h1>',
    })
    const server = await StaticServer.start(root)
    servers.push(server)

    const home = await fetch(server.url)
    expect(home.status).toBe(200)
    expect(home.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(home.headers.get('cache-control')).toBe('no-store')
    expect(home.headers.get('x-content-type-options')).toBe('nosniff')
    expect(await home.text()).toContain('Hello static')

    const css = await fetch(`${server.url}css/style.css`)
    expect(css.status).toBe(200)
    expect(css.headers.get('content-type')).toBe('text/css; charset=utf-8')
    expect(await css.text()).toContain('color: black')

    const js = await fetch(`${server.url}js/app.js`)
    expect(js.status).toBe(200)
    expect(js.headers.get('content-type')).toBe('text/javascript; charset=utf-8')

    const head = await fetch(server.url, { method: 'HEAD' })
    expect(head.status).toBe(200)
    expect(await head.text()).toBe('')

    // Subdirectory without trailing slash redirects cleanly to preserve relative links.
    const redirect = await rawGet(server.port, '/about?tab=1')
    expect(redirect.status).toBe(301)
    expect(redirect.headers.location).toBe('/about/?tab=1')

    const about = await fetch(`${server.url}about/`)
    expect(about.status).toBe(200)
    expect(await about.text()).toBe('<h1>About</h1>')

    const missing = await fetch(`${server.url}nope.html`)
    expect(missing.status).toBe(404)
  })

  test('rejects non-GET/HEAD methods, untrusted Host headers, traversal, and dotfiles', async () => {
    const { base, root } = await makeSite({
      'index.html': '<h1>Home</h1>',
      '.env': 'SECRET=123',
      '.git/config': '[core]',
      'sub/.hidden.txt': 'nope',
    })
    const outside = join(base, 'secret.txt')
    await writeFile(outside, 'outside-secret')
    if (CAN_SYMLINK_FILES) {
      await symlink(outside, join(root, 'escape.txt'))
      await symlink(join(root, '.env'), join(root, 'env-link.txt'))
    }

    const server = await StaticServer.start(root)
    servers.push(server)

    const post = await rawGet(server.port, '/', { method: 'POST' })
    expect(post.status).toBe(405)

    const badHost = await rawGet(server.port, '/', { host: `evil.com:${server.port}` })
    expect(badHost.status).toBe(403)

    const localhost = await rawGet(server.port, '/', { host: `localhost:${server.port}` })
    expect(localhost.status).toBe(200)

    for (const path of [
      '/../secret.txt',
      '/%2e%2e/secret.txt',
      '/.env',
      '/.git/config',
      '/sub/.hidden.txt',
      '/%2eenv',
    ]) {
      const res = await rawGet(server.port, path)
      expect(res.status).toBe(404)
    }

    const malformed = await rawGet(server.port, '/%E0%A4%A')
    expect(malformed.status).toBe(400)

    if (CAN_SYMLINK_FILES) {
      expect((await rawGet(server.port, '/escape.txt')).status).toBe(404)
      expect((await rawGet(server.port, '/env-link.txt')).status).toBe(404)
    }
  })

  test('debounces file changes and ignores dotfiles and node_modules', async () => {
    expect(isIgnoredWatchPath('.env')).toBe(true)
    expect(isIgnoredWatchPath('.git/HEAD')).toBe(true)
    expect(isIgnoredWatchPath('sub/.DS_Store')).toBe(true)
    expect(isIgnoredWatchPath('node_modules/pkg/index.js')).toBe(true)
    expect(isIgnoredWatchPath('index.html')).toBe(false)
    expect(isIgnoredWatchPath('css/style.css')).toBe(false)

    const { root } = await makeSite({ 'index.html': '<h1>v1</h1>' })
    let changes = 0
    const server = await StaticServer.start(root, {
      debounceMs: 40,
      onChange: () => {
        changes++
      },
    })
    servers.push(server)

    const heard = async (before: number, ms = 5000) => {
      for (const end = Date.now() + ms; changes === before && Date.now() < end; )
        await new Promise((resolve) => setTimeout(resolve, 10))
      return changes > before
    }

    // macOS can miss a change made in the first moments of watching (some 20 ms), so this one is
    // made again until it's heard. It can also say late that `makeSite` made the files, but keeps
    // the order: once nothing more comes, that was it.
    for (let save = 0; changes === 0 && save < 20; save++) {
      await writeFile(join(root, 'index.html'), `<h1>v2.${save}</h1>`)
      await heard(0, 500)
    }
    expect(changes).toBeGreaterThan(0)
    for (let last = 0; last !== changes; ) {
      last = changes
      await new Promise((resolve) => setTimeout(resolve, 400))
    }

    const before = changes
    await writeFile(join(root, '.env'), 'IGNORE=1')
    await new Promise((resolve) => setTimeout(resolve, 120))
    expect(changes).toBe(before)

    await writeFile(join(root, 'index.html'), '<h1>v3</h1>')
    expect(await heard(before)).toBe(true)
  }, 20_000)

  test('supports single byte-range requests, streaming, 416 out of bounds, and empty files', async () => {
    const { root } = await makeSite({
      'index.html': '0123456789abcdef',
      'empty.txt': '',
    })
    const server = await StaticServer.start(root)
    servers.push(server)

    const full = await rawGet(server.port, '/')
    expect(full.status).toBe(200)
    expect(full.headers['accept-ranges']).toBe('bytes')
    expect(full.headers['content-length']).toBe('16')
    expect(full.body).toBe('0123456789abcdef')

    const partial = await rawGet(server.port, '/', { range: 'bytes=2-5' })
    expect(partial.status).toBe(206)
    expect(partial.headers['accept-ranges']).toBe('bytes')
    expect(partial.headers['content-range']).toBe('bytes 2-5/16')
    expect(partial.headers['content-length']).toBe('4')
    expect(partial.body).toBe('2345')

    const openEnd = await rawGet(server.port, '/', { range: 'bytes=10-' })
    expect(openEnd.status).toBe(206)
    expect(openEnd.headers['content-range']).toBe('bytes 10-15/16')
    expect(openEnd.body).toBe('abcdef')

    const suffix = await rawGet(server.port, '/', { range: 'bytes=-4' })
    expect(suffix.status).toBe(206)
    expect(suffix.headers['content-range']).toBe('bytes 12-15/16')
    expect(suffix.body).toBe('cdef')

    const headRange = await rawGet(server.port, '/', { method: 'HEAD', range: 'bytes=0-3' })
    expect(headRange.status).toBe(206)
    expect(headRange.headers['content-range']).toBe('bytes 0-3/16')
    expect(headRange.headers['content-length']).toBe('4')
    expect(headRange.body).toBe('')

    const oob = await rawGet(server.port, '/', { range: 'bytes=50-60' })
    expect(oob.status).toBe(416)
    expect(oob.headers['content-range']).toBe('bytes */16')
    expect(oob.body).toBe('')

    const empty = await rawGet(server.port, '/empty.txt')
    expect(empty.status).toBe(200)
    expect(empty.headers['content-length']).toBe('0')
    expect(empty.body).toBe('')

    const emptyRange = await rawGet(server.port, '/empty.txt', { range: 'bytes=0-0' })
    expect(emptyRange.status).toBe(416)
    expect(emptyRange.headers['content-range']).toBe('bytes */0')
  })

  test('redirects /%2f to / without producing a protocol-relative // Location', async () => {
    const { root } = await makeSite({ 'index.html': '<h1>Home</h1>' })
    const server = await StaticServer.start(root)
    servers.push(server)

    const rootEncoded = await rawGet(server.port, '/%2f')
    expect(rootEncoded.status).toBe(301)
    expect(rootEncoded.headers.location).toBe('/')

    const withQuery = await rawGet(server.port, '/%2f?foo=bar')
    expect(withQuery.status).toBe(301)
    expect(withQuery.headers.location).toBe('/?foo=bar')
  })
})

describe('DevServer.startStatic', () => {
  test('starts, serves, stops, and disposes cleanly', async () => {
    const { root } = await makeSite({ 'index.html': '<h1>Static app</h1>' })
    const server = new DevServer(root)
    try {
      await server.startStatic(root)
      expect(server.state.status).toBe('running')
      expect(server.state.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/)
      expect(server.state.cameUp).toBe(true)

      const res = await fetch(server.state.url ?? '')
      expect(res.status).toBe(200)
      expect(await res.text()).toContain('Static app')

      await server.stopAndWait()
      expect(server.state.status).toBe('idle')
      expect(server.state.url).toBeNull()
    } finally {
      await server.dispose()
    }
  })

  test('starting immediately after stopping an in-flight start brings up the new server', async () => {
    const { root } = await makeSite({ 'index.html': '<h1>Restarted static</h1>' })
    const server = new DevServer(root)
    try {
      const first = server.startStatic(root)
      await server.stopAndWait()
      await first
      expect(server.state.status).toBe('idle')

      await server.startStatic(root)
      expect(server.state.status).toBe('running')
      expect(server.state.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/)
      const res = await fetch(server.state.url ?? '')
      expect(res.status).toBe(200)
      expect(await res.text()).toContain('Restarted static')
    } finally {
      await server.dispose()
    }
  })
})
