// attack.ts <project> <kind> <seconds> <seed>: the reviewer's own attack. Sections of a page in files of the same names and
// words; formatters, git and undo save them; no marker in the markup says which tag an element is of (a ref does, which Gui never sees).
import { execFileSync, spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, posix } from 'node:path'
import { chromium } from 'playwright'

const [, , root, kind, seconds = '300', seedText = '1'] = process.argv
const SHARE = Number(process.env.NEW_SHARE || 0.8)
const WIN = process.platform === 'win32'
let seed = Number(seedText) * 104729 + kind.length * 31
const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648 }
const pick = <T,>(list: readonly T[]) => list[Math.floor(rnd() * list.length)]
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))

interface Kind { page: string; comps: string; dev: string; port: number; appDir?: string; client?: boolean; name?: string; server?: boolean; tanstack?: boolean }
const next = { dev: 'npx next dev -p 0', port: 3200 }, vite = { dev: 'npx vite --port 0 --strictPort', port: 5200 }
const KINDS: Record<string, Kind> = {
  'next-client': { ...next, page: 'app/page.tsx', comps: 'components', client: true },
  'next-before': { ...next, page: 'app/page.tsx', comps: 'app/_parts', client: true },
  'next-app': { ...next, page: 'app/page.tsx', comps: 'components', client: true, server: true },
  'next-pages': { ...next, page: 'pages/index.tsx', comps: 'components' },
  'next-webpack': { ...next, dev: 'npx next dev --webpack -p 0', page: 'app/page.tsx', comps: 'components', client: true },
  next15: { ...next, dev: 'npx next dev --turbopack -p 0', page: 'app/page.tsx', comps: 'components', client: true },
  mono: { ...next, appDir: 'apps/web', page: 'app/page.tsx', comps: '../../packages/ui/src', client: true },
  'vite-react': { ...vite, page: 'src/App.tsx', comps: 'src/components' },
  'vite-react18': { ...vite, page: 'src/App.tsx', comps: 'src/components' },
  'vite-tagged': { ...vite, page: 'src/App.tsx', comps: 'src/components' },
  'vite-inspector': { ...vite, page: 'src/App.tsx', comps: 'src/components' },
  'vite-nomap': { ...vite, page: 'src/App.tsx', comps: 'src/components' },
  'next-compiler': { ...next, page: 'app/page.tsx', comps: 'components', client: true },
  'vite-preact': { ...vite, page: 'src/app.tsx', comps: 'src/components' },
  'react-router': { ...vite, dev: 'npx react-router dev --port 0', page: 'app/routes/home.tsx', comps: 'app/components' },
  tanstack: { ...vite, dev: 'npx vite dev --port 0 --strictPort', page: 'src/routes/index.tsx', comps: 'src/components', tanstack: true },
}
const K = KINDS[kind], PORT = K.port + Object.keys(KINDS).indexOf(kind)
const app = K.appDir ? join(root, K.appDir) : root, origin = `http://localhost:${PORT}`

// --- the files
type Doc = { file: string; name: string; head: string[]; items: string[]; below: string[]; crlf: boolean; pretty: boolean; broken?: boolean }
let count = 100
/** What sort of tag each number is, for counting */
const sortOf: Record<string, string> = {}
const POOL = ['Learn more', 'Get started', 'Pricing', 'Learn more about our plans', 'Für alle']
const words = () => pick(POOL)
const ATTR = ['', '', '', ' className="btn"', ' className="btn primary"', ' title="Learn more"']
const mark = (sort: string, server = false) => { const n = ++count; sortOf[n] = sort; return server ? ` data-k={k(${n})}` : ` ref={r(${n})}` }
let onServer = false
const tag = (sort = 'plain', text = words(), name = pick(['p', 'p', 'h2', 'span', 'button', 'a'])) => `<${name}${pick(ATTR)}${mark(sort, onServer)}>${text}</${name}>`
const ITEMS: [number, string, () => string][] = [
  [9, 'plain', () => tag()],
  [2, 'twins', () => { const t = words(); return `<p${mark('twins', onServer)}>${t}</p><p${mark('twins', onServer)}>${t}</p>` }],
  [2, 'prop', () => `<p${mark('prop', onServer)}>{title}</p>`],
  [1, 'translated', () => `<p${mark('translated', onServer)}>{t('more')}</p>`],
  [1, 'cms', () => `{cms.posts.map((post) => <p key={post.id}${mark('cms', onServer)}>{post.title}</p>)}`],
  [2, 'list', () => `{[1, 2].map((i) => <p key={i}${mark('list', onServer)}>${words()}</p>)}`],
  [2, 'either', () => `{title === 'Pricing' ? <p${mark('either', onServer)}>${words()}</p> : <p${mark('either', onServer)}>${words()}</p>}`],
  [2, 'given', () => `<Wrap>${tag('given')}</Wrap>`],
  [1, 'nested', () => `<div><b>${words()}</b>${tag('nested')}</div>`],
  [1, 'comment', () => `{/* <p>${words()}</p> */}`],
  [1, 'string', () => `{'<p>Learn more</p>'.length > 99 ? null : ${tag('string')}}`],
  [1, 'spread', () => `<p${mark('spread', onServer)} {...rest}>${words()}</p>`],
]
const CLIENT: typeof ITEMS = [
  [2, 'render prop', () => `<Render>{() => ${tag('render prop')}}</Render>`],
  [3, 'render prop, own line', () => `<Render>
        {() => (
          ${tag('render prop, own line', words(), 'p')}
        )}
      </Render>`],
  [1, 'row', () => `<List row={() => ${tag('row')}} />`],
  [1, 'slot', () => `<Slot><a${mark('slot')}>${words()}</a></Slot>`],
  [1, 'memoed', () => `{useMemo(() => ${tag('memoed')}, [])}`],
  [1, 'kept', () => `{useState(() => ${tag('kept')})[0]}`],
]
function item() {
  const from = onServer ? ITEMS : [...ITEMS, ...CLIENT]
  let n = rnd() * from.reduce((sum, [w]) => sum + w, 0)
  for (const [w, , make] of from) if ((n -= w) < 0) return make()
  return tag()
}
const items = (n: number) => Array.from({ length: n }, item)
const IDS = ['p', 'a', 'b', 'c', 'd', 'e']
const FILES: Record<string, string> = { p: K.page, a: 'alpha/section.tsx', b: 'beta/section.tsx', c: 'gamma/section.tsx', d: 'hero/section.tsx', e: 'zeta/section.tsx' }
for (const id of IDS) if (id !== 'p') FILES[id] = posix.join(K.comps, FILES[id])
const NAME = ['Card', 'Card', 'Pricing', 'Hero']
/** Cards beside each other, as on a pricing page: of the same tags and words, each in a file of its own */
const SIBLING = !!process.env.SIBLING
/** Elements a component keeps from its first drawing, and lines that trade places with nothing longer or shorter */
const SWAP = !!process.env.SWAP
const keeper = (id: string): Doc => ({ file: FILES[id], name: id === 'p' ? 'Home' : 'Card', head: [], items: [...Array.from({ length: 4 }, () => `<p${mark('moves', onServer)}>Learn more</p>`), ...Array.from({ length: 4 }, () => `{useState(() => <p${mark('kept')}>Learn more</p>)[0]}`)].sort(() => rnd() - 0.5), below: items(1), crlf: false, pretty: true })
const card = (id: string): Doc => ({ file: FILES[id], name: id === 'p' ? 'Home' : `Card${id.toUpperCase()}`, head: [], items: [tag('card', words(), 'h2'), `<p${mark('card', onServer)}>Learn more about our plans</p>`, `<a className="btn"${mark('card', onServer)}>Learn more</a>`, `<button className="btn primary"${mark('card', onServer)}>Get started</button>`].sort(() => rnd() - 0.5).slice(0, 2 + Math.floor(rnd() * 3)), below: items(1), crlf: false, pretty: true })
const as = (id: string, run: () => Doc) => { onServer = id === 'p' && !!K.server; try { return run() } finally { onServer = false } }
const fresh = (id: string) => as(id, () => SWAP ? keeper(id) : SIBLING ? card(id) : ({ file: FILES[id], name: id === 'p' ? (kind === 'vite-preact' ? 'App' : 'Home') : pick(NAME), head: [], items: items(id === 'p' ? 7 : 4), below: items(2), crlf: rnd() < 0.12, pretty: rnd() < 0.6 }))
const rel = (to: string) => { const at = posix.relative(posix.dirname(K.page), to).replace(/\.tsx?$/, ''); return at.startsWith('.') ? at : `./${at}` }
/** As Prettier leaves it: what's long gets lines of its own. */
const pretty = (one: string) => one.replace(/(<\w+[^<>]*\((?:\d+)\)\}[^<>]*>)([^<>{}\n]{11,})(<\/\w+>)/g, '$1\n        $2\n      $3')

function source(doc: Doc) {
  const page = doc.file === K.page, server = page && K.server
  const show = (list: string[]) => doc.pretty ? list.map((one) => `      ${pretty(one)}\n`).join('') : `      ${list.join('')}\n`
  const lib = page ? rel(posix.join(K.comps, 'lib')) : '../lib'
  const text = `${K.client && !server ? "'use client'\n" : ''}${page && K.tanstack ? "import { createFileRoute } from '@tanstack/react-router'\n" : ''}${server ? `import { k } from '${rel(posix.join(K.comps, 'k'))}'\n` : `import { useMemo, useState } from 'react'\nimport { r } from '${page ? rel(posix.join(K.comps, 'rp')) : './r'}'\nimport { List, Render, Slot } from '${lib}'\n`}import { Wrap } from '${lib}'
import { cms, t } from '${page ? rel(posix.join(K.comps, 'words')) : '../words'}'
${page ? IDS.slice(1).map((id) => `import { Section as ${id.toUpperCase()} } from '${rel(FILES[id])}'\n`).join('') : ''}${doc.head.map((line) => `${line}\n`).join('')}
const rest = {}

function More({ title }: { title: string }) {
  return (
    <div>
${show(doc.below)}    </div>
  )
}

${page && kind === 'vite-preact' ? 'export ' : page && !K.tanstack ? 'export default ' : ''}function ${doc.name}(${page ? '' : '{ title }: { title: string }'}) {
${page ? "  const title = 'Pricing'\n" : ''}  return (
    <main>
${show(doc.items)}      <More title={title} />
${page ? '      <A title="Learn more" />\n      <B title="Pricing" />\n      <C title="Learn more" />\n      <D title="Get started" />\n      <E title="Pricing" />\n      <E title="Learn more" />\n' : ''}    </main>
  )
}
${page ? (K.tanstack ? `\nexport const Route = createFileRoute('/')({ component: ${doc.name} })\n` : '') : `\nexport { ${doc.name} as Section }\n`}${doc.broken ? '\nconst = <p>\n' : ''}`
  return doc.crlf ? text.replaceAll('\n', '\r\n') : text
}
const path = (id: string) => join(app, FILES[id])
let docs: Record<string, Doc> = {}
const read = (id: string) => readFileSync(path(id), 'utf8')
const disk = () => Object.fromEntries(IDS.map((id) => [id, read(id)]))
/** As editors do: in place, or a new file put over the old one. */
const put = (file: string, text: string, how = pick(['in place', 'in place', 'over'])) => {
  mkdirSync(dirname(file), { recursive: true })
  if (how === 'over' && existsSync(file)) { const temp = `${file}.tmp`; writeFileSync(temp, text); try { renameSync(temp, file); return } catch {} }
  writeFileSync(file, text)
}
const save = (id: string) => put(path(id), source(docs[id]))
const lib = (name: string, text: string) => put(join(app, K.comps, name), text)
const ref = (id: string) => `export const r = (n: number) => (el: unknown) => {\n  if (el) (el as { __k?: string }).__k = '${id}' + n\n}\n`
lib('rp.ts', ref('p'))
for (const id of IDS.slice(1)) put(join(dirname(path(id)), 'r.ts'), ref(id))
lib('k.ts', `export const k = (n: number) => 'p' + n\n`)
lib('words.ts', `export const t = (key: string) => ({ more: 'Learn more' })[key]\nexport const cms = { posts: [{ id: 1, title: 'Learn more' }, { id: 2, title: 'Pricing' }] }\n`)
lib('lib.tsx', `${K.client ? "'use client'\n" : ''}import { cloneElement, type ReactElement, type ReactNode } from 'react'
export function Wrap({ children }: { children: ReactNode }) {
  return <div className="wrap">{children}</div>
}
export function Render({ children }: { children: () => ReactNode }) {
  return <div>{children()}</div>
}
export function List({ row }: { row: () => ReactNode }) {
  return <ul>{row()}</ul>
}
export function Slot({ children }: { children: ReactElement<{ className?: string }> }) {
  return cloneElement(children, { className: 'slot' })
}
`)
function start() { docs = Object.fromEntries(IDS.map((id) => [id, fresh(id)])); docs.b = { ...structuredClone(docs.a), file: FILES.b }; for (const id of IDS) save(id) }

// --- git, as people use it while the page is open
const git = (...args: string[]) => { try { return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false', '-c', 'commit.gpgsign=false', ...args], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim() } catch (error: any) { return `FAILED ${String(error.stderr).slice(0, 200)}` } }
const commits: { at: string; docs: string }[] = []
const commit = () => { git('add', '-A'); git('commit', '-q', '--allow-empty', '-m', 'x'); commits.push({ at: git('rev-parse', 'HEAD'), docs: JSON.stringify(docs) }); if (commits.length > 6) commits.shift() }

// --- what other programs do
const NOTE = ['// a note', '', '/* two\n   lines */', "const label = 'Learn more'", 'type Props = { a: string }']
const undo: { id: string; was: string; now: string; docs: string }[] = []
const ACTIONS: [number, string, (id: string) => Promise<void> | void][] = [
  [5, 'lines above', (id) => { docs[id].head.unshift(...Array.from({ length: 1 + Math.floor(rnd() * 4) }, () => pick(NOTE).replace('label', `label${++count}`).replace('Props', `Props${++count}`))); save(id) }],
  [1, 'fewer above', (id) => { docs[id].head.splice(0, 2); save(id) }],
  [3, 'insert', (id) => { as(id, () => { const l = pick([docs[id].items, docs[id].below]); l.splice(Math.floor(rnd() * (l.length + 1)), 0, item()); return docs[id] }); save(id) }],
  [2, 'remove', (id) => { const l = docs[id].items; if (l.length > 2) l.splice(Math.floor(rnd() * l.length), 1); save(id) }],
  [2, 'move', (id) => { const l = docs[id].items; l.unshift(...l.splice(Math.floor(rnd() * l.length), 1)); save(id) }],
  [3, 'format on save', async (id) => { as(id, () => { docs[id].items.splice(1, 0, item()); return docs[id] }); docs[id].pretty = false; save(id); await sleep(pick([5, 30, 120, 400])); docs[id].pretty = true; save(id) }],
  [1, 'format all', () => { const to = rnd() < 0.5; for (const id of IDS) if (docs[id].pretty !== to) { docs[id].pretty = to; save(id) } }],
  [2, 'twins across files', (id) => { const [from, to] = [pick(IDS.slice(1)), pick(IDS.slice(1))]; if (from !== to) { docs[to] = { ...structuredClone(docs[from]), file: FILES[to] }; save(to) } else save(id) }],
  [1, 'trade places', () => { const [x, y] = [pick(IDS.slice(1)), pick(IDS.slice(1))]; const old = docs[x]; docs[x] = { ...docs[y], file: FILES[x] }; docs[y] = { ...old, file: FILES[y] }; if (x === y) docs[x] = { ...old }; docs = structuredClone(docs); save(x); save(y) }],
  [2, 'checkout', () => { if (commits.length < 2) return commit(); const to = pick(commits); git('checkout', '-q', '-f', to.at); docs = JSON.parse(to.docs) }],
  [1, 'stash', async (id) => { commit(); const now = JSON.stringify(docs); docs[id].head.unshift('// stashed', '// twice'); save(id); await sleep(pick([20, 300])); const then = JSON.stringify(docs); git('stash', '-q'); docs = JSON.parse(now); await sleep(pick([20, 300])); if (!git('stash', 'pop', '-q').startsWith('FAILED')) docs = JSON.parse(then) }],
  [1, 'rebase', async () => { if (commits.length < 2) return commit(); for (let i = 0; i < 3; i++) { const to = pick(commits); git('checkout', '-q', '-f', to.at); docs = JSON.parse(to.docs); await sleep(pick([0, 40])) } }],
  [1, 'commit', () => commit()],
  [1, 'broken', (id) => { docs[id].broken = true; save(id) }],
]
const mend = () => { for (const id of IDS) if (docs[id].broken) { docs[id].broken = false; save(id) } }
async function act(from = IDS) {
  mend()
  let n = rnd() * ACTIONS.reduce((sum, [w]) => sum + w, 0)
  for (const [w, name, run] of ACTIONS) if ((n -= w) < 0) { const id = pick(from); await run(id); return `${name} ${id}` }
  return ''
}

// --- Gui's part, as tab.ts does it
interface Version { name: string; inspector: any; rewriteText: any; writtenAt: any; losesSpace: any }
async function version(name: string, src: string, wc: unknown): Promise<Version> {
  const { Inspector } = await import(join(src, 'main/inspector.ts'))
  return { ...(await import(join(src, 'main/text-edit.ts'))), name, inspector: new Inspector(wc, () => 1) }
}
async function typeOver(v: Version, node: number, before: string, after: string, seen: number, dry = false): Promise<{ source: any; wrote: boolean; file?: string | null; text?: string | null }> {
  // Gui counts from the double-click now, main from when the typing is over
  const since = v.name === 'main' ? Date.now() : seen - 500
  const inspect = async (served: boolean) => {
    try {
      const element = await v.inspector.inspect(node, app, origin, { screenshot: false, served, said: before, ...(K.appDir ? { repoRoot: root } : {}) })
      if (!K.appDir) return element
      if (element.source) return { ...element, source: { ...element.source, file: posix.join(K.appDir, element.source.file) } }
      const { source } = await v.inspector.inspect(node, root, origin, { screenshot: false, waitForReact: false, served: false })
      return { ...element, source }
    } catch { return null }
  }
  const element = await inspect(true)
  const drawn = element?.source?.atTag ? element : await inspect(false)
  const place = v.writtenAt(drawn), file = place && drawn?.source && !v.losesSpace(before, drawn.styles?.['white-space']) ? join(root, drawn.source.file) : null
  if (dry) {
    // As rewriteText decides, without writing
    const { ctimeMs } = file && existsSync(file) ? statSync(file) : { ctimeMs: Infinity }, by = (v as any).savedBy ?? ((t: number) => t)
    const text = file && by(ctimeMs) < since ? (v as any).replaceText(readFileSync(file, 'utf8'), before, after, place) : null
    return { source: drawn?.source ?? null, wrote: text !== null, file, text }
  }
  return { source: drawn?.source ?? null, wrote: file ? await v.rewriteText(file, before, after, place, since) : false }
}
/** Why the new version asked: what the page, the script and its map say */
async function probe(one: { node: number; before: string; id: string }) {
  try {
    const src = join(process.cwd(), 'src/main')
    const W = await import(join(src, 'source-map-worker.ts')), R = await import(join(src, 'source-resolver.ts')), P = await import(join(src, 'source-map-protocol.ts'))
    const react = await (now.inspector as any).reactInfo(one.node, true, one.before), facts = react?.facts
    const frame = R.parseStack(react?.debugStack ?? '').find((f: any) => /^https?:/.test(f.url) && !/node_modules|react-stack/.test(f.url + f.functionName) && !/jsxDEV/.test(f.functionName ?? ''))
    if (!frame || !facts) return { stack: react?.debugStack?.slice(0, 300), facts: !!facts }
    const url = frame.url.replace(/[?]id=.*/, ''), script = await fetch(url).then((r) => r.text()), code = facts.code ?? ''
    const m = await W.mapInCode(url, frame.line, frame.column, { code, within: facts.within, last: facts.last })
    const text = P.withoutMarks(read(one.id)), content = m?.content == null ? null : P.withoutMarks(m.content)
    let d = 0; while (content && d < text.length && text[d] === content[d]) d++
    return { named: facts.scripts.map((s: any) => [s.url.slice(-45), Math.round(s.at * 10) / 10, s.size]), ctime: statSync(path(one.id)).ctimeMs, url: frame.url.slice(-60), fn: frame.functionName, at: [frame.line, frame.column], comp: (facts.within ?? []).map((w: any) => [w.line, w.column]), last: facts.last, code: code.slice(0, 90), in: script.indexOf(code), twice: script.indexOf(code) !== script.lastIndexOf(code), name: /fileName: "[^"]*"/.exec(code)?.[0], m: m && { ...m, content: content === null ? null : content === text ? 'same' : [d, text.slice(d, d + 80), content.slice(d, d + 80)] }, its: facts.scripts.filter((s: any) => s.url === frame.url) }
  } catch (error) { return String(error).slice(0, 200) }
}
/** `text` with what its tag `n` holds typed over; null when it holds no such text. */
function typed(text: string, n: string, before: string, after: string) {
  const m = [...text.matchAll(new RegExp(`(?:r|k)\\(${n}\\)\\}`, 'g'))]
  if (m.length !== 1) return null
  // Past `{...rest}`
  const start = text.indexOf('>', m[0].index) + 1, end = text.indexOf('<', start), inner = text.slice(start, end)
  if (!inner.trim() || inner.replace(/\s+/g, ' ').trim() !== before) return null
  const first = start + inner.length - inner.trimStart().length
  return text.slice(0, first) + after + text.slice(first + inner.trim().length)
}

// --- the run
start(); git('init', '-q')
writeFileSync(join(root, '.git/info/exclude'), 'node_modules\n.next\n.react-router\n.tanstack\n.output\n.nitro\ndist\nnext-env.d.ts\n*.gen.ts\n')
commit()
const LATE = Number(process.env.LATE || 0)
if (LATE && kind.startsWith('next')) writeFileSync(join(app, 'next.config.ts'), `export default { watchOptions: { pollIntervalMs: ${LATE} } }\n`)
const server = spawn(K.dev.replace(/ 0( |$)/, ` ${PORT}$1`), { cwd: app, shell: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, NEXT_TELEMETRY_DISABLED: '1', ...(LATE ? { CHOKIDAR_USEPOLLING: '1', CHOKIDAR_INTERVAL: String(LATE) } : {}) }, detached: !WIN })
let said = ''
for (const out of [server.stdout, server.stderr]) out.on('data', (d) => { said = (said + d).slice(-3000) })
for (let i = 0; i < 120; i++) { if (await fetch(origin, { signal: AbortSignal.timeout(20000) }).then((r) => r.ok, () => false)) break; await sleep(1000) }
const browser = await chromium.launch(), page = await (await browser.newContext({ viewport: { width: 1200, height: 900 } })).newPage(), cdp = await page.context().newCDPSession(page)
const wc = Object.assign(new EventEmitter(), {
  debugger: Object.assign(new EventEmitter(), { isAttached: () => true, attach: () => undefined, sendCommand: (m: string, p?: object) => cdp.send(m as never, p as never) }),
  isDestroyed: () => false, getURL: () => page.url(), mainFrame: {}, isLoading: () => false, isLoadingMainFrame: () => false, executeJavaScript: (s: string) => page.evaluate(s), executeJavaScriptInIsolatedWorld: async () => null, getOwnerBrowserWindow: () => null,
})
wc.setMaxListeners(99)
const old = await version('main', join(process.cwd(), 'typed/old/src'), wc), now = await version('new', join(process.cwd(), 'src'), wc), other = await version('new', join(process.cwd(), 'src'), wc)
await cdp.send('DOM.enable'); await cdp.send('CSS.enable').catch(() => undefined)
const open = async () => { await page.goto(origin, { waitUntil: 'load', timeout: 60000 }).catch(() => undefined); await page.waitForSelector('main', { timeout: 9000 }).catch(() => undefined); await sleep(400) }
await open()
console.log('PAGE', kind, await page.evaluate(() => document.body?.innerText.replace(/\s+/g, ' ').slice(0, 200)).catch(() => ''), said.slice(-300))
const tally: Record<string, number> = {}, sorts: Record<string, number> = {}
const add = (to: Record<string, number>, key: string) => { to[key] = (to[key] ?? 0) + 1 }
interface Target { node: number; id: string; n: string; before: string; seen: number }
async function target(where = rnd()): Promise<Target | null> {
  const seen = Date.now()
  const got = await page.evaluate((at) => {
    const all = [...document.querySelectorAll('main *')].filter((el) => ((el as any).__k || el.getAttribute('data-k')) && el.childNodes.length && [...el.childNodes].every((c) => c.nodeType === 3))
    const el = all[Math.floor(at * all.length)]
    ;(window as any).__picked = el
    return el ? [(el as any).__k || el.getAttribute('data-k'), (el.textContent ?? '').replace(/\s+/g, ' ').trim()] : null
  }, where).catch(() => null)
  if (!got?.[1]) return null
  try {
    const { result } = (await cdp.send('Runtime.evaluate', { expression: 'window.__picked' })) as any
    const { node } = (await cdp.send('DOM.describeNode', { objectId: result.objectId })) as any
    return { node: node.backendNodeId, id: got[0][0], n: got[0].slice(1), before: got[1], seen }
  } catch { return null }
}
let wrong = 0, writes = 0, cases = 0
const until = Date.now() + Number(seconds) * 1000
function follow(id: string, n: string, before: string, after: string) {
  const swap = (l: string[]) => l.map((one) => typed(one, n, before, after) ?? one)
  docs[id].items = swap(docs[id].items); docs[id].below = swap(docs[id].below)
}
// What ordinary people do, the same for both versions: how many of a page's texts each writes itself
if (process.env.COUNT) {
  const first = structuredClone(docs)
  let dumps = 0
  const clock = (by: string) => execFileSync('sudo', ['date', '-s', by], { stdio: 'ignore' })
  const wait = (ms: number) => () => sleep(ms)
  const above = (id: string) => { docs[id].head.unshift('// one more line', '// and one'); save(id) }
  const every = (run: (id: string) => void) => { for (const id of IDS) run(id) }
  const SCENES: [string, () => Promise<unknown> | unknown, number?, string?][] = process.env.CLOCK ? [
    ['clock set back 1 s', () => clock('1 second ago'), 0, '1 second'], ['clock set back 1 h', () => clock('1 hour ago'), 0, '1 hour'],
    ['clock forward 1 h (as a sleep), page open', () => clock('1 hour'), 0, '1 hour ago'],
    ['clock forward 1 h, then saved', async () => { clock('1 hour'); above('p'); above('a'); await sleep(1500) }, 0, '1 hour ago'],
    ['clock forward 1 h, then reloaded', async () => { clock('1 hour'); await sleep(300); await open() }, 0, '1 hour ago'],
    ['clock set back 1 h, then saved', async () => { clock('1 hour ago'); above('p'); above('a'); await sleep(1500) }, 0, '1 hour'],
  ] : [
    ['settled', wait(0)],
    ['saved, 300 ms later', async () => { above('p'); above('a'); await sleep(300) }],
    ['saved, 1 s later', async () => { above('p'); above('a'); await sleep(1000) }],
    ['saved, 3 s later', async () => { above('p'); above('a'); await sleep(3000) }],
    ['formatted 150 ms after a save, at once', async () => { every(above); await sleep(150); every((id) => { docs[id].pretty = !docs[id].pretty; save(id) }); await sleep(250) }],
    ['formatted 150 ms after a save, 3 s later', async () => { every(above); await sleep(150); every((id) => { docs[id].pretty = !docs[id].pretty; save(id) }); await sleep(3000) }],
    ['saved just before the page opens', async () => { every(above); await sleep(300); await open() }],
    ['in a row, 900 ms apart', wait(0), 900],
  ]
  for (const [scene, run, gap, back] of SCENES.filter(([name]) => !process.env.ONLY || process.env.ONLY.split(';').includes(name))) for (const v of [old, now]) {
    docs = structuredClone(first); for (const id of IDS) save(id)
    await sleep(3200); await open(); await sleep(300)
    try { await run() } catch (error) { console.log('SCENE FAILED', scene, String(error).slice(0, 200)); continue }
    const R: Record<string, number> = {}, by: Record<string, number> = {}, total = 24
    for (let i = 0; i < total; i++) {
      const one = await target((i + 0.5) / total)
      if (!one) { add(R, 'nothing there'); continue }
      const was = disk(), after = `Typed ${i}`, could = typed(was[one.id], one.n, one.before, after)
      if (could === null) { add(R, 'rightly asked'); continue }
      const t = performance.now(), { wrote, source, file, text } = await typeOver(v, one.node, one.before, after, one.seen, !gap); R.ms = Math.max(R.ms ?? 0, Math.round(performance.now() - t))
      const got = disk(), right = gap ? IDS.every((id) => got[id] === (wrote && id === one.id ? could : was[id])) : !wrote || (text === could && join(file ?? '') === join(path(one.id)))
      add(R, !right ? 'WRONG' : wrote ? 'wrote' : 'asked'); if (!wrote) add(by, sortOf[one.n])
      if (!wrote && v === now && (by[sortOf[one.n]] ?? 0) < 2 && dumps++ < 40) console.log('DUMP', scene, '|', sortOf[one.n], '|', one.before, '|', JSON.stringify(source), JSON.stringify(await probe(one)))
      if (!right) console.log('WRONG', JSON.stringify({ kind, v: v.name, scene, one, sort: sortOf[one.n], source, its: FILES[one.id] }))
      if (gap) { if (wrote) follow(one.id, one.n, one.before, after); await sleep(gap) }
    }
    if (back) clock(back)
    console.log('COUNT', kind, '|', scene, '|', v.name, JSON.stringify(R), 'asked:', JSON.stringify(by))
  }
  await browser.close(); if (WIN) spawn('taskkill', ['/pid', String(server.pid), '/t', '/f']); else try { process.kill(-server.pid!, 'SIGKILL') } catch {}
  await sleep(1000); process.exit(0)
}
while (Date.now() < until) {
  const v = rnd() < SHARE ? now : old, log: string[] = []
  let state = 'any'
  if (SIBLING) {
    // The page is opened; then the one before the others grows, or shrinks again.
    state = 'a sibling grows'; if (rnd() < 0.5) start(); await sleep(2300); await open()
    const id = pick(['a', 'a', 'a', 'b', 'c']), n = 1 + Math.floor(rnd() * 9)
    as(id, () => { const l = pick([docs[id].items, docs[id].below]); if (l.length > 12) l.splice(4); else l.push(...Array.from({ length: n }, () => tag('card', `New ${++count}`))); return docs[id] })
    save(id); log.push(`grows ${id} ${n}`)
  } else if (SWAP) {
    // Lines trade places, which moves the kept ones and leaves the file as long as it was; two and three saves at once.
    state = 'lines trade places'; if (rnd() < 0.25) { start(); await sleep(2300); await open() } else if (rnd() < 0.3) { await sleep(2300); await open() }
    for (let i = 0, n = 1 + Math.floor(rnd() * 3); i < n; i++) {
      const id = pick(['p', 'p', 'a', 'b']), l = docs[id].items, moves = l.flatMap((one, i) => one.startsWith('<p') ? [i] : [])
      if (rnd() < 0.8) { const [one] = l.splice(pick(moves), 1); l.splice(Math.floor(rnd() * (l.length + 1)), 0, one) }
      save(id); if (rnd() < 0.7) save(pick(IDS)); log.push(`trades ${id}`); await sleep(pick([0, 1, 3, 8, 20, 60]))
    }
  } else if (LATE) {
    // Saved; the page is opened more than two seconds later, and only then does the server see the save.
    state = 'seen late'; mend(); if (rnd() < 0.3) { await sleep(LATE + 1500); await open() }
    const n = pick([1, 1, 2])
    for (let i = 0; i < n; i++) log.push(await act())
    mend(); await sleep(pick([300, 2200, 2200, 2600, 3200])); await open(); log.push('reload'); await sleep(pick([0, 0, 800, 2500]))
  } else if (rnd() < 0.4) {
    // The page is opened on what was saved a while ago; then only other files are saved.
    state = 'others saved'; mend(); await sleep(2300); await open()
    const which = pick(IDS.slice(1)), n = 1 + Math.floor(rnd() * 2)
    for (let i = 0; i < n; i++) log.push(await act(rnd() < 0.7 ? ['a', 'b', 'c'] : [which]))
  } else {
    const n = pick([0, 1, 1, 1, 2, 3])
    for (let i = 0; i < n; i++) { log.push(await act()); await sleep(pick([0, 15, 80])) }
    if (rnd() < 0.08) { await open(); log.push('reload') }
  }
  await sleep(pick([0, 60, 300, 1200, 2500]))
  // A few texts one after the other, as people do.
  for (let turn = 0; turn < 3 && Date.now() < until; turn++) {
    const last = undo.at(-1)
    if (turn && last && rnd() < 0.3 && read(last.id) === last.now) { undo.pop(); put(path(last.id), last.was, 'in place'); docs = JSON.parse(last.docs); log.push(`undo ${last.id}`); await sleep(pick([0, 0, 50, 400])) }
    const one = await target()
    if (!one) { add(tally, 'nothing there'); mend(); await sleep(900); if (!(await page.$('main').catch(() => null))) await open(); break }
    cases++
    const was = disk(), docsWas = JSON.stringify(docs)
    const typeIn = (b: string) => { const t = rnd() < 0.5 ? pick(POOL) : `Typed ${cases}`; return t === b ? `Typed ${cases}` : t }
    const after = typeIn(one.before)
    const two = v === now && rnd() < 0.15 ? await target() : null, afterTwo = two ? `Other ${cases}` : ''
    const pair = process.env.PAIR && !two ? await typeOver(v === now ? old : now, one.node, one.before, after, one.seen, true) : null, still = disk()
    const [result, second] = await Promise.all([typeOver(v, one.node, one.before, after, one.seen), two && two.n !== one.n ? typeOver(other, two.node, two.before, afterTwo, two.seen) : null])
    const got = disk()
    // Each that says it wrote, and no more, in its own file
    const should = { ...was }
    let bad = ''
    for (const [t, r, to] of [[one, result, after], [two, second, afterTwo]] as const) {
      if (!t || !r?.wrote) continue
      const made = typed(should[t.id], t.n, t.before, to)
      if (made === null) bad = 'nothing to write there'; else should[t.id] = made
    }
    const changed = IDS.filter((id) => got[id] !== was[id]), isRight = !bad && IDS.every((id) => got[id] === should[id])
    const could = typed(was[one.id], one.n, one.before, after) !== null
    const outcome = !isRight ? 'WRONG' : result.wrote ? 'right' : could ? 'asked' : 'asked, rightly'
    if (result.wrote) writes++
    if (pair && IDS.every((id) => still[id] === was[id])) {
      const made = typed(was[one.id], one.n, one.before, after), its = !pair.wrote ? 'asked' : pair.text === made && join(pair.file ?? '') === join(path(one.id)) ? 'right' : 'WRONG'
      const said = { [v.name]: outcome.split(/[ ,]/)[0], [v === now ? 'main' : 'new']: its }
      console.log('PAIR', kind, '|', state, '|', said.main, '>', said.new, '|', sortOf[one.n])
      if (its === 'WRONG') console.log('WRONG', JSON.stringify({ kind, v: v === now ? 'main' : 'new', dry: true, state, log, turn, one, sort: sortOf[one.n], source: pair.source, its: FILES[one.id] }))
    }
    add(tally, `${v.name} | ${state} | ${outcome}`); add(sorts, `${sortOf[one.n]} | ${v.name} | ${outcome}`)
    if (second) add(tally, `second window | ${second.wrote ? 'wrote' : 'asked'}`)
    if (!isRight) {
      wrong++
      const at = changed[0] ?? one.id
      console.log('WRONG', JSON.stringify({ kind, v: v.name, cases, state, log, turn, one, sort: sortOf[one.n], after, two, source: result.source, second: second?.source, bad, changed: changed.map((id) => FILES[id]), its: FILES[one.id], was: was[at], now: got[at] }))
      for (const id of changed) put(path(id), was[id], 'in place')
      await sleep(300); continue
    }
    for (const [t, r, to] of [[one, result, after], [two, second, afterTwo]] as const) if (t && r?.wrote) follow(t.id, t.n, t.before, to)
    if (result.wrote && !second) { undo.push({ id: one.id, was: was[one.id], now: got[one.id], docs: docsWas }); if (undo.length > 3) undo.shift() }
    await sleep(pick([0, 100, 500, 1500]))
  }
}
console.log('TALLY', kind, JSON.stringify({ cases, writes, wrong, tally, sorts }))
await browser.close()
if (WIN) spawn('taskkill', ['/pid', String(server.pid), '/t', '/f']); else try { process.kill(-server.pid!, 'SIGKILL') } catch {}
await sleep(1500); process.exit(0)
