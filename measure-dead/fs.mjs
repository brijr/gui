// How long one lookup in a folder that doesn't answer takes here. node fs.mjs <label> <dir>
import { existsSync, promises } from 'node:fs'; import { join } from 'node:path'
const [label, dir] = process.argv.slice(2), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), out = (o) => console.log('FS ' + JSON.stringify({ label, ...o }))
const one = (name) => { const t = performance.now(); const there = existsSync(join(dir, name)); return [Math.round(performance.now() - t), there] }
out({ step: 'existsSync, four in a row', ms: ['adb.exe', 'emulator.exe', 'adb.exe', 'git.exe'].map((n) => one(n)[0]) })
await sleep(15000); out({ step: 'existsSync after 15 s', ms: [one('adb.exe')[0], one('emulator.exe')[0]] })
await sleep(45000); { const t = performance.now(), done = []; let other = null; const all = Array.from({ length: 20 }, (_, i) => promises.stat(join(dir, `a${i}.exe`)).catch((e) => e.code).then((c) => done.push([Math.round(performance.now() - t), c]))); await sleep(50); const u = performance.now(); await promises.stat(process.execPath); other = Math.round(performance.now() - u); await Promise.all(all); out({ step: '20 stats at once, a minute later', first: done[0], last: done.at(-1), 'a healthy file waits': other }) }
