import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// Bun's servers, whose first answer waits for a second request (or 5 s): Gui's own look at the
// home page and the preview's are only both there when neither waits for the other. With `api`,
// what's printed first turns out to be an API, and the web app comes once that has answered. With
// `never`, neither is answered. `quits` answers at once in its first run, and ends in the next one
// without an answer.
const SERVER = `
import { existsSync, writeFileSync } from 'node:fs'
const [, , kind] = process.argv
const last = kind === 'quits' && existsSync('.ran')
if (kind === 'quits') writeFileSync('.ran', '')
const api = kind === 'api'
let asked = 0
let both = () => {}
const together = Promise.race([new Promise((resolve) => { both = resolve }), Bun.sleep(5000)])
const page = (title) =>
  new Response('<!doctype html><title>' + title + '</title><h1>' + title + '</h1>', {
    headers: { 'content-type': 'text/html' },
  })
const first = Bun.serve({
  hostname: 'localhost',
  port: 0,
  async fetch(request) {
    if (new URL(request.url).pathname !== '/') return new Response('', { status: 404 })
    if (kind === 'quits' && !last) return page('First run')
    if (++asked === 2) both()
    if (kind === 'never') console.log('home asked ' + asked)
    if (last) {
      await together
      process.exit(1)
    }
    await (kind === 'never' ? new Promise(() => {}) : together)
    console.log('home asked ' + asked)
    if (!api) return page('Slow home')
    setTimeout(() => {
      const web = Bun.serve({ hostname: 'localhost', port: 0, fetch: () => page('Web app') })
      console.log('Local: ' + web.url)
    }, 200)
    return Response.json({ ok: true })
  },
})
console.log((api ? 'API on ' : 'Local: ') + first.url)
`

/** The project's app made one whose home page takes a while. Write it before the project opens. */
export function slowHome(root: string, kind: 'page' | 'api' | 'never' | 'quits') {
  writeFileSync(join(root, 'server.js'), SERVER)
  const file = join(root, 'package.json')
  const pkg = JSON.parse(readFileSync(file, 'utf8'))
  pkg.scripts.dev = `bun server.js ${kind}`
  writeFileSync(file, JSON.stringify(pkg, null, 2))
}
