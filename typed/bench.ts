// bench.ts <project folder> <kind> <seconds> [seed]: types over random texts of a page that random saves keep changing, with the
// real Inspector, place and write code of two versions, and checks every byte that was written.
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, posix } from 'node:path'
import { chromium } from 'playwright'

const [, , root, kind, seconds = '300', seedText = '1'] = process.argv
const SHIFT = Number(process.env.SHIFT || 0.3)
const TWICE = Number(process.env.TWICE || 0.06)
const WIN = process.platform === 'win32'
const DUMP = Number(process.env.DUMP ?? 0)
let seed = Number(seedText) * 7919
const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648 }
const pick = <T,>(list: readonly T[]) => list[Math.floor(rnd() * list.length)]
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))

interface Kind { page: string; ui: string; dev: string; port: number; path?: string; appDir?: string; pre?: string; name?: string; post?: string; exportPage?: string; client?: string }
const next = { dev: 'npx next dev -p 3100', port: 3100 }
const KINDS: Record<string, Kind> = {
  'next-client': { ...next, page: 'app/page.tsx', ui: 'ui', pre: "'use client'\n", client: "'use client'\n" },
  'next-app': { ...next, page: 'app/page.tsx', ui: 'ui', client: "'use client'\n" },
  'next-pages': { ...next, page: 'pages/index.tsx', ui: 'ui' },
  'next-before': { ...next, page: 'app/page.tsx', ui: 'app/_ui', pre: "'use client'\n", client: "'use client'\n" },
  'next-above': { ...next, page: 'app/page.tsx', ui: 'Components', pre: "'use client'\n", client: "'use client'\n" },
  'pages-before': { ...next, page: 'pages/index.tsx', ui: 'components' },
  'next-base': { ...next, page: 'app/page.tsx', ui: 'ui', pre: "'use client'\n", path: '/base' },
  'next-webpack': { ...next, dev: 'npx next dev --webpack -p 3100', page: 'app/page.tsx', ui: 'ui', pre: "'use client'\n" },
  'next15': { ...next, dev: 'npx next dev --turbopack -p 3100', page: 'app/page.tsx', ui: 'ui', pre: "'use client'\n" },
  'next15-webpack': { ...next, page: 'app/page.tsx', ui: 'ui', pre: "'use client'\n" },
  'mono': { ...next, appDir: 'apps/web', page: 'app/page.tsx', ui: '../../packages/ui', pre: "'use client'\n" },
  'vite-react': { dev: 'npx vite --port 5180 --strictPort', port: 5180, page: 'src/App.tsx', ui: 'src/ui', name: 'App' },
  'vite-react18': { dev: 'npx vite --port 5180 --strictPort', port: 5180, page: 'src/App.tsx', ui: 'src/ui', name: 'App' },
  'vite-base': { dev: 'npx vite --port 5180 --strictPort --base /base/', port: 5180, path: '/base/', page: 'src/App.tsx', ui: 'src/ui', name: 'App' },
  'vite-preact': { dev: 'npx vite --port 5180 --strictPort', port: 5180, page: 'src/app.tsx', ui: 'src/ui', name: 'App', exportPage: 'export function' },
  'react-router': { dev: 'npx react-router dev --port 5180', port: 5180, page: 'app/routes/home.tsx', ui: 'app/ui', name: 'Home' },
  tanstack: { dev: 'npx vite dev --port 5180 --strictPort', port: 5180, page: 'src/routes/index.tsx', ui: 'src/ui', name: 'Home', exportPage: 'function', pre: "import { createFileRoute } from '@tanstack/react-router'\n", post: "\nexport const Route = createFileRoute('/')({ component: Home })\n" },
}
const K = KINDS[kind]
const PORT = 3100 + Object.keys(KINDS).indexOf(kind)
K.dev = K.dev.replace(String(K.port), String(PORT))
K.port = PORT
const app = K.appDir ? join(root, K.appDir) : root
const origin = `http://localhost:${K.port}`

// --- the files: each id names its file, each number its tag

type Doc = { file: string; id: string; head: string[]; main: string[]; other: string[]; eol: string; broken?: boolean }
let count = 100
const POOL = ['Open all day', 'Open', 'Shop', 'Read more', 'Say hello', 'Größe und Maß']
const words = () => (rnd() < 0.75 ? pick(POOL) : `Words ${Math.floor(rnd() * 90)}`)
const CLS = ['', '', ' className="big"', ' className="row"', ' id="top"']
const tag = (name = pick(['p', 'p', 'p', 'h2', 'b', 'button']), text = words()) => `<${name}${pick(CLS)} data-k={k(${++count})}>${text}</${name}>`
const ITEMS: [number, (ui: boolean) => string][] = [
  [10, () => tag()],
  [1, () => `${tag('p', 'Open')}${tag('p', 'Open')}`],
  [1, () => { const t = words(); return `${tag('b', t)} ${tag('p', t)} ${tag('b', t)}` }],
  [1, () => `<i>Ünïcödé 日本</i>${tag()}`],
  [1, () => `\t${tag()}`],
  [1, () => `<p\n        data-k={k(${++count})}\n      >\n        Open\n        all day\n      </p>`],
  [1, () => `<p data-k={k(${++count})}>\n        ${words()}\n      </p>`],
  [1, () => `{/* ${tag('p', 'Open')} */}`],
  [1, () => `{['Open', 'Shop'].map((t) => <em key={t} data-k={k(${++count})}>{t}</em>)}`],
  [2, () => `{[1, 2].map((t) => <p key={t} data-k={k(${++count})}>Open</p>)}`],
  [1, () => `{[1, 2].map((t) => (\n        <p key={t} data-k={k(${++count})}>\n          Open all day\n        </p>\n      ))}`],
  [1, () => `{open ? ${tag('p', 'Open')} : ${tag('p', 'Open')}}`],
  [1, () => `{open && (\n        ${tag('p', 'Open all day')}\n      )}`],
  [2, () => `<p data-k={k(${++count})}>{title}</p>`],
  [1, () => `<p data-k={k(${++count})}>{t('open')}</p>`],
  [1, () => `{said('${words()}')}`],
  [1, () => `<Box data-k={k(${++count})}>${words()}</Box>`],
  [1, () => `<Tag data-k={k(${++count})}>${words()}</Tag>`],
  [1, () => `<div>\n        ${tag()}\n        ${tag()}\n      </div>`],
  [1, () => `<p data-k={k(${++count})}>Open <b>now</b></p>`],
  [1, () => `<p title="Open" data-k={k(${++count})}>Open</p>`],
  [1, () => `<p data-k={k(${++count})} {...rest}>${words()}</p>`],
  [1, () => `{String('<p>Open</p>').length > 99 && ${tag('p', 'Open')}}`],
]
const all = ITEMS.reduce((sum, [n]) => sum + n, 0)
function item(ui: boolean) { let n = rnd() * all; for (const [weight, make] of ITEMS) if ((n -= weight) < 0) return make(ui); return tag() }
const items = (n: number, ui: boolean) => Array.from({ length: n }, () => item(ui))
const ui = (path: string) => posix.join(K.ui, path)
const FILES = { p: K.page, t: ui('parts/part.tsx'), a: ui('a/card.tsx'), b: ui('b/card.tsx') } as Record<string, string>
const from = (to: string) => { const at = posix.relative(posix.dirname(K.page), to).replace(/\.tsx$/, ''); return at.startsWith('.') ? at : `./${at}` }
const fresh = (id: string, n = 9): Doc => ({ file: FILES[id], id, head: [], main: [...(id === 'p' ? [1, 2, 3, 4].map(() => `<p data-k={k(${++count})}>Open</p>`) : []), ...items(n, id !== 'p')], other: items(3, id !== 'p'), eol: rnd() < Number(process.env.CRLF || 0.12) ? '\r\n' : '\n' })

function source(doc: Doc) {
  const page = doc.id === 'p'
  const own = page ? (K.pre ?? '') : (K.client ?? '')
  const kFile = page ? from(ui('pk')) : './k'
  const shared = page ? '' : 'export '
  const text = `${own}import { k } from '${kFile}'
import { Box, t } from '${page ? from(ui('box')) : '../box'}'
${page ? `import { Part } from '${from(FILES.t)}'\nimport { Card as CardA } from '${from(FILES.a)}'\nimport { Card as CardB } from '${from(FILES.b)}'\n` : ''}${doc.head.map((line) => `${line}\n`).join('')}
const title = 'Open'
const open = true
const rest = {}
const Tag = 'p'
const said = (text: string) => <p data-k={k(1)}>{text}</p>

function Other() {
  return (
    <section>
${doc.other.map((one) => `      ${one}\n`).join('')}    </section>
  )
}

${page ? (K.exportPage ?? 'export default function') : `${shared}function`} ${page ? (K.name ?? 'Page') : doc.id === 't' ? 'Part' : 'Card'}(${page ? '' : '{ words }: { words?: string }'}) {
  return (
    <main>
${doc.main.map((one) => `      ${one}\n`).join('')}      <Other />
      <Other />
${page ? '      <Part words="Open" />\n      <Part words="Open all day" />\n      <CardA words="Shop" />\n      <CardB words="Shop" />\n' : '      <p data-k={k(2)}>{words}</p>\n'}    </main>
  )
}
${page ? (K.post ?? '') : ''}${doc.broken ? '\nconst = <p>\n' : ''}`
  return doc.eol === '\n' ? text : text.replaceAll('\n', doc.eol)
}

const path = (id: string) => join(app, FILES[id])
const docs: Record<string, Doc> = {}
const saved: Record<string, string> = {}
const save = (id: string, text = source(docs[id])) => { saved[id] = text; writeFileSync(path(id), text) }
const put = (file: string, text: string) => { mkdirSync(dirname(join(app, file)), { recursive: true }); writeFileSync(join(app, file), text) }
put(ui('pk.ts'), `export const k = (n: number) => 'p' + n\n`)
for (const [id, dir] of [['t', 'parts'], ['a', 'a'], ['b', 'b']]) put(ui(`${dir}/k.ts`), `export const k = (n: number) => '${id}' + n\n`)
put(ui('box.tsx'), `import type { ReactNode } from 'react'\nexport const t = (key: string) => ({ open: 'Open' })[key]\nexport function Box({ children, ...more }: { children: ReactNode }) {\n  return <p {...more}>{children}</p>\n}\n`)
function start() {
  for (const id of 'ptab') docs[id] = fresh(id, id === 'p' ? 9 : 4)
  // Two files of one name that read the same.
  docs.b = { ...structuredClone(docs.a), id: 'b', file: FILES.b }
  for (const id of 'ptab') { mkdirSync(dirname(path(id)), { recursive: true }); save(id) }
}

// --- what other programs do to them

const NOTE = ['// a note', '', '/* two\n   lines */', "const more = 'Open'"]
const MUTATE: [number, string, (id: string) => void][] = [
  [5, 'above', (id) => { docs[id].head.splice(0, 0, ...Array.from({ length: 1 + Math.floor(rnd() * 3) }, () => pick(NOTE).replace('more', `more${++count}`))) }],
  [1, 'less above', (id) => { docs[id].head.splice(0, 1) }],
  [3, 'insert', (id) => { const l = pick([docs[id].main, docs[id].other]); l.splice(Math.floor(rnd() * (l.length + 1)), 0, item(true)) }],
  [3, 'remove', (id) => { const l = docs[id].main; if (l.length > 3) l.splice(Math.floor(rnd() * l.length), 1) }],
  [3, 'swap', (id) => { const l = docs[id].main; const i = Math.floor(rnd() * (l.length - 1)); [l[i], l[i + 1]] = [l[i + 1], l[i]] }],
  [2, 'twin', (id) => { const l = docs[id].main; const i = Math.floor(rnd() * l.length); l.splice(i, 0, l[i].replace(/k\(\d+\)/g, () => `k(${++count})`)) }],
  [2, 'words', (id) => { const l = docs[id].main; const i = Math.floor(rnd() * l.length); l[i] = l[i].replace(/>([^<>{}]+)</, (_, t) => `>${words()}<`) }],
  [1, 'join', (id) => { const l = docs[id].main; if (l.length > 3) l.splice(0, 2, `${l[0]}${l[1]}`) }],
  [1, 'same', () => undefined],
  [1, 'breaks', (id) => { docs[id].broken = true }],
  [1, 'rewrite', (id) => { docs[id] = fresh(id, id === 'p' ? 9 : 4) }],
  [1, 'branch', () => { const a = fresh('a', 4); for (const one of 'ptab') { docs[one] = one === 'a' ? a : one === 'b' ? { ...structuredClone(a), id: 'b', file: FILES.b } : fresh(one, one === 'p' ? 9 : 4); save(one) } }],
]
let older: [string, Doc, string] | null = null
function mutate() {
  const id = pick(['p', 'p', 'p', 't', 't', 'a', 'b'])
  for (const one of 'ptab') if (docs[one].broken) { docs[one].broken = false; save(one); return `fix ${one}` }
  if (older && rnd() < 0.15) { const [one, doc] = older; older = null; docs[one] = doc; save(one); return `back ${one}` }
  older = [id, structuredClone(docs[id]), saved[id]]
  let n = rnd() * MUTATE.reduce((sum, [w]) => sum + w, 0)
  for (const [w, name, run] of MUTATE) if ((n -= w) < 0) { run(id); if (name !== 'branch') save(id); return `${name} ${id}` }
  return ''
}

// --- Gui's part

interface Version { name: string; Inspector: any; rewriteText: any; writtenAt: any; losesSpace: any; collapseText: any; replaceText?: any; inspector?: any }
async function version(name: string, src: string): Promise<Version> {
  const inspector = await import(join(src, 'main/inspector.ts'))
  const edit = await import(join(src, 'main/text-edit.ts'))
  return { name, Inspector: inspector.Inspector, ...edit }
}

async function typeOver(v: Version, node: number, before: string, after: string, seen: number, dry = false) {
  // Gui counts from the double-click now, main from when the typing is over
  const since = v.name === 'main' ? Date.now() : seen - 500
  const inspect = async (served: boolean) => {
    const o = { screenshot: false, served, said: before }
    try {
      const element = await v.inspector.inspect(node, app, origin, { ...o, ...(K.appDir ? { repoRoot: root } : {}) })
      if (!K.appDir) return element
      if (element.source) return { ...element, source: { ...element.source, file: posix.join(K.appDir, element.source.file) } }
      const { source } = await v.inspector.inspect(node, root, origin, { screenshot: false, waitForReact: false, served: false })
      return { ...element, source }
    } catch (error) { return null }
  }
  const element = await inspect(true)
  const drawn = element?.source?.atTag ? element : await inspect(false)
  const place = v.writtenAt(drawn)
  const file = v.losesSpace(before, drawn?.styles['white-space']) ? null : place && drawn?.source ? join(root, drawn.source.file) : null
  if (dry) {
    const ctimeMs = file && existsSync(file) ? statSync(file).ctimeMs : Infinity
    const text = file && ctimeMs < since ? v.replaceText(readFileSync(file, 'utf8'), before, after, place) : null
    return { source: drawn?.source ?? null, place, file, wrote: text !== null, text }
  }
  return { source: drawn?.source ?? null, place, file, wrote: file ? await v.rewriteText(file, before, after, place, since) : false }
}

/** What the file should be with the text of its tag `n` typed over; null when it has no such text. */
function typed(text: string, n: string, before: string, after: string) {
  const at = text.indexOf(`k(${n})`)
  if (at < 0 || text.indexOf(`k(${n})`, at + 1) >= 0) return null
  const start = text.indexOf('>', at) + 1, end = text.indexOf('<', start)
  const inner = text.slice(start, end)
  if (inner.replace(/\s+/g, ' ').trim() !== before) return null
  const first = start + inner.length - inner.trimStart().length
  return text.slice(0, first) + after + text.slice(first + inner.trim().length)
}

// --- the run

start()
const server = spawn(K.dev, { cwd: app, shell: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, NEXT_TELEMETRY_DISABLED: '1' }, detached: !WIN })
let said = ''
for (const out of [server.stdout, server.stderr]) out.on('data', (d) => { said = (said + d).slice(-4000) })
const url = origin + (K.path ?? '/')
for (let i = 0; i < 120; i++) { if (await fetch(url, { signal: AbortSignal.timeout(20000) }).then((r) => r.ok, () => false)) break; await sleep(1000) }
const browser = await chromium.launch()
const page = await (await browser.newContext({ viewport: { width: 1200, height: 900 } })).newPage()
const cdp = await page.context().newCDPSession(page)
const wc = Object.assign(new EventEmitter(), {
  debugger: Object.assign(new EventEmitter(), { isAttached: () => true, attach: () => undefined, sendCommand: (m: string, p?: object) => cdp.send(m as never, p as never) }),
  isDestroyed: () => false, getURL: () => page.url(), mainFrame: {}, isLoading: () => false, isLoadingMainFrame: () => false, executeJavaScript: (s: string) => page.evaluate(s), executeJavaScriptInIsolatedWorld: async () => null, getOwnerBrowserWindow: () => null,
})
wc.setMaxListeners(99)
const versions = [await version('main', join(process.cwd(), 'typed/old/src')), await version('new', join(process.cwd(), 'src'))]
for (const v of versions) v.inspector = new v.Inspector(wc, () => 1)
await cdp.send('DOM.enable'); await cdp.send('CSS.enable').catch(() => undefined)
const open = async () => { await page.goto(url, { waitUntil: 'load', timeout: 60000 }).catch(() => undefined); await page.waitForSelector('[data-k]', { timeout: 9000 }).catch(() => undefined); await sleep(400) }
await open()
if (!(await page.$('[data-k]').catch(() => null))) console.log('NO PAGE', await page.evaluate(() => document.body?.innerText.slice(0, 600)).catch(() => ''), said)

const tally: Record<string, number> = {}
const add = (key: string) => { tally[key] = (tally[key] ?? 0) + 1 }
const until = Date.now() + Number(seconds) * 1000
let cases = 0, wrong = 0, dumped = 0
/** ms since the last save, and whether there was one since the page loaded */
let lastSave = 0, loadedAt = Date.now()
while (Date.now() < until) {
  cases++
  const v = versions[rnd() < Number(process.env.NEW_SHARE || 0.84) ? 1 : 0]
  const log: string[] = []
  const saves = SHIFT > 0.8 ? 0 : pick([0, 0, 1, 1, 1, 2, 3])
  for (let i = 0; i < saves; i++) { log.push(mutate()); lastSave = Date.now(); if (i < saves - 1) await sleep(pick([0, 20, 80])) }
  if (rnd() < 0.08 || !(await page.$('[data-k]').catch(() => null))) { await open(); loadedAt = Date.now(); log.push('reload') }
  // The page just opened, and only another file is saved: its own places still stand, in a script that moved.
  const shift = log.length === 0 && rnd() < SHIFT
  if (shift) {
    for (const one of 'ptab') if (docs[one].broken) { docs[one].broken = false; save(one) }
    if (docs.t.main.length > 15) { docs.t.main.splice(4); save('t') }
    await sleep(2300); await open(); loadedAt = Date.now()
    docs.t.main.splice(0, 0, `<p data-k={k(${++count})}>Open</p>`); save('t'); lastSave = Date.now(); log.push('shift')
  }
  // Two saves at nearly the same moment, and the page opened well after them.
  const twice = !shift && rnd() < TWICE
  if (twice) {
    for (const one of 'ptab') if (docs[one].broken) { docs[one].broken = false; save(one) }
    docs.p.head.splice(0, docs.p.head.length > 6 ? 5 : 0, '// one'); save('p'); await sleep(pick([0, 0, 1, 5, 12]))
    docs.p.head.splice(0, 0, '// two'); save('p'); lastSave = Date.now(); log.push('twice')
    await sleep(2400); await open(); loadedAt = Date.now()
    if (!K.dev.includes('next')) {
      const made = await fetch(new URL(K.page + (kind === 'tanstack' ? '?tsr-split=component' : ''), url)).then((r) => r.text(), () => ''), map = /base64,([\w+/=]+)\s*$/.exec(made)?.[1]
      const old = map && JSON.parse(Buffer.from(map, 'base64').toString()).sourcesContent?.[0]?.replaceAll('\r\n', '\n') !== saved.p.replaceAll('\r\n', '\n')
      add(`server after two saves: ${map ? (old ? 'OLD' : 'new') : 'no map'}`)
    }
  }
  const delay = pick([0, 50, 300, 2000, 2500]); await sleep(delay)
  // The text that gets double-clicked
  const every = await page.$$('[data-k]').catch(() => []), handles = shift || twice ? every.slice(0, 4) : every
  if (!handles.length) { add(`${v.name} nothing there`); await sleep(400); for (const one of 'ptab') { docs[one].broken = false; save(one); await sleep(60) } lastSave = Date.now(); await sleep(1000); continue }
  const handle = pick(handles)
  const seen = Date.now()
  const [name, before] = await handle.evaluate((el) => [el.getAttribute('data-k') ?? '', (el.textContent ?? '').replace(/\s+/g, ' ').trim()]).catch(() => ['', ''])
  if (!name || !before) continue
  let node = 0
  try {
    const objectId = await handle.evaluateHandle((el) => { (window as any).__picked = el }).then(async () => ((await cdp.send('Runtime.evaluate', { expression: 'window.__picked' })) as any).result.objectId)
    node = ((await cdp.send('DOM.describeNode', { objectId })) as any).node.backendNodeId
  } catch { continue }
  // Typing takes a while, and another program can save meanwhile: the element may become its neighbour.
  const typing = rnd() < 0.15
  if (typing) { await sleep(pick([0, 60])); log.push(`typing: ${mutate()}`); lastSave = Date.now(); await sleep(pick([40, 200, 600, 1500])) } else await sleep(pick([0, 0, 150]))
  // Another program can save at any moment of it.
  const late = rnd() < 0.2 ? sleep(rnd() * 60).then(() => { log.push(`during: ${mutate()}`); lastSave = Date.now() }) : null
  const was = { ...saved }
  const after = `Typed ${cases}`
  const pair = process.env.PAIR && !late ? await typeOver(versions[v === versions[0] ? 1 : 0], node, before, after, seen, true) : null
  const result = await typeOver(v, node, before, after, seen)
  await late
  const now = Object.fromEntries([...'ptab'].map((id) => [id, readFileSync(path(id), 'utf8')]))
  const changed = [...'ptab'].filter((id) => now[id] !== saved[id])
  const [id, n] = [name[0], name.slice(1)]
  const state = `${shift ? 'shift ' : twice ? 'twice ' : ''}${lastSave < loadedAt ? 'loaded' : 'saved'}${delay >= 2000 ? ' settled' : ''}${late ? ' during' : ''}${typing ? ' typing' : ''}`
  const should = typed(saved[id], n, before, after)
  let outcome = 'asked'
  if (changed.length === 0 && result.wrote && !late) outcome = 'WRONG vanished'
  else if (changed.length === 1 && changed[0] === id && now[id] === should) outcome = 'right'
  else if (changed.length) outcome = 'WRONG'
  // Could it have been? The text is there plainly, in the tag that drew it.
  if (outcome === 'asked') outcome = should === null ? 'asked, rightly' : 'asked'
  add(`${v.name} | ${state} | ${outcome}`)
  if (pair) {
    const other = !pair.wrote ? 'asked' : pair.text === should && pair.file === path(id) ? 'right' : 'WRONG', said = { [v.name]: outcome.split(/[ ,]/)[0], [v.name === 'main' ? 'new' : 'main']: other }
    console.log('PAIR', kind, '|', state, '|', said.main, '>', said.new)
    if (other === 'WRONG') console.log('WRONG', JSON.stringify({ kind, v: v.name === 'main' ? 'new' : 'main', dry: true, cases, log, delay, state, name, before, source: pair.source, line: saved[id].slice(0, saved[id].indexOf(`k(${n})`)).split('\n').length }))
  }
  if (outcome.startsWith('WRONG')) {
    wrong++
    console.log('WRONG', JSON.stringify({ kind, v: v.name, cases, log, delay, state, name, before, after, outcome, source: result.source, changed, was: was[changed[0] ?? id], saved: saved[changed[0] ?? id], now: now[changed[0] ?? id] }))
  } else if (DUMP && dumped < DUMP && v.name === 'new' && outcome === 'asked' && (twice || delay >= 300)) {
    dumped++
    console.log('ASKED', JSON.stringify({ kind, log, delay, state, name, before, source: result.source, at: saved[id].slice(0, saved[id].indexOf(`k(${n})`)).split('\n').length, line: saved[id].split('\n').find((l) => l.includes(`k(${n})`)) }))
    const facts = await page.evaluate(() => {
      const el = (window as any).__picked, f = el[Object.keys(el).find((x) => x.startsWith('__reactFiber$'))!]
      const type = f?._debugOwner?.type
      return { stack: f?._debugStack?.stack?.split('\n').slice(0, 5), alt: f?.alternate?._debugStack?.stack?.split('\n').slice(0, 4), code: typeof type === 'function' ? String(type).slice(0, 700) : typeof type }
    }).catch((e) => String(e))
    console.log('FACTS', JSON.stringify(facts))
  }
  for (const one of changed) { saved[one] = now[one]
    // The documents follow what was written, for the next save.
    const doc = docs[one], swap = (l: string[]) => l.map((t) => (one === id && t.includes(`k(${n})`) ? (typed(t, n, before, after) ?? t) : t))
    doc.main = swap(doc.main); doc.other = swap(doc.other) }
}
console.log('TALLY', kind, JSON.stringify({ cases, wrong, tally }, null, 1))
await browser.close()
if (WIN) spawn('taskkill', ['/pid', String(server.pid), '/t', '/f']); else try { process.kill(-server.pid!, 'SIGKILL') } catch {}
await sleep(1500)
process.exit(0)
