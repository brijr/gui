import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DevServer } from '../src/main/dev-server'
import { FIND_WRITTEN, findServed, NOTE_TEXTS, SERVED_BY } from '../src/main/served-text'
import { savedAs } from '../src/main/site-watch'
import { StaticServer } from '../src/main/static-server'
import { rewriteText, writtenAt } from '../src/main/text-edit'

// A text of a plain HTML page is written into the file Gui's own server sent for it, once it's
// sure which one it is there. e2e/static-html.spec.ts does it all in the real preview.

let base = ''
let root = ''
let server: StaticServer
beforeAll(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'gui-served-text-')))
  root = join(base, 'site')
  await mkdir(root)
  server = await StaticServer.start(root)
})
afterAll(async () => {
  await server.close()
  await rm(base, { recursive: true, force: true })
})

/** What the page would say: where the server says it is from, and which `<tag` of it is meant. */
async function page(
  path: string,
  tag: string,
  {
    nth = 0,
    loaded = [],
    site = server.url,
    ...facts
  }: { nth?: number; loaded?: string[]; site?: string; [fact: string]: unknown } = {},
) {
  const reply = await fetch(new URL(path, site))
  const by = /desc="(.*)"/.exec(reply.headers.get('server-timing') ?? '')?.[1] ?? null
  const asked: unknown[][] = []
  const ask = async (fn: string, args: unknown[] = []) => {
    if (fn === SERVED_BY) return { by, scripts: loaded }
    expect(fn).toBe(FIND_WRITTEN)
    asked.push(args)
    const [html, , mark] = args as string[]
    const at = [...html.matchAll(new RegExp(`<${tag} ${mark}="(\\d+)"`, 'g'))][nth]?.[1]
    return at ? { at: Number(at), scripts: '', ...facts } : null
  }
  return { ask, asked }
}

/** Edits `before` to `after` as the tab does; the file after it, or null when it's the agent's. */
async function edit(
  file: string,
  before: string,
  after: string,
  ...[path, tag, more]: Parameters<typeof page>
) {
  const { ask } = await page(path, tag, more)
  const since = Date.now() + 30
  const source = await findServed(ask, root, before)
  if (!source) return null
  expect(source.file).toBe(file)
  const place = writtenAt({ source, tag: tag.toLowerCase() })
  const wrote = await rewriteText(join(root, file), before, after, place, since)
  return wrote ? readFile(join(root, file), 'latin1') : null
}
/** Saved a moment later, as a person would: until the clock Windows stamps files with ticks on. */
async function saveAgain(file: string, html: string) {
  const { ctimeMs } = await stat(file)
  do await writeFile(file, html)
  while ((await stat(file)).ctimeMs === ctimeMs)
}
const latin = (text: string) => Buffer.from(text, 'utf8').toString('latin1')

describe('the file is the one Gui served', () => {
  const html = '<main>\n  <p>Buy</p>\n  <p class="b">Buy</p>\n</main>\n'
  test('index.html for a folder, and any other by its name; of equal texts, the one meant', async () => {
    await mkdir(join(root, 'shop é'), { recursive: true })
    for (const [file, path] of [
      ['index.html', '/'],
      ['index.html', '/index.html?x=1'],
      ['shop é/index.html', '/shop%20%C3%A9'],
      ['shop é/more.htm', '/shop%20%C3%A9/more.htm'],
    ]) {
      await writeFile(join(root, file), html)
      expect(await edit(file, 'Buy', 'Sell', path, 'p', { nth: 1 })).toBe(
        html.replace('"b">Buy', '"b">Sell'),
      )
    }
  })

  test('not once it was saved again, before the edit or while the page is asked', async () => {
    const file = join(root, 'saved.html')
    await writeFile(file, html)
    const { ask } = await page('/saved.html', 'p')
    expect(await findServed(ask, root, 'Buy')).not.toBeNull()
    const meanwhile = async (fn: string, args?: unknown[]) => {
      if (fn === FIND_WRITTEN) await saveAgain(file, html)
      return ask(fn, args)
    }
    expect(await findServed(meanwhile, root, 'Buy')).toBeNull()
    expect(await findServed(ask, root, 'Buy')).toBeNull()
  })

  test('not a page nobody says the file of, or says a file of outside the project for', async () => {
    await writeFile(join(root, 'index.html'), html)
    await writeFile(join(base, 'outside.html'), html)
    await symlink(join(base, 'outside.html'), join(root, 'out.html')).catch(() => undefined)
    expect((await fetch(new URL('/out.html', server.url))).status).toBe(404)
    const { ask } = await page('/', 'p')
    const says = (by: unknown) => (fn: string, args?: unknown[]) =>
      fn === SERVED_BY ? Promise.resolve({ by, scripts: [] }) : ask(fn, args)
    const { by } = (await ask(SERVED_BY)) as { by: string }
    const saved = by.split(' ')[1]
    expect(await findServed(says(by), root, 'Buy')).not.toBeNull()
    for (const other of [null, 7, '', 'index.html', `..%2Foutside.html ${saved}`, `% ${saved}`])
      expect(await findServed(says(other), root, 'Buy')).toBeNull()
    expect(await findServed(async () => null, root, 'Buy')).toBeNull()
    // Only pages are written, whatever a worker of the page's answered for itself.
    const js = join(root, 'markup.js')
    await writeFile(js, html)
    expect(await findServed(says(`markup.js ${savedAs(await stat(js))}`), root, 'Buy')).toBeNull()
  })

  // OneDrive and the like mark a file some seconds after it was saved, and the page stays.
  test('one that was only marked since is still it, unless its time is in whole seconds', async () => {
    const file = join(root, 'cloud.html')
    const mark = async () => {
      const { ctimeMs } = await stat(file)
      do for (const mode of [0o400, 0o600]) await chmod(file, mode)
      while ((await stat(file)).ctimeMs === ctimeMs)
    }
    await writeFile(file, html)
    // A moment of its own, never a whole second.
    await utimes(file, 1_700_000_000.5, 1_700_000_000.5)
    const { ask } = await page('/cloud.html', 'p')
    await mark()
    expect(await findServed(ask, root, 'Buy')).not.toBeNull()
    expect(await edit('cloud.html', 'Buy', 'Sell', '/cloud.html', 'p')).toBe(
      html.replace('Buy', 'Sell'),
    )
    // Two quick saves can have such a time, so the page reloads for a mark too.
    await writeFile(file, html)
    await utimes(file, 1_700_000_000, 1_700_000_000)
    const whole = await page('/cloud.html', 'p')
    expect(await findServed(whole.ask, root, 'Buy')).not.toBeNull()
    await mark()
    expect(await findServed(whole.ask, root, 'Buy')).toBeNull()
  })

  test('a link inside the project leads to the file it is; one with two names is left', async () => {
    await writeFile(join(root, 'real.html'), html)
    if (process.platform !== 'win32') {
      await symlink('real.html', join(root, 'alias.html'))
      expect(await edit('real.html', 'Buy', 'Sell', '/alias.html', 'p')).toBe(
        html.replace('Buy', 'Sell'),
      )
    }
    await link(join(root, 'real.html'), join(root, 'twin.html'))
    expect(await edit('real.html', 'Buy', 'Sell', '/twin.html', 'p')).toBeNull()
  })

  test('a page in public/ is found there, never at the root, and so are its scripts', async () => {
    const files = ['public/index.html', 'public/shop é/our café.html', 'public/shop é/index.html']
    await mkdir(join(root, 'public/shop é'), { recursive: true })
    // Opened through a link to the project, as a folder on another disk can be.
    const opened = join(base, 'opened')
    await symlink(root, opened, 'junction')
    const dev = new DevServer(join(opened, 'public'))
    const site = await dev
      .startStatic(join(opened, 'public'), 'public/index.html', opened)
      .then(() => dev.state.url ?? '')
    const go = (file: string, path: string, more = {}) =>
      edit(file, 'Buy', 'Sell', path, 'p', { site, nth: 1, ...more })
    try {
      // The root has files of the same names, with the same words in the same places.
      await mkdir(join(root, 'shop é'), { recursive: true })
      await mkdir(join(root, 'public/js'), { recursive: true })
      await writeFile(join(root, 'public/js/words.js'), 'words = ["Buy"]')
      const twins = files.map((file) => join(root, file.slice('public/'.length)))
      for (const file of [...twins, ...files.map((name) => join(root, name))])
        await writeFile(file, html)
      const sold = html.replace('"b">Buy', '"b">Sell')
      expect(await go(files[0], '/', { loaded: ['/js/words.js'] })).toBeNull()
      expect(await go(files[0], '/', { loaded: ['/js/gone.js'] })).toBe(sold)
      expect(await go(files[1], '/shop%20%C3%A9/our%20caf%C3%A9.html')).toBe(sold)
      expect(await go(files[2], '/shop%20%C3%A9')).toBe(sold)
      for (const twin of twins) expect(await readFile(twin, 'utf8')).toBe(html)
      // A folder nobody can read the name of: nothing is sure.
      const { ask } = await page('/', 'p', { site })
      const { by } = (await ask(SERVED_BY)) as { by: string }
      expect(by).toEndWith(' public')
      const broken = (fn: string, args?: unknown[]) =>
        fn === SERVED_BY ? Promise.resolve({ by: `${by}%`, scripts: [] }) : ask(fn, args)
      expect(await findServed(ask, root, 'Sell')).not.toBeNull()
      expect(await findServed(broken, root, 'Sell')).toBeNull()
    } finally {
      await dev.dispose()
    }
  })

  test('only a page says which file it is', async () => {
    await writeFile(join(root, 'a.js'), '1')
    expect((await fetch(new URL('/a.js', server.url))).headers.get('server-timing')).toBeNull()
  })
})

describe('every other byte stays', () => {
  test('Windows line ends, a byte order mark, no line end, letters of all kinds', async () => {
    const html = '\uFEFF<!doctype html>\r\n<h1>Olá\r\n  você</h1><p>日本 🎉</p>\r\n<i>x</i>'
    await writeFile(join(root, 'bytes.html'), html)
    const after = await edit('bytes.html', 'Olá\n  você', 'Até já 🙂', '/bytes.html', 'h1')
    expect(after).toBe(latin(html.replace('Olá\r\n  você', 'Até já 🙂')))
    // The mark isn't the page's, as Chromium reads it.
    const { ask, asked } = await page('/bytes.html', 'p')
    expect(await findServed(ask, root, '日本 🎉')).toMatchObject({ line: 2, column: 19 })
    expect(asked[0][0]).toStartWith('<!doctype')
  })

  test('another encoding is left to the agent', async () => {
    const html = '<meta charset="iso-8859-1"><h1>Menu</h1><p>Caf\xe9</p>'
    await writeFile(join(root, 'latin.html'), Buffer.from(html, 'latin1'))
    expect(await edit('latin.html', 'Menu', 'Card', '/latin.html', 'h1')).toBeNull()
    const wide = Buffer.from('\uFEFF<h1>Menu</h1>', 'utf16le')
    await writeFile(join(root, 'wide.html'), wide)
    expect(await edit('wide.html', 'Menu', 'Card', '/wide.html', 'h1')).toBeNull()
  })

  test('a tag in capitals, and after letters that aren’t ASCII only where no other can be it', async () => {
    const html = '<P>Buy</P><P>Buy</P>\n<p>é</p><p>Buy</p>\n<b>é</b><p>Sell</p>'
    await writeFile(join(root, 'tags.html'), html)
    const at = (tag: string, nth: number) =>
      edit('tags.html', 'Buy', 'Hi', '/tags.html', tag, { nth })
    expect(await at('p', 1)).toBeNull()
    expect(await at('P', 1)).toBe(latin(html.replace('</P><P>Buy', '</P><P>Hi')))
    expect(await edit('tags.html', 'Sell', 'Hi', '/tags.html', 'p', { nth: 2 })).toContain('<p>Hi')
  })
})

test('words a script has as a text of its own are the agent’s: both places have to change', async () => {
  await writeFile(join(root, 'said.html'), '<h1>Good day</h1>')
  await mkdir(join(root, 'js'), { recursive: true })
  await writeFile(join(root, 'js/en.json'), '{ "title": " Good  day " }')
  await writeFile(join(root, 'js/app.js'), 'log("A Good day", "Good day to you", Good, day)')
  const go = (more: Parameters<typeof page>[2]) =>
    edit('said.html', 'Good day', 'Hi', '/said.html', 'h1', more)
  expect(await go({ loaded: ['/js/en.json'] })).toBeNull()
  expect(await go({ scripts: "t = { title: 'Good day' }" })).toBeNull()
  expect(await go({ loaded: ['/js/app.js', '/gone.js', '/%'] })).toBe('<h1>Hi</h1>')
})

// The two functions that run in the page, over a page made of plain objects.

interface Fake {
  nodeType: number
  localName: string
  data: string
  childNodes: Fake[]
  parentNode: Fake | null
  attributes: Record<string, string>
}
type Child = Fake | string

/** `html` is told apart by nothing here: a "parsed" page is one a test made. */
function world() {
  let tell = (_records: object[]): void => undefined
  const node = (nodeType: number, localName: string, data: string, children: Child[]) => {
    const self = { nodeType, localName, data, childNodes: [], parentNode: null } as unknown as Fake
    self.attributes = {}
    const all = () => [self, ...self.childNodes.flatMap((one): Fake[] => within(one))]
    Object.defineProperties(self, {
      parentElement: { get: () => self.parentNode },
      closest: {
        value: (name: string) => {
          for (let up: Fake | null = self; up; up = up.parentNode)
            if (up.localName === name) return up
          return null
        },
      },
      getAttribute: { value: (name: string) => self.attributes[name] ?? null },
      all: { value: all },
      documentElement: { get: () => self.childNodes[0] },
      scripts: { value: [] },
      querySelectorAll: {
        value: (query: string) => {
          const [, name, value] = /\[(.*)="(.*)"\]/.exec(query) ?? []
          return all().filter((one) => one.attributes[name] === value)
        },
      },
      createTreeWalker: {
        value: (from: Fake) => {
          const texts = within(from).filter((one) => one !== from && one.nodeType === 3)
          return {
            currentNode: null as Fake | null,
            nextNode() {
              this.currentNode = texts.shift() ?? null
              return this.currentNode
            },
          }
        },
      },
    })
    put(self, children)
    return self
  }
  const within = (one: Fake) => (one as unknown as { all: () => Fake[] }).all()
  const put = (to: Fake, children: Child[]) => {
    for (const child of children) {
      const one = typeof child === 'string' ? node(3, '', child, []) : child
      one.parentNode = to
      to.childNodes.push(one)
    }
  }
  const el = (name: string, ...children: Child[]) => node(1, name, '', children)
  const doc = (...children: Child[]) => node(9, '', '', [el('html', el('body', ...children))])
  const document = doc()
  let written = doc()
  const scope: Record<string, unknown> = {
    document,
    DOMParser: class {
      parseFromString = () => written
    },
    MutationObserver: class {
      constructor(heard: (records: object[]) => void) {
        tell = heard
      }
      observe() {}
    },
  }
  scope.globalThis = scope
  const run = (code: string) => new Function(...Object.keys(scope), code)(...Object.values(scope))
  const body = document.childNodes[0].childNodes[0]
  run(NOTE_TEXTS)
  const take = (one: Fake) => {
    const from = one.parentNode as Fake
    from.childNodes.splice(from.childNodes.indexOf(one), 1)
    one.parentNode = null
    tell([{ type: 'childList', target: from, removedNodes: [one] }])
    return from
  }
  tell([{ type: 'childList', target: document, removedNodes: [] }])
  return {
    el,
    body,
    document,
    take,
    put,
    say: (text: Fake, data: string) => {
      const oldValue = text.data
      text.data = data
      tell([{ type: 'characterData', target: text, oldValue, removedNodes: [] }])
    },
    /** The file has these, marked 0, 1, 2… as they come. */
    file: (...children: Fake[]) => {
      written = doc(...children)
      within(written)
        .filter((one) => one.nodeType === 1 && !/^(?:html|body)$/.test(one.localName))
        .forEach((one, i) => {
          one.attributes.mark = String(i)
        })
      return written
    },
    find: (of: Fake, words: string) =>
      run(`return (${FIND_WRITTEN})`).call(of, '', words, 'mark')?.at ?? null,
  }
}

describe('which text of the file it is', () => {
  test('equal ones are told apart by their order; the edit is on the page already', () => {
    const { el, body, put, file, find, say } = world()
    const [a, b, c] = [el('p', 'Buy'), el('p', ' Buy\n'), el('p', 'Sell')]
    put(body, [a, el('div', b), c])
    file(el('p', 'Buy'), el('div', el('p', 'Buy')), el('p', 'Sell'))
    expect(find(a, 'Buy')).toBe(0)
    say(b.childNodes[0], 'Bought')
    expect(find(b, 'Buy')).toBe(2)
    expect(find(c, 'Sell')).toBe(3)
  })

  test('not when a script made one more, or took one away', () => {
    const { el, body, put, file, find, take } = world()
    const [a, b] = [el('p', 'Buy'), el('p', 'Buy')]
    put(body, [a, b])
    file(el('p', 'Buy'))
    expect(find(a, 'Buy')).toBeNull()
    file(el('p', 'Buy'), el('p', 'Buy'))
    expect(find(a, 'Buy')).toBe(0)
    // One of the file's went, one of a script's came: as many as before.
    take(b)
    put(body, [el('p', 'Buy')])
    expect(find(a, 'Buy')).toBeNull()
  })

  test('not when a script gave the words to a text that had others', () => {
    const { el, body, put, file, find, say } = world()
    const [a, b] = [el('p', 'Old'), el('p', '\n  Buy ')]
    put(body, [a, b])
    file(el('p', 'Old'), el('p', 'Buy'))
    say(a.childNodes[0], 'Buy')
    expect(find(a, 'Buy')).toBeNull()
    say(b.childNodes[0], 'Else')
    expect(find(a, 'Buy')).toBeNull()
  })

  test('put back where it was it counts again; moved, only when there is no other', () => {
    const { el, body, put, file, find, take } = world()
    const [a, b] = [el('p', 'Buy'), el('p', 'Buy')]
    put(body, [a, b])
    file(el('p', 'Buy'), el('p', 'Buy'))
    const text = a.childNodes[0]
    put(take(text), [text])
    expect(find(a, 'Buy')).toBe(0)
    put(take(a), [a])
    expect(find(a, 'Buy')).toBeNull()
    expect(find(b, 'Buy')).toBeNull()

    const one = world()
    const only = one.el('p', 'Buy')
    one.put(one.body, [only, one.el('i', 'x')])
    one.file(one.el('p', 'Buy'), one.el('i', 'x'))
    one.put(one.take(only), [only])
    expect(one.find(only, 'Buy')).toBe(0)
    // Its words went into another element.
    const [words, other] = [only.childNodes[0], one.el('p')]
    one.put(one.body, [other])
    one.take(words)
    one.put(other, [words])
    expect(one.find(other, 'Buy')).toBeNull()
  })

  test('not beside a child, in another tag, on a new document or without notes', () => {
    const { el, body, document, put, file, find } = world()
    const [a, mixed] = [el('p', 'Buy'), el('p', 'Sell', el('b'))]
    put(body, [a, mixed])
    file(el('p', 'Buy'), el('p', 'Sell', el('b')))
    expect(find(mixed, 'Sell')).toBeNull()
    expect(find(a, 'Buy')).toBe(0)
    file(el('h1', 'Buy'), el('p', 'Sell'))
    expect(find(a, 'Buy')).toBeNull()
    // The parser made two of one tag.
    const twice = file(el('p', 'Buy'), el('p', 'x'))
    twice.childNodes[0].childNodes[0].childNodes[1].attributes.mark = '0'
    expect(find(a, 'Buy')).toBeNull()
    file(el('p', 'Buy'), el('noscript', el('p', 'Buy')))
    expect(find(a, 'Buy')).toBe(0)
    // Opened and written again by a script: another document, that looks the same.
    const page = document.childNodes.splice(0, 1, el('html', body))
    expect(find(a, 'Buy')).toBeNull()
    document.childNodes.splice(0, 1, ...page)
    expect(find(a, 'Buy')).toBe(0)
  })
})
