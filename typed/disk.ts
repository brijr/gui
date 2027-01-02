// disk.ts <mode> <folder> <src...>: how long a write holds the program, and what's left when it fails or the program is killed
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
const [, , mode, dir, ...folders] = process.argv
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))
const line = '// a line of some program that is in the file here\n'
const body = (size: number, text: string) => { const n = Math.max(1, Math.floor(size / line.length / 2)); return `${line.repeat(n)}<p>${text}</p>\n${line.repeat(n)}` }
const place = (size: number) => ({ line: Math.max(1, Math.floor(size / line.length / 2)) + 1, column: 1, tag: 'p' })
const load = (src: string) => import(resolve(src, 'main/text-edit.ts'))
mkdirSync(dir, { recursive: true })
if (mode === 'hold') {
  for (const size of [5_000, 200_000, 1_990_000]) for (const src of folders) {
    const { rewriteText } = await load(src), holds: number[] = [], all: number[] = [], file = join(dir, `f${size}.tsx`)
    let wrote = 0
    for (let i = 0; i < 4; i++) {
      writeFileSync(file, body(size, 'Open all day long')); await sleep(60)
      let last = performance.now(), most = 0
      const beat = setInterval(() => { const t = performance.now(); most = Math.max(most, t - last); last = t }, 1)
      await sleep(5); most = 0; const t = performance.now()
      if (await rewriteText(file, 'Open all day long', `New ${i}`, place(size), Date.now() + 9000)) wrote++
      all.push(performance.now() - t); await sleep(3); clearInterval(beat); holds.push(most)
    }
    const top = (l: number[]) => Math.round(Math.max(...l)), mid = (l: number[]) => Math.round(l.sort((a, b) => a - b)[l.length >> 1])
    console.log(`HOLD ${dir.split('/').pop()} ${size} ${src} holds ${mid(holds)} ms (most ${top(holds)}), whole write ${mid(all)} ms, wrote ${wrote}/4`)
  }
} else if (mode === 'kid') {
  const { rewriteText } = await load(folders[0]); const file = folders[1], size = Number(folders[2]); console.log('up')
  for (let i = 0; ; i++) await rewriteText(file, i % 2 ? 'B' : 'A longer text here', i % 2 ? 'A longer text here' : 'B', place(size), Date.now() + 9000)
} else if (mode === 'kill') {
  for (const size of [20_000, 1_990_000]) for (const src of folders) {
    const R: Record<string, number> = {}, file = join(dir, 'k.tsx'), long = body(size, 'A longer text here'), short = body(size, 'B')
    for (let i = 0; i < 120; i++) {
      writeFileSync(file, long)
      const kid = spawn(process.execPath, ['--preload', './tests/electron-stand-in.ts', process.argv[1], 'kid', dir, src, file, String(size)], { stdio: ['ignore', 'pipe', 'inherit'] })
      await new Promise((done) => kid.stdout.once('data', done)); await sleep(15 + Math.random() * 25)
      kid.kill('SIGKILL'); await new Promise((done) => kid.once('exit', done))
      const now = readFileSync(file, 'utf8'), how = now === long || now === short ? 'whole' : now.trimEnd() === short.trimEnd() ? 'whole, blank lines at its end' : now.length < short.length ? 'CUT' : 'MIXED'
      R[how] = (R[how] ?? 0) + 1
    }
    console.log(`KILL ${size} ${src}`, JSON.stringify(R))
  }
} else if (mode === 'full') {
  for (const src of folders) {
    const { rewriteText } = await load(src), file = join(dir, 'full.tsx'), size = 40_900, was = body(size, 'Open') + 'x'.repeat(40_960 - Buffer.byteLength(body(size, 'Open')))
    spawnSync('sh', ['-c', `rm -f ${dir}/*`]); writeFileSync(file, was); spawnSync('sh', ['-c', `cat /dev/zero > ${dir}/fill`])
    const wrote = await rewriteText(file, 'Open', 'Open all day and all night long, every day of the week', place(size), Date.now() + 9000)
    console.log(`FULL ${src} wrote ${wrote}, file ${readFileSync(file, 'utf8') === was ? 'as it was' : 'CHANGED'}`)
  }
} else if (mode === 'locks') {
  const ps = (file: string, share: string, from: number, n: number) => `$f=[IO.File]::Open('${file}','Open','ReadWrite','${share}'); ${n ? `$f.Lock(${from},${n});` : ''} Write-Output up; Start-Sleep 6; $f.Close()`
  for (const [name, share, from, n] of [['nobody else may open it', 'None', 0, 0], ['others may only read', 'Read', 0, 0], ['its start is locked', 'ReadWrite', 0, 10], ['its middle is locked', 'ReadWrite', 100_000, 10], ['past its end is locked', 'ReadWrite', 200_500, 10]] as const) for (const src of folders) {
    const { rewriteText } = await load(src), file = resolve(dir, 'l.tsx'), was = body(200_000, 'Open')
    writeFileSync(file, was); await sleep(50)
    const kid = spawn('powershell', ['-NoProfile', '-Command', ps(file, share, from, n)], { stdio: ['ignore', 'pipe', 'inherit'] })
    await new Promise((done) => kid.stdout.once('data', done)); const t = performance.now()
    const wrote = await rewriteText(file, 'Open', 'X', place(200_000), Date.now() + 9000), ms = Math.round(performance.now() - t)
    await new Promise((done) => kid.once('exit', done)); const now = readFileSync(file, 'utf8')
    console.log(`LOCK ${name} ${src}: wrote ${wrote} in ${ms} ms, file ${now === was ? 'as it was' : now === was.replace('Open', 'X') ? 'written' : `CHANGED (${was.length} -> ${statSync(file).size})`}`)
  }
}
process.exit(0)
