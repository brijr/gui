// Loaded before Gui: counts lookups in the PATH's folders, on the main thread and off it, and the main thread's longest stop.
const fs = require('node:fs'), path = require('node:path'), P = fs.promises
const dirs = new Set((process.env.GUI_COUNT_PATH ?? '').split(path.delimiter).map((d) => d.toLowerCase().replace(/[\\/]$/, '')).filter(Boolean))
const C = (globalThis.__c = { main: 0, mainMs: 0, pool: 0, list: 0, gaps: [], out: 0 })
const inPath = (p) => typeof p === 'string' && dirs.has(path.dirname(p).toLowerCase().replace(/[\\/]$/, ''))
const real = { existsSync: fs.existsSync, stat: P.stat, access: P.access, readdir: P.readdir }
fs.existsSync = function (p) { if (!inPath(p)) return real.existsSync(p); const t = performance.now(); const r = real.existsSync(p); C.main++; C.mainMs += performance.now() - t; return r }
for (const n of ['stat', 'access']) P[n] = function (p, ...a) { if (inPath(p)) { C.pool++; C.out++; const r = real[n].call(P, p, ...a); const d = () => C.out--; r.then(d, d); return r } return real[n].call(P, p, ...a) }
P.readdir = function (p, ...a) { if (typeof p === 'string' && dirs.has(p.toLowerCase().replace(/[\\/]$/, ''))) C.list++; return real.readdir.call(P, p, ...a) }
require('node:module').syncBuiltinESMExports()
let last = performance.now(); setInterval(() => { const n = performance.now(); if (n - last > 100) C.gaps.push(Math.round(n - last)); last = n }, 20).unref()

// Programs Gui starts: name, first plain word of what it was told, ms after launch, how long it ran.
{ const c = globalThis.__c; c.programs = []; const P = require('node:child_process').ChildProcess.prototype, was = P.spawn, z = performance.now()
  P.spawn = function (o) { const t = performance.now(), args = (o.args ?? []).slice(1).filter((x) => /^[\w-]{1,20}$/.test(x)).slice(0, 2).join('_'), row = [String(o.file).split(/[\\/]/).pop() + ':' + args, Math.round(t - z)]; c.programs.push(row); const r = was.call(this, o); this.once('exit', () => { row[2] = Math.round(performance.now() - t) }); return r } }
