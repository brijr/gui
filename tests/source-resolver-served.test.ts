import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SourceMapGenerator } from 'source-map-js'
import type { MappedPosition } from '../src/main/source-map-protocol'
import { mapServedPosition } from '../src/main/source-map-worker'
import { type DrawnElement, type ResolveOptions, resolveStack } from '../src/main/source-resolver'

// What a Next.js server component drew names the built file that ran on the server. Gui asks
// the app's server for that file's map, and names a source only when the file on disk is still
// the one that was built and holds the very element there. The page can send any stack.

const ORIGIN = 'http://localhost:3000'
const CARD = `import { Pill } from './pill'

export async function Card({ title }: { title: string }) {
  return (
    <section id="card" className="card wide">
      <h2>{title}</h2>
      <p>Made on the server</p>
      <Pill />
      <p className="note">Made on the server</p>
      <a {...link} id="other">Go</a>
      <img alt="the id of it" id="pic" />
      <b onClick={() => go({ to: '/' })} id='one'>
        Two
        lines &amp; more
      </b>
      <i id={name} className={'x'} />
    </section>
  )
}
`
const folders: string[] = []
let root = ''

beforeEach(async () => {
  const folder = await realpath(await mkdtemp(join(tmpdir(), 'gui-served-')))
  folders.push(folder)
  root = join(folder, 'app')
  await write('src/card.tsx', CARD)
})
afterAll(async () => {
  for (const folder of folders) await rm(folder, { recursive: true, force: true })
})

async function write(file: string, text: string) {
  await mkdir(join(root, file, '..'), { recursive: true })
  await writeFile(join(root, file), text)
}

const el = (tag: string, more: Partial<DrawnElement> = {}): DrawnElement => ({
  tag,
  id: null,
  className: null,
  text: null,
  ...more,
})
/** The place in CARD where `text` starts, as a map gives it. */
function at(text: string, source = CARD) {
  const before = source.slice(0, source.indexOf(text)).split('\n')
  return { line: before.length, column: (before.at(-1) ?? '').length + 1 }
}

const CHUNK = '/p/.next/dev/server/chunks/ssr/%5Broot%5D_1._.js'
const frame = (url: string) => `    at Card (${url}:18:270)`
const stackOf = (...urls: string[]) =>
  ['Error: react-stack-top-frame', ...urls.map(frame)].join('\n')

type Answer = Partial<MappedPosition> | null
/** Resolves a stack with a server that answers `answer`, for the `h2` of CARD unless told. */
async function resolveWith(
  answer: Answer | ((n: number) => Answer),
  options: Partial<ResolveOptions> & { stack?: string; origin?: string | null } = {},
) {
  const asked: string[] = []
  const { stack = stackOf(`file://${CHUNK}`), origin = ORIGIN, ...rest } = options
  const found = await resolveStack(stack, root, origin ?? undefined, {
    drawn: el('h2', { text: 'Hello' }),
    map: async (url, _line, _column, _origin, served) => {
      if (!served) return null
      asked.push(url)
      const given = typeof answer === 'function' ? answer(asked.length) : answer
      return (
        given && { source: `file://${root}/src/card.tsx`, content: CARD, ...at('<h2>'), ...given }
      )
    },
    ...rest,
  })
  return { found, asked }
}
const names = (asked: string[]) => asked.map((url) => new URL(url).searchParams.get('filename'))
const HERE = { file: 'src/card.tsx', ...at('<h2>'), approximate: false, atTag: true } as const

describe('an element a server component drew', () => {
  test('names its own source, at the tag', async () => {
    const { found, asked } = await resolveWith({})
    expect(found).toEqual(HERE)
    expect(asked).toHaveLength(1)
    expect(new URL(asked[0]).origin).toBe(ORIGIN)
    expect(new URL(asked[0]).pathname).toBe('/__nextjs_source-map')
  })

  test('is asked for by the name the running code goes by', async () => {
    const swapped =
      'file:///p/.next/dev/server/chunks/ssr/%5Broot%5D_1._.js?id=%5Bproject%5D/card.tsx+%5Bapp-rsc%5D'
    const cases = [
      [
        'file:///p/.next/dev/server/chunks/ssr/[root]_1._.js',
        `file://${encodeURI('/p/.next/dev/server/chunks/ssr/')}[root]_1._.js`,
      ],
      [
        'C:\\p x\\.next\\dev\\server\\chunks\\ssr\\[root]_1._.js',
        'file:///C:/p%20x/.next/dev/server/chunks/ssr/[root]_1._.js',
      ],
      ['file:///p%20q/.next/server/app/page.js', 'file:///p%2520q/.next/server/app/page.js'],
      [swapped, swapped],
      ['webpack-internal:///(rsc)/./src/card.tsx', 'webpack-internal:///(rsc)/./src/card.tsx'],
    ]
    for (const [url, name] of cases) {
      const { found, asked } = await resolveWith({}, { stack: stackOf(url) })
      expect(found).toEqual(HERE)
      expect(decodeURI(names(asked)[0] ?? '')).toBe(decodeURI(name))
    }
    // The bracket is what tells the running code's name from the file's.
    const { asked } = await resolveWith({}, { stack: stackOf(cases[0][0]) })
    expect(names(asked)).toEqual(['file:///p/.next/dev/server/chunks/ssr/%5Broot%5D_1._.js'])
  })

  test('from a package: the frame that used it, or nothing', async () => {
    const stack = stackOf(`file://${CHUNK}`, `file://${CHUNK}`)
    const library = { source: 'file:///p/node_modules/ui/index.js' }
    expect((await resolveWith((n) => (n === 1 ? library : {}), { stack })).found).toEqual(HERE)
    expect((await resolveWith(library, { stack })).found).toBeNull()
    const encoded = { source: 'file:///p/%6eode_modules/ui/index.js' }
    expect((await resolveWith((n) => (n === 1 ? encoded : {}), { stack })).found).toEqual(HERE)
  })

  test('without an answer has no source: not the built file, not its caller', async () => {
    const stack = stackOf(`file://${CHUNK}`, `file://${CHUNK}`)
    const { found, asked } = await resolveWith((n) => (n === 1 ? null : {}), { stack })
    expect(found).toBeNull()
    expect(asked).toHaveLength(1)
    // Even when the built file is there, inside the project.
    await write('.next/dev/server/chunks/ssr/a.js', 'x')
    await write('.next/server/app/page.js', 'x')
    await write('build/server/chunks/a.js', 'x')
    for (const built of [
      '.next/dev/server/chunks/ssr/a.js',
      '.next/server/app/page.js',
      'build/server/chunks/a.js',
    ]) {
      const missing = await resolveWith(null, { stack: stackOf(`file://${root}/${built}`) })
      expect(missing.found).toBeNull()
    }
  })

  test('built by webpack keeps its file, roughly, without an answer', async () => {
    const stack = stackOf('webpack-internal:///(rsc)/./src/card.tsx')
    const { found } = await resolveWith(null, { stack })
    expect(found).toEqual({ file: 'src/card.tsx', line: 18, approximate: true })
  })

  test('asks nobody for a website, another machine, or a script of the page', async () => {
    expect((await resolveWith({}, { origin: null })).asked).toEqual([])
    const remote = await resolveWith({}, { remote: true, allowedOrigin: ORIGIN })
    expect(remote.asked).toEqual([])
    for (const url of [
      `${ORIGIN}/_next/static/chunks/a.js`,
      'http://evil.test/a.js',
      'node:internal/x',
    ])
      expect((await resolveWith({}, { stack: stackOf(url) })).asked).toEqual([])
  })
})

describe('no source at all', () => {
  const none = async (answer: Answer, options = {}) =>
    expect((await resolveWith(answer, options)).found).toBeNull()

  test('outside the project, by any way of writing it', async () => {
    await writeFile(join(root, '../secret.tsx'), CARD)
    await symlink(join(root, '../secret.tsx'), join(root, 'src/link.tsx'))
    await symlink(join(root, '..'), join(root, 'out'))
    const secret = join(root, '../secret.tsx')
    for (const source of [
      `file://${secret}`,
      secret,
      `file://${root}/../secret.tsx`,
      `file://${root}/src/../../secret.tsx`,
      `file://${root}/%2e%2e/secret.tsx`,
      `file://${root}/src%2f..%2f..%2fsecret.tsx`,
      `${root}\\..\\secret.tsx`,
      '../secret.tsx',
      '[project]/../secret.tsx',
      'webpack:///../secret.tsx',
      '/etc/passwd',
      'file://other-host/share/card.tsx',
      'http://evil.test/src/../../secret.tsx',
      `file://${root}/src/link.tsx`,
      `file://${root}/out/secret.tsx`,
    ])
      await none({ source })
  })

  test('for what is no JSX source, too large, missing or a folder', async () => {
    await write('.env', CARD)
    await write('data.json', CARD)
    await write('node_modules/ui/index.tsx', CARD)
    await mkdir(join(root, 'src/folder.tsx'))
    await symlink(join(root, 'node_modules/ui/index.tsx'), join(root, 'src/ui.tsx'))
    for (const file of ['.env', 'data.json', 'src/folder.tsx', 'src/gone.tsx', 'src/ui.tsx'])
      await none({ source: `file://${root}/${file}` })
    const huge = CARD + ' '.repeat(2_000_000)
    await write('src/huge.tsx', huge)
    await none({ source: `file://${root}/src/huge.tsx`, content: huge })
  })

  test('when the file is no longer what was built', async () => {
    await none({ content: null })
    await none({ content: undefined })
    await none({ content: CARD.replace('Go', 'Go on') })
    await write('src/card.tsx', `// one more line\n${CARD}`)
    await none({})
  })

  test('without knowing what React drew, or a column', async () => {
    await none({}, { drawn: undefined })
    await none({ column: undefined })
  })

  test('past the end, or beside the tag', async () => {
    await none({ line: 900 })
    await none({ column: 900 })
    await none({ column: at('<h2>').column + 1 })
    await none({ line: at('<h2>').line - 2, column: 1 })
  })
})

test('Windows line ends and a mark at the start are no other version', async () => {
  await write('src/card.tsx', `\uFEFF${CARD.replaceAll('\n', '\r\n')}`)
  expect((await resolveWith({})).found).toEqual(HERE)
})

describe('the element has to be the one written there', () => {
  const fits = async (tag: string, drawn: DrawnElement) =>
    (await resolveWith(at(tag), { drawn })).found !== null

  test('by its tag', async () => {
    expect(await fits('<h2>', el('h3'))).toBe(false)
    // A component draws what it likes; its own place is what React gave.
    expect(await fits('<Pill', el('span'))).toBe(true)
  })

  test('by its id and classes', async () => {
    const section = '<section'
    const right = { id: 'card', className: 'card wide' }
    expect(await fits(section, el('section', right))).toBe(true)
    expect(await fits(section, el('section', { ...right, className: ' card  wide' }))).toBe(true)
    expect(await fits(section, el('section', { ...right, id: 'cards' }))).toBe(false)
    expect(await fits(section, el('section', { ...right, id: null }))).toBe(false)
    expect(await fits(section, el('section', { ...right, className: 'card' }))).toBe(false)
    expect(await fits('<h2>', el('h2', { id: 'x' }))).toBe(false)
    expect(await fits('<h2>', el('h2', { className: 'x' }))).toBe(false)
    // An id among an attribute's words, or an object's, is no id.
    expect(await fits('<img', el('img', { id: 'pic' }))).toBe(true)
    expect(await fits('<img', el('img', { id: 'pic2' }))).toBe(false)
    expect(await fits('<b ', el('b', { id: 'one' }))).toBe(true)
    expect(await fits('<b ', el('b', { id: 'two' }))).toBe(false)
    // Computed: any will do.
    expect(await fits('<i ', el('i', { id: 'x', className: 'x' }))).toBe(true)
    // Spread props can hold either.
    expect(await fits('<a ', el('a', { className: 'any', id: 'x', text: 'Go' }))).toBe(true)
  })

  test('by its text', async () => {
    const text = 'Made on the server'
    expect(await fits('<p>', el('p', { text }))).toBe(true)
    expect(await fits('<p>', el('p', { text: 'Made in the server' }))).toBe(false)
    expect(await fits('<p>', el('p'))).toBe(false)
    // The neighbour with the same words is told apart by its classes.
    expect(await fits('<p>', el('p', { text, className: 'note' }))).toBe(false)
    expect(await fits('<p className', el('p', { text, className: 'note' }))).toBe(true)
    // Written with a character reference, or computed: nothing to compare.
    expect(await fits('<b ', el('b', { id: 'one', text: 'Two lines & more' }))).toBe(true)
    expect(await fits('<h2>', el('h2', { text: 'whatever' }))).toBe(true)
  })
})

test('a tag with thousands of attributes is read in no time', async () => {
  const attrs = ' a={{b:1}} {...c} d'.repeat(5000)
  const source = `<p${attrs}${' '.repeat(5000)}{ x`
  await write('src/card.tsx', source)
  const started = performance.now()
  await resolveWith({ content: source, line: 1, column: 1 }, { drawn: el('p') })
  expect(performance.now() - started).toBeLessThan(500)
})

describe('the map the server gives', () => {
  const url = `${ORIGIN}/__nextjs_source-map?filename=a`
  function map(name = 'file:///p/card.tsx', line = 6, content: string | null = CARD) {
    const made = new SourceMapGenerator({ file: 'a.js' })
    made.addMapping({
      generated: { line: 18, column: 200 },
      original: { line, column: 6 },
      source: name,
    })
    made.addMapping({
      generated: { line: 18, column: 300 },
      original: { line: 40, column: 2 },
      source: name,
    })
    if (content !== null) made.setSourceContent(name, content)
    return made.toString()
  }
  const server = (...answers: (() => Response)[]) => {
    const asked: string[] = []
    const give = async (input: string | URL | Request) => {
      asked.push(String(input instanceof Request ? input.url : input))
      return (answers[asked.length - 1] ?? answers.at(-1))?.() ?? new Response('', { status: 404 })
    }
    return { asked, fetch: give as typeof fetch }
  }

  test('gives the place, 1-based, and what was built', async () => {
    const { asked, fetch } = server(() => new Response(map()))
    expect(await mapServedPosition(url, 18, 270, fetch)).toEqual({
      source: 'file:///p/card.tsx',
      line: 6,
      column: 7,
      content: CARD,
    })
    expect(asked).toEqual([url])
    expect((await mapServedPosition(url, 18, 301, fetch))?.line).toBe(40)
    expect((await mapServedPosition(url, 18, 300, fetch))?.line).toBe(6)
    expect(await mapServedPosition(url, 17, 270, fetch)).toBeNull()
  })

  test('is asked for again at each pick: an edit changes it', async () => {
    const { asked, fetch } = server(
      () => new Response(map()),
      () => new Response(map()),
      () => new Response(map(undefined, 9)),
    )
    const lines = []
    for (let i = 0; i < 3; i++) lines.push((await mapServedPosition(url, 18, 270, fetch))?.line)
    expect(lines).toEqual([6, 6, 9])
    expect(asked).toHaveLength(3)
  })

  test('is not mixed up with another file’s', async () => {
    const { fetch } = server(
      () => new Response(map()),
      () => new Response(map('file:///p/b.tsx')),
    )
    await mapServedPosition(url, 18, 270, fetch)
    expect((await mapServedPosition(`${url}b`, 18, 270, fetch))?.source).toBe('file:///p/b.tsx')
  })

  test('follows no link in it, and none elsewhere', async () => {
    const linked = JSON.stringify({ ...JSON.parse(map()), sourceMappingURL: 'http://evil.test/m' })
    const one = server(() => new Response(linked))
    await mapServedPosition(url, 18, 270, one.fetch)
    expect(one.asked).toEqual([url])
    const away = () =>
      new Response(null, { status: 302, headers: { location: 'http://evil.test/m' } })
    const two = server(away, () => new Response(map()))
    expect(await mapServedPosition(url, 18, 270, two.fetch)).toBeNull()
    expect(two.asked).toEqual([url])
    const three = server(() => new Response(map()))
    expect(await mapServedPosition('http://evil.test/m', 18, 270, three.fetch)).toBeNull()
    expect(three.asked).toEqual([])
  })

  test('is not waited for when the server hangs', async () => {
    const hang = ((_url: URL, init: RequestInit) =>
      new Promise((_, no) => {
        init.signal?.addEventListener('abort', () => no(new Error('aborted')))
      })) as unknown as typeof fetch
    const started = performance.now()
    expect(await mapServedPosition(url, 18, 270, hang)).toBeNull()
    expect(performance.now() - started).toBeLessThan(2500)
  })

  test('that is none, or broken, gives nothing', async () => {
    for (const body of [
      '',
      '<!doctype html>',
      '{}',
      'null',
      '[]',
      '{"version":3}',
      map().slice(0, -9),
    ]) {
      const { fetch } = server(() => new Response(body))
      expect(await mapServedPosition(url, 18, 270, fetch).catch(() => null)).toBeNull()
    }
    for (const status of [204, 404, 500]) {
      const { fetch } = server(() => new Response(status === 204 ? null : map(), { status }))
      expect(await mapServedPosition(url, 18, 270, fetch)).toBeNull()
    }
    expect(
      (
        await mapServedPosition(
          url,
          18,
          270,
          server(() => new Response(map(undefined, 6, null))).fetch,
        )
      )?.content,
    ).toBeNull()
  })
})
