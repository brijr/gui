import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { chromium, type Page } from 'playwright'
import { test } from '@playwright/test'
import { electronExecutable, sleep, waitFor } from './helpers/env'
import type { FixtureCopy } from './helpers/fixtures'
import { type GuiSession, launchGui } from './helpers/session'
import { OWN } from '../typed/own.mjs'

const WIN = process.platform === 'win32'
const BASE = realpathSync(process.env.PROJECTS ?? '.')
const NAMES = (process.env.NAMES ?? '').split(/\s+/).filter(Boolean)
const sh = (cmd: string, cwd?: string) => spawnSync(cmd, { cwd, shell: true, encoding: 'utf8', timeout: 400000, maxBuffer: 1 << 28 })
const plain = (s: string) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\x1b\][^\x07]*\x07/g, '')
const ERR = (e: unknown) => String((e as Error)?.message ?? e).split('\n').slice(0, 3).join(' | ').slice(0, 420)

type Proc = { pid: number; ppid: number; cmd: string }
function procs(): Proc[] {
  if (WIN) {
    const out = execFileSync('powershell', ['-NoProfile', '-Command', 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CommandLine,Name | ConvertTo-Json -Compress'], { encoding: 'utf8', maxBuffer: 1 << 26 })
    return (JSON.parse(out) as { ProcessId: number; ParentProcessId: number; CommandLine: string | null; Name: string }[]).map((p) => ({ pid: p.ProcessId, ppid: p.ParentProcessId, cmd: p.CommandLine ?? p.Name }))
  }
  return execFileSync('ps', ['-eo', 'pid=,ppid=,args='], { encoding: 'utf8', maxBuffer: 1 << 26 }).trim().split('\n').map((l) => { const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l); return { pid: Number(m?.[1]), ppid: Number(m?.[2]), cmd: m?.[3] ?? '' } })
}
const NOISE = /electron|chrome_crashpad|\bps -eo|Win32_Process|conhost|dbus|gvfs|xdg-|at-spi|WerFault|svchost|RuntimeBroker|dllhost|backgroundTask|SearchProt|SearchFilter|MoUso|wsappx|TiWorker|TrustedInstaller|\[.*\]$|python3 .*apt|systemd|Runner\.|provjobd|playwright|msedge|GoogleUpdate|updater|sppsvc|smartscreen|CompatTel|hosted-compute|sshd|audiodg|dconf/i
const fresh = (before: Set<number>) => procs().filter((p) => !before.has(p.pid) && !NOISE.test(p.cmd)).map((p) => `${p.pid}<${p.ppid} ${p.cmd.slice(0, 170)}`)

/** Words on the page that are in the project's sources once: their element's path, and where they are. */
type Spot = { path: string; tag: string; text: string; file: string; from: number; to: number }
const reSafe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
function places(root: string, text: string) {
  const files = sh('git ls-files -co --exclude-standard', root).stdout.split('\n').filter((f) => /\.(tsx?|jsx?|vue|svelte|astro|html|mdx?|php|njk)$/.test(f) && !/readme|agents\.md|claude\.md|\.d\.ts|stories|\.test\.|\.spec\.|assets\//i.test(f))
  const re = new RegExp(text.split(/\s+/).map(reSafe).join('\\s+'), 'g'), found: { file: string; line: number }[] = []
  for (const file of files) { let s = ''; try { s = readFileSync(join(root, file), 'utf8') } catch {} for (const m of s.matchAll(re)) found.push({ file, line: s.slice(0, m.index).split('\n').length }) }
  return found
}
async function spots(page: Page, root: string, max = 4): Promise<{ spots: Spot[]; seen: string[] }> {
  const all = await page.evaluate(() => {
    const path = (el: Element): string => { const parts: string[] = []; for (let e: Element | null = el; e && e !== document.documentElement; e = e.parentElement) { const same = [...(e.parentElement?.children ?? [])].filter((x) => x.localName === e?.localName); parts.unshift(`${CSS.escape(e.localName)}:nth-of-type(${same.indexOf(e) + 1})`) } return `html > ${parts.join(' > ')}` }
    const out: { path: string; tag: string; text: string }[] = []
    for (const el of document.querySelectorAll('h1,h2,h3,p,li,a,button,span,div,strong,b')) {
      if (![...el.childNodes].every((n) => n.nodeType === 3 || n.nodeType === 8)) continue
      const text = (el.textContent ?? '').trim().replace(/\s+/g, ' ')
      if (text.length < 3 || text.length > 90) continue
      const r = el.getBoundingClientRect()
      if (r.width < 8 || r.height < 6 || r.top < 0 || r.bottom > innerHeight || r.left < 0 || r.right > innerWidth) continue
      if (document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) !== el) continue
      out.push({ path: path(el), tag: el.localName, text })
    }
    return out
  })
  const good: Spot[] = []
  for (const one of all) {
    if (all.filter((x) => x.text === one.text).length > 1) continue
    const at = places(root, one.text); if (at.length !== 1 || !at[0]) continue
    const lines = readFileSync(join(root, at[0].file), 'utf8').split('\n'); let from = at[0].line
    while (from > 1 && at[0].line - from < 14 && !new RegExp(`<(${one.tag}|[A-Z]\\w*)\\b`).test(lines[from - 1] ?? '')) from--
    good.push({ ...one, file: at[0].file, from, to: at[0].line })
  }
  const order = (t: string) => ['h1', 'p', 'h2', 'li', 'a', 'button'].indexOf(t) + 1 || 9
  return { spots: good.sort((a, b) => order(a.tag) - order(b.tag)).slice(0, max), seen: all.slice(0, 12).map((x) => `${x.tag}:${x.text.slice(0, 40)}`) }
}

const AGENT = `const fs=require('node:fs');const w=(m)=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...m})+'\\n');require('node:readline').createInterface({input:process.stdin}).on('line',(l)=>{const{id,method,params}=JSON.parse(l);if(method==='initialize')w({id,result:{protocolVersion:params.protocolVersion,agentCapabilities:{},authMethods:[]}});else if(method==='session/new')w({id,result:{sessionId:'s'}});else if(method==='session/prompt'){fs.appendFileSync(process.argv[2],JSON.stringify(params.prompt.filter((b)=>b.type==='text').map((b)=>b.text))+'\\n');setTimeout(()=>w({id,result:{stopReason:'end_turn'}}),300)}else if(id!==undefined&&method!==undefined)w({id,error:{code:-32601,message:'no'}})})`

const bodyText = (page: Page) => page.evaluate(() => (document.body?.innerText ?? '').replace(/\s+/g, ' ').trim()).catch(() => '')
const mark = (page: Page) => page.evaluate(() => { (window as unknown as { kept: boolean }).kept = true }).catch(() => undefined)
const kept = (page: Page) => page.evaluate(() => (window as unknown as { kept?: boolean }).kept === true).catch(() => false)
const overlay = (page: Page) => page.evaluate(() => { const q = ['vite-error-overlay', 'nextjs-portal', 'astro-dev-overlay', '#webpack-dev-server-client-overlay']; return q.filter((s) => { const e = document.querySelector(s); return e && (s !== 'nextjs-portal' || !!e.shadowRoot?.querySelector('[role=dialog],[data-nextjs-dialog]')) && s !== 'astro-dev-overlay' }).join() }).catch(() => '?')

async function shows(page: () => Promise<Page> | Page, text: string, ms: number) {
  const t = Date.now()
  for (;;) { try { if ((await bodyText(await page())).includes(text)) return Date.now() - t } catch {} if (Date.now() - t > ms) return null; await sleep(40) }
}

async function run(name: string, testInfo: Parameters<typeof launchGui>[2]) {
  const root = join(BASE, name), say = (o: object) => console.log('NEW ' + JSON.stringify({ name, ...o }))
  if (!existsSync(join(root, 'package.json'))) return say({ step: 'missing' })
  const base = realpathSync(mkdtempSync(join(BASE, '..', 'u-'))), userData = join(base, 'user-data'); mkdirSync(userData)
  const copy = { spec: { name }, base, root, userData } as unknown as FixtureCopy
  const log = join(base, 'prompts.ndjson'), script = join(base, 'agent.cjs'); writeFileSync(script, AGENT)
  writeFileSync(join(userData, 'agents.json'), JSON.stringify({ Stand: { command: electronExecutable(), args: [script, log], env: { ELECTRON_RUN_AS_NODE: '1' } } }))
  const before = new Set(procs().map((p) => p.pid)), t0 = Date.now()
  const s: GuiSession = await launchGui(copy, { fixture: 'vite', trusted: false }, testInfo)
  const words = new Map<string, number>(); let on = true
  const listen = (async () => { while (on) { const got = await s.chrome.evaluate(() => document.body.innerText).catch(() => ''); for (const l of got.split('\n').map((x) => x.trim()).filter((x) => x.length > 2)) if (!words.has(l)) words.set(l, Date.now() - t0); await sleep(500) } })()
  const logs = async () => plain((await s.chrome.evaluate(async () => (await window.gui.getLogs()).data).catch(() => '')) as string)
  const page = () => s.previewPage(), git = () => sh('git diff --stat -- . ":!package-lock.json" ":!*.lock" ":!pnpm-lock.yaml"', root).stdout.trim().split('\n').slice(0, -1).map((l) => l.trim())
  const step = async (what: string, f: () => Promise<object | undefined>) => { const t = Date.now(); try { const r = await f(); if (r) say({ step: what, ms: Date.now() - t, ...r }) } catch (e) { say({ step: what, ms: Date.now() - t, FAIL: ERR(e) }); await s.chrome.evaluate(() => window.gui.getState()).then((x) => say({ step: `${what}-state`, server: x.devServer, preview: { url: x.preview.url, error: x.preview.error, visible: x.preview.visible, selecting: x.preview.selecting }, setup: x.setup, errors: x.serverErrors })).catch(() => undefined) } }
  /** From now until the address is printed, until the page has words. */
  const URLS = /https?:\/\/[\w.[\]:-]+:\d+/g, printedSoFar = async () => ((await logs()).match(URLS) ?? []).length
  const arrive = async (from: number, was = 0) => {
    let printed = 0, first = 0; const t = Date.now()
    for (;;) {
      if (!printed && (await printedSoFar()) > was) printed = Date.now() - from
      const st = await s.state()
      if (st.devServer.status === 'exited') return { exited: st.devServer.exitCode, line: st.devServer.errorLine || st.devServer.lastLine }
      if (st.preview.visible && st.devServer.status === 'running') { first ||= Date.now() - from; const p = s.app.context().pages().find((x) => /^https?:\/\/(localhost|127|\[::1)/.test(x.url())); if (p && (await bodyText(p)).length > 2) return { printed, visible: first, words: Date.now() - from, url: p.url(), text: (await bodyText(p)).slice(0, 90) } }
      if (Date.now() - t > 90000) return { never: true, status: st.devServer.status, url: st.devServer.url, error: st.preview.error, last: (await logs()).slice(-500) }
      await sleep(60)
    }
  }
  try {
    await s.declineConsentDialogs()
    let started = Date.now(), ok = false
    await step('choose', async () => { await waitFor(async () => { const x = (await s.state()).setup; return x?.apps || x?.consent }, 'a card', { timeout: 20000 }); const apps = (await s.state()).setup?.apps; if (!apps) return; const words = (await s.chrome.evaluate(() => document.body.innerText)).replace(/\s+/g, ' ').slice(0, 400), take = apps.find((a) => a.dir !== '.' && /web|site|app/.test(a.dir)) ?? apps[0]; if (take) await s.chrome.evaluate((d) => window.gui.chooseApp(d), take.dir); return { apps, took: take?.dir, words } })
    await step('card', async () => { const c = await s.agreeOnCard(); started = Date.now(); return { action: c.action, runs: c.details.map((d) => d.text) } })
    await step('first', async () => {
      // An install comes first: the start counts from its end.
      for (let st = await s.state(); st.setup?.dependencies === 'missing' || st.setup?.dependencies === 'installing'; st = await s.state()) { if (Date.now() - started > 400000) break; await sleep(60) }
      const st = await s.state(); if (st.setup?.dependencies === 'failed') return { INSTALL: 'failed', line: st.devServer.errorLine, last: (await logs()).slice(-900) }
      const installed = Date.now(), r = await arrive(installed); ok = 'words' in r
      return { command: st.devServer.command, install: installed - started, ...r, ...(ok ? {} : { log: (await logs()).slice(-900) }) }
    })
    if (ok) {
      await sleep(2500)
      await step('settled', async () => { const st = await s.state(), p = await page(); return { text: (await bodyText(p)).slice(0, 90), url: p.url(), errors: st.serverErrors, overlay: await overlay(p), perr: st.preview.error } })
      await s.chrome.evaluate(() => window.gui.checkAgents()); await waitFor(async () => (await s.state()).agents.some((a) => a.id === 'custom:Stand' || /Stand/.test(a.id)), 'stand-in', { timeout: 20000 }).catch(() => undefined)
      const id = (await s.state()).agents.find((a) => /Stand/.test(a.id))?.id; if (id) await s.chrome.evaluate((x) => window.gui.setAgent(x), id)
      const pick = (label: string, sp: Spot) => step('pick', async () => { for (const x of (await s.chatSnapshot()).meta.selection) await s.chrome.evaluate((id) => window.gui.removePick(id), x.id); await sleep(60); const p = await s.pickElement(sp.path), src = p.source, right = !!src && src.file === sp.file && src.line >= sp.from && src.line <= sp.to; return { at: label, tag: p.tag, text: sp.text.slice(0, 40), want: `${sp.file}:${sp.from}-${sp.to}`, got: src ? `${src.file}:${src.line}${src.approximate ? '~' : ''}` : null, right, file: src?.file === sp.file, comps: p.componentStack.slice(0, 4), raw: src ? { ...src, file: undefined } : null, ...(src ? {} : { keys: await (await page()).evaluate((q) => Object.keys(document.querySelector(q) ?? {}).slice(0, 6), sp.path).catch(ERR) }) } })
      const clear = async () => { if ((await s.state()).preview.selecting) await s.chrome.evaluate(() => window.gui.toggleSelect()); await sleep(200) }
      const edit = (label: string, sp: Spot) => step('edit', async () => {
        const src = join(root, sp.file), was = readFileSync(src, 'utf8'), wasGit = git().join(), count = (await s.chatSnapshot()).turns.length, sent = existsSync(log) ? readFileSync(log, 'utf8').length : 0
        await mark(await page()); await s.editText(sp.path); const p = await page(), to = `Typed here ${label.length}${Date.now() % 1000}`
        await p.keyboard.type(to); await p.keyboard.press('Enter'); const t = Date.now()
        const how = await waitFor(async () => { const c = await s.chatSnapshot(), turn = c.turns[count]; return turn ? { direct: turn.editedFile ?? null } : readFileSync(src, 'utf8') !== was ? { direct: sp.file } : null }, 'the edit to go anywhere', { timeout: 15000, interval: 60 })
        if (!how.direct) { await sleep(1200); return { at: label, how: 'AGENT', prompt: existsSync(log) ? readFileSync(log, 'utf8').slice(sent).includes(to) : false, git: git() } }
        await sleep(1500); const now = readFileSync(src, 'utf8'), line = now.split('\n').findIndex((l) => l.includes(to)) + 1
        const r = { at: label, how: 'direct', want: `${sp.file}:${sp.from}-${sp.to}`, file: how.direct, line, right: line >= sp.from && line <= sp.to, shown: (await bodyText(await page())).toLowerCase().includes(to.toLowerCase()), kept: await kept(await page()), took: Date.now() - t - 1500 }
        await s.expandChat(); await s.chat.locator('[data-direct-edit]').last().getByRole('button', { name: 'Undo' }).click({ timeout: 8000 })
        const back = await waitFor(() => readFileSync(src, 'utf8') === was, 'undo', { timeout: 15000, interval: 40 }).catch(() => false)
        return { ...r, undone: back, undoneShown: await shows(page, sp.text, 15000), keptAfterUndo: await kept(await page()), same: git().join() === wasGit }
      })
      let found: Spot[] = []
      // The page can be there before its own script is: a server drew it
      await step('live', async () => { const p = await page(), t = Date.now(); let n = 0; while (!n && Date.now() - t < (/expo/.test(name) ? 90000 : 4000)) { n = await p.evaluate(() => [...document.querySelectorAll('body *')].filter((e) => Object.keys(e).some((k) => k.startsWith('__react'))).length).catch(() => 0); if (!n) await sleep(200) } return { after: Date.now() - t, n } })
      await step('spots', async () => { const r = await spots(await page(), root); found = r.spots; return { n: found.length, seen: r.seen } })
      for (const [i, sp] of found.entries()) await pick(`starter${i}`, sp)
      await clear(); for (const [i, sp] of found.slice(0, 2).entries()) { await edit(`starter${i}`, sp); await clear() }
      const saves = async (label: string, get: () => Promise<Page> | Page, sp: Spot) => step(label, async () => {
        const src = join(root, sp.file), was = readFileSync(src, 'utf8'), to = `Saved by hand ${Date.now() % 1000}`, next = was.replace(new RegExp(sp.text.split(/\s+/).map(reSafe).join('\\s+')), to)
        await mark(await get()); writeFileSync(src, next); const ms = await shows(get, to, 20000), k = await kept(await get()); await sleep(400); writeFileSync(src, was); const back = await shows(get, sp.text, 20000); await sleep(600)
        // A mistake, and it taken away again
        const broken = /\.html$/.test(sp.file) ? null : `<<< oops\n${was}`; let bad: object = {}
        if (broken) { writeFileSync(src, broken); await sleep(3000); const o = await overlay(await get()), txt = (await bodyText(await get())).slice(0, 80); writeFileSync(src, was); bad = { brokenOverlay: o, brokenText: txt, healed: await shows(get, sp.text, 25000) } ; await sleep(500); bad = { ...bad, overlayLeft: await overlay(await get()) } }
        return { file: sp.file, shown: ms, kept: k, back, ...bad }
      })
      if (found[0]) { await saves('save', page, found[0]); await step('after-mistake', async () => { const st = await s.state(); return { errors: st.serverErrors, perr: st.preview.error, status: st.devServer.status } }) }
      const own = OWN[name] as { files: Record<string, string>; part: string; page: string } | undefined, was: [string, string | null][] = []
      if (own) {
        let up = false
        await step('own', async () => { for (const [f, c] of Object.entries(own.files)) { const at = join(root, f); was.push([at, existsSync(at) ? readFileSync(at, 'utf8') : null]); mkdirSync(dirname(at), { recursive: true }); writeFileSync(at, c) } const ms = await shows(page, 'Fresh page heading', 15000); if (ms === null) { await s.chrome.evaluate(() => window.gui.reload?.()).catch(() => undefined); const late = await shows(page, 'Fresh page heading', 12000); up = late !== null; return { shown: null, afterReload: late, text: (await bodyText(await page())).slice(0, 200), log: (await logs()).slice(-500) } } up = true; return { shown: ms } })
        await sleep(1200)
        const lineOf = (f: string, m: string) => readFileSync(join(root, f), 'utf8').split('\n').findIndex((l) => l.includes(m)) + 1
        const spot = (id: string, text: string, f: string): Spot => { const n = lineOf(f, `id="${id}"`); return { path: `#${id}`, tag: id, text, file: f, from: n, to: n } }
        const head = spot('head', 'Fresh page heading', own.page), two = spot('two', 'Open all day', own.page), part = spot('inpart', 'Words in a part', own.part), item = spot('item1', 'Second thing', own.page), prop = spot('fromprop', 'Words from outside', own.part)
        for (const [l, x] of Object.entries({ head, two, part, item, prop })) if (up) await pick(l, x)
        // What a package's component drew: the project's own line is the one that uses it
        const kit = Object.entries((own as { kit?: Record<string, string> }).kit ?? {}).map(([id, text]) => [id, spot(id, text, own.page)] as const)
        if (up) for (const [l, x] of kit) await pick(`kit-${l}`, x)
        await clear(); if (process.env.SHORT) await sleep(2500); for (const [l, x] of Object.entries({ head, two, part })) if (up) { await edit(l, x); await clear() }
        if (up) for (const [l, x] of kit.filter(([, x]) => x.text).slice(0, 2)) { await edit(`kit-${l}`, x); await clear() }
        // What the page runs for an element, and what the server has at the address its code goes by
        const probe = (label: string, sp: Spot) => step('probe', async () => ({ at: label, ...(await (await page()).evaluate(async ([q, text]) => {
          const el = document.querySelector(q) as any, k = Object.keys(el).find((x) => x.startsWith('__reactFiber$')); if (!k) return { none: Object.keys(el) }
          const f = el[k], stack = String(f._debugStack?.stack ?? ''), o = f._debugOwner, code = typeof o?.type === 'function' ? Function.prototype.toString.call(o.type) : ''
          const url = (stack.match(/https?:[^\s)]+/g) ?? []).find((u) => !/node_modules|next_dist|react-dom|jsx-dev/.test(u)) ?? '', bare = url.replace(/(\?[^:]*)?:\d+:\d+$/, '')
          const chunk = await fetch(bare, { cache: 'no-store' }).then((r) => r.text(), () => ''), ref = chunk.match(/sourceMappingURL=(\S+)/g)?.pop()?.slice(17)
          const map = ref ? await fetch(new URL(ref, bare).href).then((r) => r.json(), () => null) : null, maps = map?.sections ? map.sections.map((s: any) => s.map) : map ? [map] : []
          return { frames: stack.split('\n').slice(1, 4).map((x) => x.trim().slice(0, 260)), codeLength: code.length, serverHasCode: !!code && chunk.includes(code), serverHasFile: maps.some((m: any) => (m.sourcesContent ?? []).includes(text)), code: code.slice(0, 120) }
        }, [sp.path, readFileSync(join(root, sp.file), 'utf8')] as const)) }))
        // Metro: how big the one file and its map are, and how the map names the app's own files
        if (up && /expo/.test(name)) await step('metro', async () => await (await page()).evaluate(async () => {
          const el = document.querySelector('#inpart') as any, k = Object.keys(el).find((x) => x.startsWith('__reactFiber$')) as string, own = el[k]._debugOwner, stacks = [el[k], own, own?._debugOwner].map((f) => String(f?._debugStack?.stack ?? '').split('\n').map((x) => x.trim().replace(/\(.*(\.bundle).*?(:\d+:\d+)\)/, '($1$2)').slice(0, 90)).slice(0, 7))
          const src = [...document.scripts].map((x) => x.src).filter((x) => /\.bundle/.test(x)), url = (String(el[k]._debugStack?.stack).match(/https?:\S+?(?=:\d+:\d+)/) ?? [])[0] ?? '', t = performance.now()
          const r = await fetch(url), code = await r.text(), t1 = performance.now(), ref = code.match(/sourceMappingURL=(\S+)/g)?.slice(-2), map = ref ? await fetch(new URL(ref[ref.length - 1].slice(17), url).href).then((x) => x.text()) : '', t2 = performance.now(), m = map ? JSON.parse(map) : {}
          const names = (m.sections ? m.sections.flatMap((x: any) => x.map.sources) : m.sources ?? []) as string[]
          return { stacks, scripts: src.map((x) => x.slice(0, 160)), url, same: src.includes(url), status: r.status, code: code.length, codeMs: Math.round(t1 - t), ref, map: map.length, mapMs: Math.round(t2 - t1), keys: Object.keys(m), n: names.length, own: names.filter((x) => /part\.tsx|app[\\/]index\.tsx/.test(x)).slice(0, 4), some: names.slice(0, 2) }
        }))
        if (up && /next|tanstack|expo|vite-react$/.test(name)) for (const [l, x] of Object.entries({ head, part })) await probe(l, x)
        // The same after a pause, and on a page loaded anew: "too soon after a save" isn't "never"
        if (up && process.env.LATER !== '0') {
          await sleep(5000); for (const [l, x] of Object.entries({ 'head-later': head, 'two-later': two, 'part-later': part })) { await pick(l, x); await clear(); await edit(l, x); await clear(); await sleep(4000) }
          await s.chrome.evaluate(() => window.gui.reload()); await shows(page, 'Fresh page heading', 15000); await sleep(4000)
          for (const [l, x] of Object.entries({ 'head-loaded': head, 'part-loaded': part })) { await pick(l, x); await clear(); await edit(l, x); await clear(); await sleep(4000) }
          // An agent saves the file once, and the page follows: then its text is typed over
          const at = join(root, own.page), as = readFileSync(at, 'utf8'); writeFileSync(at, as.replace('Second thing', 'Second thing now')); await shows(page, 'Second thing now', 15000); await sleep(4000)
          await pick('head-saved', head); for (const [l, x] of kit.slice(0, 2)) await pick(`kit-${l}-saved`, x); await clear(); await edit('head-saved', head); await clear(); await sleep(3500); await edit('head-undone', head); await clear(); writeFileSync(at, as); await sleep(600)
        }
      }
      // The maker's own command, set by hand in Gui
      if (name.startsWith('laravel')) await step('byhand', async () => { const t = Date.now(); await s.chrome.evaluate(() => window.gui.setStartCommand({ command: 'composer run dev' } as never)); await sleep(1500); await s.declineConsentDialogs().catch(() => undefined); let st = await s.state(), text = ''; while (Date.now() - t < 40000) { st = await s.state(); const all = s.app.context().pages().filter((x) => /^https?:\/\/(localhost|127|\[::1)/.test(x.url())); text = all[0] ? await bodyText(all[0]).catch(() => '') : ''; if (/Let's get started|Laravel has/.test(text)) break; await sleep(150) } return { ms: Date.now() - t, status: st.devServer.status, command: st.devServer.command, url: st.devServer.url, text: text.slice(0, 100), prompts: await s.consentPrompts(), setup: st.setup } })
      let gone: string[] = []
      await step('stop', async () => { const url = (await s.state()).devServer.url; const t = Date.now(); await s.chrome.evaluate(() => window.gui.stopDevServer()); await waitFor(async () => !['running', 'starting'].includes((await s.state()).devServer.status), 'stopped', { timeout: 20000, interval: 40 }); const ms = Date.now() - t; await sleep(1500); gone = fresh(before); return { took: ms, left: gone, answers: url ? await fetch(url, { signal: AbortSignal.timeout(2000) }).then((r) => r.status, () => null) : null } })
      for (const [at, c] of was) if (c !== null) writeFileSync(at, c)
      await step('start', async () => { const w = await printedSoFar(), t = Date.now(); await s.chrome.evaluate(() => window.gui.startDevServer()); await sleep(100); return await arrive(t, w) })
      await sleep(2500)
      await step('restart', async () => { const w = await printedSoFar(), t = Date.now(); await s.chrome.evaluate(() => window.gui.restartDevServer()); await waitFor(async () => (await s.state()).devServer.status !== 'running', 'restarting', { timeout: 15000, interval: 20 }).catch(() => undefined); return await arrive(t, w) })
      await sleep(1500)
      await step('end', async () => { const st = await s.state(); return { errors: st.serverErrors, url: st.devServer.url, prompts: await s.consentPrompts(), git: git() } })
    }
  } finally {
    await step('words', async () => ({ all: [...words].map(([w, t]) => `${Math.round(t / 100) / 10}s ${w.slice(0, 120)}`).slice(0, 70) }))
    if (process.env.SHOT) await s.shot(name, true).catch(() => undefined)
    on = false; await listen; const t = Date.now(); let quit = 'fine'; await s.close().catch((e) => { quit = ERR(e) }); await sleep(1500); say({ step: 'quit', ms: Date.now() - t - 1500, quit, left: fresh(before) })
  }
  if (process.env.EDITS) return
  // The same in a plain terminal and browser
  for (const at of ['.git/index.lock']) void at
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { scripts: Record<string, string>; packageManager?: string }
  const pm = existsSync(join(root, 'pnpm-lock.yaml')) ? 'pnpm' : existsSync(join(root, 'bun.lock')) ? 'bun' : existsSync(join(root, 'yarn.lock')) ? 'yarn' : 'npm'
  const env: NodeJS.ProcessEnv = { ...process.env, BROWSER: 'none', NEXT_TELEMETRY_DISABLED: '1', NUXT_TELEMETRY_DISABLED: '1' }; for (const k of Object.keys(env)) if (/^(CI|GITHUB_ACTIONS|NODE_OPTIONS)$/.test(k)) delete env[k]
  const browser = await chromium.launch({ channel: 'chrome' }).catch(() => null); if (!browser) return say({ step: 'plain', FAIL: 'no browser' })
  const tab = await browser.newPage({ viewport: { width: 1280, height: 720 } }); await tab.goto('about:blank')
  const errors: string[] = []; tab.on('pageerror', (e) => errors.push(ERR(e))); tab.on('console', (m) => { if (m.type() === 'error') errors.push(m.text().slice(0, 160)) })
  const t = Date.now(), child = spawn(name.startsWith('laravel') ? 'composer run dev' : `${pm} run ${pkg.scripts.dev ? 'dev' : pkg.scripts.develop ? 'develop' : 'start'}`, { cwd: root, shell: true, detached: !WIN, env, stdio: ['ignore', 'pipe', 'pipe'] }); let out = '', printed = 0
  const hear = (b: Buffer) => { out += b; if (!printed && /https?:\/\/[\w.[\]:-]+:\d+/.test(plain(out))) printed = Date.now() - t }; child.stdout.on('data', hear); child.stderr.on('data', hear)
  try {
    while (!printed && Date.now() - t < 90000 && child.exitCode === null) await sleep(15)
    if (name.startsWith('laravel')) for (let n = 0; n < 200 && !/127\.0\.0\.1:\d+/.test(plain(out)); n++) await sleep(100)
    const url = (name.startsWith('laravel') ? /https?:\/\/127\.0\.0\.1:\d+/.exec(plain(out))?.[0] : undefined) ?? /https?:\/\/[\w.[\]:-]+:\d+\/?[\w/-]*/.exec(plain(out))?.[0]
    if (!url) return say({ step: 'plain', FAIL: 'no address', out: plain(out).slice(-600) })
    let got = 0; while (!got && Date.now() - t < 120000) { await tab.goto(url, { waitUntil: 'commit', timeout: 60000 }).catch(() => undefined); const w = Date.now(); while (Date.now() - w < 8000) { if ((await bodyText(tab)).length > 2) { got = Date.now() - t; break } await sleep(30) } }
    await sleep(2000); say({ step: 'plain', printed, words: got, url, text: (await bodyText(tab)).slice(0, 90), overlay: await overlay(tab), errors: errors.slice(0, 4) })
    if (name.startsWith('angular')) say({ step: 'probe', got: await tab.evaluate(() => { const ng = (window as any).ng; return [...document.querySelectorAll('h1,p,a span,button')].slice(0, 6).map((el) => { const c = ng?.getOwningComponent?.(el); const d = c?.constructor?.ɵcmp; return [el.tagName, c?.constructor?.name, d?.debugInfo, el.getAttributeNames()] }) }).catch(ERR) })
    const f = (await spots(tab, root)).spots[0]
    if (f && process.env.PLAINSAVE !== '0') { const src = join(root, f.file), was = readFileSync(src, 'utf8'), to = 'Saved by hand 7'; await mark(tab); writeFileSync(src, was.replace(new RegExp(f.text.split(/\s+/).map(reSafe).join('\\s+')), to)); const ms = await shows(() => tab, to, 20000), k = await kept(tab); await sleep(400); writeFileSync(src, was); const back = await shows(() => tab, f.text, 15000); await sleep(600); let bad: object = {}; if (!/\.html$/.test(f.file)) { writeFileSync(src, `<<< oops\n${was}`); await sleep(3000); const o = await overlay(tab); writeFileSync(src, was); bad = { brokenOverlay: o, healed: await shows(() => tab, f.text, 25000) } } say({ step: 'plain-save', shown: ms, kept: k, back, ...bad }) }
  } finally { await browser.close(); if (WIN) spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f']); else try { process.kill(-(child.pid ?? 0), 'SIGKILL') } catch {} await sleep(500); for (const p of fresh(before)) { const pid = Number(p.split('<')[0]); if (!WIN || /node|npm|next|vite/.test(p)) try { process.kill(pid, 'SIGKILL') } catch {} } }
  if (process.env.COLD !== '0') await cold(name, root, pm, pkg, env, say, before)
}
/** The very first start again, its caches gone, in a plain terminal and browser: what Gui's first start is to be held against. */
async function cold(name: string, root: string, pm: string, pkg: { scripts: Record<string, string> }, env: NodeJS.ProcessEnv, say: (o: object) => void, before: Parameters<typeof fresh>[0]) {
  for (const d of ['.next', '.svelte-kit', '.nuxt', '.expo', '.astro', '.angular', '.docusaurus', '.tanstack', 'node_modules/.vite', 'node_modules/.cache', 'node_modules/.vite-temp', 'node_modules/.astro']) rmSync(join(root, d), { recursive: true, force: true })
  for (const d of readdirSync(tmpdir())) if (/^(metro|haste)-/.test(d)) rmSync(join(tmpdir(), d), { recursive: true, force: true })
  const browser = await chromium.launch({ channel: 'chrome' }), tab = await browser.newPage({ viewport: { width: 1280, height: 720 } }); await tab.goto('about:blank')
  const t = Date.now(), child = spawn(name.startsWith('laravel') ? 'composer run dev' : `${pm} run ${pkg.scripts.dev ? 'dev' : pkg.scripts.develop ? 'develop' : 'start'}`, { cwd: root, shell: true, detached: !WIN, env, stdio: ['ignore', 'pipe', 'pipe'] }); let out = '', printed = 0
  const hear = (b: Buffer) => { out += b; if (!printed && /https?:\/\/[\w.[\]:-]+:\d+/.test(plain(out))) printed = Date.now() - t }; child.stdout.on('data', hear); child.stderr.on('data', hear)
  try {
    while (!printed && Date.now() - t < 90000 && child.exitCode === null) await sleep(15)
    const url = /https?:\/\/[\w.[\]:-]+:\d+\/?[\w/-]*/.exec(plain(out))?.[0]; if (!url) return say({ step: 'plain-cold', FAIL: 'no address' })
    let got = 0; while (!got && Date.now() - t < 90000) { await tab.goto(url, { waitUntil: 'commit', timeout: 60000 }).catch(() => undefined); const w = Date.now(); while (Date.now() - w < 8000) { if ((await bodyText(tab)).length > 2) { got = Date.now() - t; break } await sleep(30) } }
    const w = Date.now(); let n = 0; while (!n && /expo|react|next|tanstack/.test(name) && Date.now() - w < 60000) { n = await tab.evaluate(() => [...document.querySelectorAll('body *')].filter((e) => Object.keys(e).some((k) => k.startsWith('__react'))).length).catch(() => 0); if (!n) await sleep(50) }
    say({ step: 'plain-cold', printed, words: got, live: n ? Date.now() - t : null })
  } finally { await browser.close(); if (WIN) spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f']); else try { process.kill(-(child.pid ?? 0), 'SIGKILL') } catch {} await sleep(500); for (const p of fresh(before)) { const pid = Number(p.split('<')[0]); if (!WIN || /node|npm|next|vite/.test(p)) try { process.kill(pid, 'SIGKILL') } catch {} } }
}
/** The app already runs in a terminal (own), or its usual port is another project's (other): what Gui does with its Start. */
async function busy(name: string, testInfo: Parameters<typeof launchGui>[2]) {
  const root = join(BASE, name), say = (o: object) => console.log('NEW ' + JSON.stringify({ name, ...o })), i = sh('npm install --no-audit --no-fund', root); if (i.status) say({ step: 'install', FAIL: i.stderr.slice(-300) })
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { scripts: Record<string, string> }, env: NodeJS.ProcessEnv = { ...process.env, BROWSER: 'none' }; delete env.CI
  const url = { now: '' }, started = (cwd: string) => { const c = spawn(`npm run ${pkg.scripts.dev ? 'dev' : 'start'}`, { cwd, shell: true, detached: !WIN, env, stdio: ['ignore', 'pipe', 'pipe'] }); let out = ''; const hear = (b: Buffer) => { out += b; url.now ||= /https?:\/\/[\w.[\]:-]+:\d+/.exec(plain(out))?.[0] ?? '' }; c.stdout.on('data', hear); c.stderr.on('data', hear); return c }
  const end = (c: ReturnType<typeof spawn>) => { if (WIN) spawnSync('taskkill', ['/pid', String(c.pid), '/t', '/f']); else try { process.kill(-(c.pid ?? 0), 'SIGKILL') } catch {} }
  for (const how of ['own', 'other'] as const) {
    url.now = ''; let first: ReturnType<typeof spawn> | null = null, other: Server | null = null
    if (how === 'own') { first = started(root); for (let n = 0; !url.now && n < 600; n++) await sleep(100); await sleep(1500); process.env.LAST = url.now }
    else { const port = Number(new URL(process.env.LAST || 'http://localhost:5173').port); other = createServer((_q, r) => r.setHeader('content-type', 'text/html').end('<h1>somebody else</h1>')); await new Promise<void>((ok) => other?.listen(port, () => ok())); url.now = `port ${port}` }
    const base = realpathSync(mkdtempSync(join(BASE, '..', 'u-'))), userData = join(base, 'user-data'); mkdirSync(userData)
    const s = await launchGui({ spec: { name }, base, root, userData } as unknown as FixtureCopy, { fixture: 'vite', trusted: false }, testInfo)
    try {
      await s.agreeOnCard(); const t = Date.now(); let st = await s.state()
      while (Date.now() - t < 40000) { st = await s.state(); if (st.devServer.alreadyRunning || st.devServer.status === 'exited' || (st.preview.visible && st.devServer.status === 'running')) break; await sleep(80) }
      const ms = Date.now() - t; await sleep(1500); st = await s.state(); const words = await s.chrome.evaluate(() => document.body.innerText.replace(/\s+/g, ' ')).catch(() => ''), pages = s.app.context().pages().filter((x) => /^https?:\/\/(localhost|127|\[::1)/.test(x.url()))
      say({ step: how, first: url.now, ms, status: st.devServer.status, url: st.devServer.url, already: st.devServer.alreadyRunning, line: st.devServer.errorLine, words: words.slice(0, 330), page: pages[0] ? (await bodyText(pages[0])).slice(0, 80) : null, log: plain((await s.chrome.evaluate(async () => (await window.gui.getLogs()).data)) as string).slice(-420) })
    } catch (e) { say({ step: how, FAIL: ERR(e) }) } finally { await s.close().catch((e) => say({ step: `${how}-quit`, FAIL: ERR(e) })); if (first) end(first); other?.closeAllConnections(); other?.close(); await sleep(800) }
  }
}
for (const name of NAMES) test(name, async ({}, testInfo) => { test.setTimeout(6 * 60000); const t = Date.now(); try { await (process.env.MODE === 'busy' ? busy : run)(name, testInfo) } catch (e) { console.log('NEW ' + JSON.stringify({ name, step: 'whole', FAIL: ERR(e) })) } console.log('NEW ' + JSON.stringify({ name, step: 'total', s: Math.round((Date.now() - t) / 1000) })) })
