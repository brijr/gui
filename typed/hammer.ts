// hammer.ts <seconds> <src folder...>: another program saves the very file at the very moment Gui writes into it.
// Counts files that end up mixed, or without the newer save.
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
const [, , seconds, ...folders] = process.argv
if (seconds === 'child') {
  process.on('message', ({ file, text, ms }: any) => {
    const t = performance.now(); while (performance.now() - t < ms) {}
    writeFileSync(file, text); process.send?.('saved')
  })
  process.send?.('up')
} else {
  const file = join(mkdtempSync(join(tmpdir(), 'hammer-')), 'App.tsx')
  const child = spawn(process.execPath, [process.argv[1], 'child'], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] })
  const heard = () => new Promise((done) => child.once('message', done))
  await heard()
  const body = (n: number, more: number) => `${'// line\n'.repeat(more)}const a${n} = 1\n<p>Open</p>\n${'<b>other</b>\n'.repeat(60 + more)}`
  const R: Record<string, Record<string, number>> = {}, mods = await Promise.all(folders.map((f) => import(resolve(f, 'main/text-edit.ts'))))
  const until = Date.now() + Number(seconds) * 1000
  for (let i = 0; Date.now() < until; i++) {
    const v = i % folders.length, base = body(i, i % 7), theirs = body(i + 1e6, (i * 5) % 11)
    writeFileSync(file, base); await new Promise((r) => setTimeout(r, 25))
    const both = heard()
    child.send({ file, text: theirs, ms: Math.random() * (i % 2 ? 1.5 : 5) })
    const line = base.slice(0, base.indexOf('<p>')).split('\n').length
    const wrote = await mods[v].rewriteText(file, 'Open', `Typed ${i}`, { line, column: 1, tag: 'p' }, Date.now() + 1000)
    await both
    const now = readFileSync(file, 'utf8'), edit = (t: string) => t.replace('<p>Open', `<p>Typed ${i}`)
    const how = now === theirs ? (wrote ? 'theirs, after ours' : 'theirs, ours not written') : now === edit(theirs) ? 'both' : now === edit(base) ? 'LOST THEIRS' : 'MIXED'
    const r = (R[folders[v]] ??= {}); r[how] = (r[how] ?? 0) + 1
  }
  console.log('HAMMER', process.platform, JSON.stringify(R, null, 1)); child.kill(); process.exit(0)
}
