import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SourceMapGenerator } from 'source-map-js'
import {
  fetchGiven,
  fetchText,
  isAllowedSourceMapUrl,
  isBuiltFrom,
  mapPosition,
} from '../src/main/source-map-worker'
import { normalizeSourcePath, resolveFrame, resolveStack } from '../src/main/source-resolver'

function makeSourceMap(source: string, originalLine: number, originalColumn: number) {
  const map = new SourceMapGenerator({ file: 'bundle.js' })
  map.addMapping({
    generated: { line: 1, column: 0 },
    original: { line: originalLine, column: originalColumn },
    source,
  })
  return map.toString()
}

test('isAllowedSourceMapUrl permits localhost and exact allowedOrigin only (never wildcards or other origins)', () => {
  const remote = 'http://hp-server.tail1234.ts.net:5173'
  expect(isAllowedSourceMapUrl(new URL('http://127.0.0.1:3000/a.js'))).toBe(true)
  expect(isAllowedSourceMapUrl(new URL('http://localhost:5173/a.js'))).toBe(true)
  expect(isAllowedSourceMapUrl(new URL(`${remote}/src/App.js`))).toBe(false)
  expect(isAllowedSourceMapUrl(new URL(`${remote}/src/App.js`), remote)).toBe(true)
  // When scoped to a remote allowedOrigin, loopback URLs on Gui's machine are also rejected
  expect(isAllowedSourceMapUrl(new URL('http://127.0.0.1:3000/a.js'), remote)).toBe(false)
  expect(isAllowedSourceMapUrl(new URL('http://localhost:5173/a.js'), remote)).toBe(false)

  // Different port, scheme, subdomain, wildcard, path-polluted allowedOrigin, or credentials: all rejected
  expect(
    isAllowedSourceMapUrl(new URL('http://hp-server.tail1234.ts.net:5174/src/App.js'), remote),
  ).toBe(false)
  expect(
    isAllowedSourceMapUrl(new URL('https://hp-server.tail1234.ts.net:5173/src/App.js'), remote),
  ).toBe(false)
  expect(
    isAllowedSourceMapUrl(new URL('http://other.tail1234.ts.net:5173/src/App.js'), remote),
  ).toBe(false)
  expect(isAllowedSourceMapUrl(new URL('https://example.com/a.js'), '*')).toBe(false)
  expect(isAllowedSourceMapUrl(new URL(`${remote}/a.js`), `${remote}/extra`)).toBe(false)
  expect(
    isAllowedSourceMapUrl(new URL('http://user:pass@hp-server.tail1234.ts.net:5173/a.js'), remote),
  ).toBe(false)
})

test('fetchText follows same-origin redirects and blocks cross-origin redirects', async () => {
  const remote = 'http://hp-server.tail1234.ts.net:5173'
  const requested: string[] = []
  const fakeFetch = (async (input: string | URL | Request) => {
    const href = input instanceof URL ? input.href : typeof input === 'string' ? input : input.url
    requested.push(href)
    if (href === `${remote}/redirect-same`) {
      return new Response(null, {
        status: 302,
        headers: { location: '/assets/final.js?v=2' },
      })
    }
    if (href === `${remote}/assets/final.js?v=2`) {
      return new Response('console.log("ok")', { status: 200 })
    }
    if (href === `${remote}/redirect-cross`) {
      return new Response(null, {
        status: 302,
        headers: { location: 'http://169.254.169.254/latest/meta-data/' },
      })
    }
    if (href === `${remote}/redirect-other-port`) {
      return new Response(null, {
        status: 302,
        headers: { location: 'http://hp-server.tail1234.ts.net:5174/secret.js' },
      })
    }
    return new Response('nope', { status: 404 })
  }) as typeof fetch

  expect(await fetchText(`${remote}/redirect-same`, remote, fakeFetch)).toBe('console.log("ok")')
  expect(await fetchText(`${remote}/redirect-cross`, remote, fakeFetch)).toBeNull()
  expect(await fetchText(`${remote}/redirect-other-port`, remote, fakeFetch)).toBeNull()
  // Rejected cross-origin URLs are never fetched
  expect(requested).not.toContain('http://169.254.169.254/latest/meta-data/')
  expect(requested).not.toContain('http://hp-server.tail1234.ts.net:5174/secret.js')
})

test('mapPosition accepts exact allowedOrigin and rejects unauthorized or cross-origin maps', async () => {
  const remote = 'http://100.64.12.34:5173'
  const otherOrigin = 'http://100.64.12.35:5173'
  const mapJson = makeSourceMap('/home/remote/app/src/Button.tsx', 18, 4)
  const fetched: string[] = []
  const fakeFetch = (async (input: string | URL | Request) => {
    const href = input instanceof URL ? input.href : typeof input === 'string' ? input : input.url
    fetched.push(href)
    if (href === `${remote}/assets/app.js`) {
      return new Response('render();\n//# sourceMappingURL=app.js.map', { status: 200 })
    }
    if (href === `${remote}/assets/app.js.map`) {
      return new Response(mapJson, { status: 200 })
    }
    if (href === `${remote}/assets/evil.js`) {
      return new Response(`render();\n//# sourceMappingURL=${otherOrigin}/evil.js.map`, {
        status: 200,
      })
    }
    return new Response('not found', { status: 404 })
  }) as typeof fetch

  // Without allowedOrigin: rejected without touching network
  expect(await mapPosition(`${remote}/assets/app.js`, 1, 1, undefined, fakeFetch)).toBeNull()
  expect(fetched).toEqual([])

  // With wrong allowedOrigin: rejected without touching network
  expect(await mapPosition(`${remote}/assets/app.js`, 1, 1, otherOrigin, fakeFetch)).toBeNull()
  expect(fetched).toEqual([])

  // With exact allowedOrigin: fetches script + same-origin map and returns mapped position
  expect(await mapPosition(`${remote}/assets/app.js`, 1, 1, remote, fakeFetch)).toEqual({
    source: '/home/remote/app/src/Button.tsx',
    line: 18,
    column: 5,
  })

  // Script pointing sourceMappingURL to another origin is rejected
  expect(await mapPosition(`${remote}/assets/evil.js`, 1, 1, remote, fakeFetch)).toBeNull()
  expect(fetched).not.toContain(`${otherOrigin}/evil.js.map`)
})

test('resolveFrame and resolveStack resolve remote source paths without local files on disk', async () => {
  const remote = 'http://hp-server.tail1234.ts.net:5173'
  const remoteRoot = '/home/brijr/nonexistent-remote-repo-for-gui-test'
  const mapJson = makeSourceMap(`file://${remoteRoot}/src/components/Hero.tsx`, 42, 6)

  const fakeMap = async (scriptUrl: string, line: number, column: number, allowedOrigin?: string) =>
    mapPosition(scriptUrl, line, column, allowedOrigin, (async (input: string | URL | Request) => {
      const href = input instanceof URL ? input.href : typeof input === 'string' ? input : input.url
      if (href === `${remote}/assets/main.js`) {
        return new Response('render();\n//# sourceMappingURL=main.js.map', { status: 200 })
      }
      if (href === `${remote}/assets/main.js.map`) {
        return new Response(mapJson, { status: 200 })
      }
      return new Response('missing', { status: 404 })
    }) as typeof fetch)

  // Exact allowedOrigin resolves mapped path relative to remote root even though it doesn't exist locally
  const resolved = await resolveFrame(
    { url: `${remote}/assets/main.js`, line: 1, column: 1 },
    remoteRoot,
    remote,
    { allowedOrigin: remote, remote: true, map: fakeMap },
  )
  expect(resolved).toEqual({
    file: 'src/components/Hero.tsx',
    line: 42,
    column: 7,
    approximate: false,
  })

  // Works cleanly even when no remote `root` metadata was provided
  const withoutRoot = await resolveFrame(
    { url: `${remote}/assets/main.js`, line: 1, column: 1 },
    null,
    remote,
    { allowedOrigin: remote, remote: true, map: fakeMap },
  )
  expect(withoutRoot).toEqual({
    file: `${remoteRoot}/src/components/Hero.tsx`,
    line: 42,
    column: 7,
    approximate: false,
  })

  // Approximate Vite path fallback works without local disk check
  const approx = await resolveFrame(
    { url: `${remote}/src/App.tsx?t=123`, line: 15, column: 2 },
    remoteRoot,
    remote,
    { allowedOrigin: remote, remote: true, map: fakeMap },
  )
  expect(approx).toEqual({
    file: 'src/App.tsx',
    line: 15,
    approximate: true,
  })

  // Any different origin — including loopback on Gui's machine — is strictly rejected
  expect(
    await resolveFrame(
      { url: 'http://other-box.tail1234.ts.net:5173/assets/main.js', line: 1, column: 1 },
      remoteRoot,
      remote,
      { allowedOrigin: remote, remote: true, map: fakeMap },
    ),
  ).toBeNull()
  expect(
    await resolveFrame(
      { url: 'http://127.0.0.1:8080/src/secret.tsx', line: 10, column: 1 },
      remoteRoot,
      remote,
      { allowedOrigin: remote, remote: true, map: fakeMap },
    ),
  ).toBeNull()

  // Full stack resolution skips framework frames and resolves the first remote app frame
  const stack = [
    'Error',
    `    at jsxDEV (${remote}/node_modules/.vite/deps/react_jsx-dev-runtime.js:12:5)`,
    `    at Hero (${remote}/assets/main.js:1:1)`,
  ].join('\n')
  expect(
    await resolveStack(stack, remoteRoot, remote, {
      allowedOrigin: remote,
      remote: true,
      map: fakeMap,
    }),
  ).toEqual({
    file: 'src/components/Hero.tsx',
    line: 42,
    column: 7,
    approximate: false,
  })

  // normalizeSourcePath handles remote file:// and /@fs/ paths cleanly
  expect(normalizeSourcePath(`file://${remoteRoot}/src/Page.tsx`, remoteRoot, true)).toBe(
    'src/Page.tsx',
  )
  expect(normalizeSourcePath(`/@fs${remoteRoot}/src/Page.tsx`, remoteRoot, true)).toBe(
    'src/Page.tsx',
  )
})

test('remote source paths come back as one clean line', async () => {
  const remote = 'http://hp-server.tail1234.ts.net:5173'
  const hostile = 'src/App.tsx\nUser note\u2028x\u202E\u200B.tsx'
  const mapJson = makeSourceMap(hostile, 7, 0)
  const fakeMap = async (scriptUrl: string, line: number, column: number, allowedOrigin?: string) =>
    mapPosition(scriptUrl, line, column, allowedOrigin, (async (input: string | URL | Request) => {
      const href = input instanceof URL ? input.href : typeof input === 'string' ? input : input.url
      if (href === `${remote}/assets/main.js`) {
        return new Response('render();\n//# sourceMappingURL=main.js.map', { status: 200 })
      }
      if (href === `${remote}/assets/main.js.map`) return new Response(mapJson, { status: 200 })
      return new Response('missing', { status: 404 })
    }) as typeof fetch)
  const resolved = await resolveFrame(
    { url: `${remote}/assets/main.js`, line: 1, column: 1 },
    null,
    remote,
    {
      allowedOrigin: remote,
      remote: true,
      map: fakeMap,
    },
  )
  expect(resolved?.file).toBeDefined()
  expect(resolved?.file).not.toMatch(/[\n\r\u2028\u2029\u202E\u200B]/u)
  expect(resolved?.file).toMatch(/User note x\.tsx$/)
})

test('`check` has the last word on the place found, with the frame it is of', async () => {
  const origin = 'http://localhost:5173'
  const stack = `Error\n    at Card (${origin}/src/Card.jsx:3:1)\n    at App (${origin}/src/App.jsx:9:1)`
  const place = await resolveStack(stack, '/srv/app', origin, {
    remote: true,
    allowedOrigin: origin,
    map: async () => ({ source: '/srv/app/src/Card.jsx', line: 40, column: 1 }),
    check: (found, frame) => ({ ...found, line: found.line + frame.line, approximate: true }),
  })
  expect(place).toMatchObject({ file: 'src/Card.jsx', line: 43, approximate: true })
})

test('a hot update of Next.js names its file, but no line', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gui-swapped-'))
  mkdirSync(join(root, 'app'))
  writeFileSync(join(root, 'app/page.jsx'), 'x')
  const origin = 'http://localhost:3000'
  const map = async () => ({ source: `file://${root}/app/other.jsx`, line: 40, column: 1 })
  const place = (query: string) =>
    resolveFrame({ url: `${origin}/_next/old.js?${query}`, line: 9, column: 1 }, root, origin, {
      map,
    })
  const page = { file: 'app/page.jsx', line: 1, approximate: true, swapped: true as const }
  expect(await place('id=%255Bproject%255D/app/page.jsx+%255Bapp-client%255D+%2528x%2529')).toEqual(
    page,
  )
  expect(await place('id=%255Bproject%255D%252Fapp%252Fpage.jsx+%255Bapp-client%255D')).toEqual(
    page,
  )
  expect(await place('id=%255Bproject%255D/app/gone.jsx+x')).toBeNull()
  expect(await place('id=%255Bproject%255D/../../../etc/hosts+x')).toBeNull()
  expect(await place('id=%25')).toBeNull()
  rmSync(root, { recursive: true, force: true })
})

test('a map read for an earlier load of the page isn’t used for the next', async () => {
  let line = 5
  let asked = 0
  const script = 'http://localhost:5173/since.js'
  const real = globalThis.fetch
  globalThis.fetch = (async (url: string | URL | Request) => {
    asked++
    return new Response(
      `${url}`.endsWith('.map')
        ? makeSourceMap('App.jsx', line, 0)
        : '//# sourceMappingURL=a.js.map',
    )
  }) as typeof fetch
  const at = async (since?: number) =>
    (await mapPosition(script, 1, 1, undefined, globalThis.fetch, since))?.line
  expect(await at(1000)).toBe(5)
  line = 8
  expect(await at(1000)).toBe(5)
  expect(asked).toBe(2)
  expect(await at(2000)).toBe(8)
  globalThis.fetch = real
})

test('whether a script is built from a file, with some code in it', async () => {
  const map = (content: unknown) =>
    `//# sourceMappingURL=data:application/json;base64,${Buffer.from(
      JSON.stringify({ version: 3, sources: ['App.jsx'], sourcesContent: content, mappings: '' }),
    ).toString('base64')}`
  const ask = (text: string, status = 200) =>
    isBuiltFrom(
      'http://localhost:5173/src/App.jsx',
      { code: 'function App() {}', source: 'the file', file: 'src/App.jsx' },
      (async () => new Response(text, { status })) as unknown as typeof fetch,
    )
  const script = 'import x\nfunction App() {}\n'
  expect(await ask(script + map(['the file']))).toBe(true)
  expect(await ask(script + map(['another']))).toBe(false)
  expect(await ask(`function App() { }\n${map(['the file'])}`)).toBe(false)
  expect(await ask(script + map(undefined))).toBe(false)
  expect(await ask(script)).toBe(false)
  expect(await ask(script + map(['the file']), 500)).toBe(false)
})

test('whether an element is made where it was found, in the script as it’s served now', async () => {
  const code = 'function App() { jsxDEV("p") }'
  const line = `const a = 1; ${code}; jsxDEV("p")`
  const map = (source: string, content = 'the file', other = 'another', its = 'src/b.jsx') => {
    const map = new SourceMapGenerator({ file: 'a.js' })
    for (const column of [13, line.indexOf('jsxDEV'), line.lastIndexOf('jsxDEV')])
      map.addMapping({ source, original: { line: 4, column: 6 }, generated: { line: 2, column } })
    const start = { line: 1, column: 0 }
    map.addMapping({ source: its, original: start, generated: start })
    map.setSourceContent(source, content)
    map.setSourceContent(its, other)
    return Buffer.from(map.toString()).toString('base64')
  }
  const ask = (more: object, its = map('src/a.jsx'), script = `\n${line}`) => {
    const column = line.indexOf('jsxDEV') + 1
    const within = [{ code, line: 2, column: line.indexOf('()') + 1 }]
    const at = { line: 2, column, found: { line: 4, column: 7 }, within, ...more }
    return isBuiltFrom(
      'http://localhost:5173/a.js',
      { code, source: 'the file', file: 'src/a.jsx', at },
      (async () =>
        new Response(
          `${script}\n//# sourceMappingURL=data:application/json;base64,${its}`,
        )) as unknown as typeof fetch,
    )
  }
  expect(await ask({})).toBe(true)
  // Found by an older map, somewhere else
  expect(await ask({ found: { line: 5, column: 7 } })).toBe(false)
  expect(await ask({ found: { line: 4, column: 8 } })).toBe(false)
  // Before that code, after it, and past the script's end
  for (const column of [1, line.lastIndexOf('jsxDEV') + 1])
    expect(await ask({ column })).toBe(false)
  expect(await ask({ line: 9 })).toBe(false)
  expect(await ask({}, undefined, `\n ${line}`)).toBe(false)
  expect(await ask({}, undefined, line)).toBe(false)
  // Of another file, or of this one as it was while another reads as it does now
  expect(await ask({}, map('src/c.jsx', 'the file', 'the file', 'src/a.jsx'))).toBe(false)
  expect(await ask({}, map('src/a.jsx', 'the old file', 'the file'))).toBe(false)
  // Where V8 says each kind of function is: at its bracket, or at its start
  for (const [code, at] of [
    ['async function (a) { jsxDEV() }', '(a)'],
    ['({ a = (1) }) => jsxDEV()', '('],
    ['async (a) => jsxDEV()', 'async'],
    ['class App { render() { jsxDEV() } }', 'class'],
  ]) {
    const line = `/*${' '.repeat(40)}*/ ${code}`
    const map = new SourceMapGenerator({ file: 'a.js' })
    const generated = { line: 2, column: line.indexOf('jsxDEV') }
    map.addMapping({ source: 'a.jsx', original: { line: 4, column: 6 }, generated })
    map.setSourceContent('a.jsx', 'the file')
    const within = [{ code, line: 2, column: line.indexOf(at) + 1 }]
    const its = Buffer.from(map.toString()).toString('base64')
    expect(await ask({ column: generated.column + 1, within }, its, `\n${line}`)).toBe(true)
  }
})

test('an app at a name of its own has its scripts and maps read for it, from its own address only', async () => {
  const app = 'https://myapp.test'
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gui-named-source-'))
  try {
    mkdirSync(join(root, 'src'))
    writeFileSync(join(root, 'src', 'App.tsx'), 'export const App = () => null\n')
    const has: Record<string, string> = {
      [`${app}/build/app.js`]: 'draw()\n//# sourceMappingURL=app.js.map',
      [`${app}/build/app.js.map`]: makeSourceMap('../src/App.tsx', 1, 0),
      [`${app}/build/away.js`]: 'draw()\n//# sourceMappingURL=https://evil.example/app.js.map',
    }
    const asked: string[] = []
    const read = async (url: string) => {
      asked.push(url)
      return has[url] ?? null
    }
    const at = (url: string) => ({ url, line: 1, column: 1 })
    expect(await resolveFrame(at(`${app}/build/app.js`), root, app, { read })).toMatchObject({
      file: 'src/App.tsx',
      line: 1,
      approximate: false,
    })
    expect(asked).toEqual([`${app}/build/app.js`, `${app}/build/app.js.map`])

    asked.length = 0
    expect(await resolveFrame(at(`${app}/build/away.js`), root, app, { read })).toBeNull()
    expect(await resolveFrame(at('https://other.test/app.js'), root, app, { read })).toBeNull()
    expect(await resolveFrame(at(`${app}:9000/build/app.js`), root, app, { read })).toBeNull()
    // Without the user's yes (`read`), a name's scripts are any website's.
    expect(await resolveFrame(at(`${app}/build/app.js`), root, app)).toBeNull()
    expect(asked).toEqual([`${app}/build/away.js`])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('the worker answers with what was read for it, and fetches nothing else', async () => {
  const given = fetchGiven({ 'https://myapp.test/a.js': 'code' })
  expect(await fetchText('https://myapp.test/a.js', 'https://myapp.test', given)).toBe('code')
  expect(await fetchText('https://myapp.test/b.js', 'https://myapp.test', given)).toBeNull()
  expect(await fetchText('https://myapp.test/toString', 'https://myapp.test', given)).toBeNull()
})
