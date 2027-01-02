import { writeFileSync, readFileSync } from 'node:fs'; import { readFile } from 'node:fs/promises'; import { Worker } from 'node:worker_threads'
const w = new Worker('const {parentPort:p}=require("worker_threads");p.on("message",(m)=>p.postMessage([m.was.byteLength,m.next.byteLength,Buffer.from(m.next).toString().slice(0,3)]))',{eval:true})
const moved = ({ was, next }) => [was, next].flatMap(({ buffer, byteLength }) => buffer instanceof ArrayBuffer && buffer.byteLength === byteLength ? [buffer] : [])
console.log(process.versions.electron, process.versions.node)
for (const n of [0, 1, 500, 3000, 4095, 4096, 5000, 8192, 9000, 70000, 1990000]) {
  writeFileSync('x.tmp', 'é'.repeat(n / 2)); const was = await readFile('x.tmp'), next = Buffer.from(was.toString() + 'a')
  const input = { file: 'x', was, next }, list = moved(input); const own = structuredClone(input, { transfer: list }); const again = moved(own)
  w.postMessage(own, again); console.log(n, list.length, again.length, JSON.stringify(await new Promise((d) => w.once('message', d))), Buffer.from('still fine').toString())
}
process.exit()
