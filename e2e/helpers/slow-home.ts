import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// Bun's servers, whose first answer waits for a second request (or a while): Gui's own look at the
// home page and the preview's are only both there when neither waits for the other. With `api`,
// what's printed first turns out to be an API, and the web app comes once that has answered. With
// `never`, neither is answered. `error` answers both with an error, once Gui's look has given up.
// The others answer at once in their first run. In the next one, at the same address, `page` waits
// less long than Gui's look does before it opens an address that hasn't answered, `quits` ends
// without an answer, `wrong` prints an API's address first, which hangs up on the preview, and
// `worker` answers the page a moment after Gui's look, through the service worker its first run
// left.
const SERVER = `
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
const [, , kind] = process.argv
const again = ['page', 'quits', 'wrong', 'worker'].includes(kind)
const last = again && existsSync('.port')
const port = last ? Number(readFileSync('.port', 'utf8')) : 0
const api = kind === 'api'
let asked = 0
let both = () => {}
const together = Promise.race([new Promise((resolve) => { both = resolve }), Bun.sleep(kind === 'page' ? 2000 : 5000)])
const page = (title) =>
  new Response('<!doctype html><title>' + title + '</title><h1>' + title + '</h1>', {
    headers: { 'content-type': 'text/html' },
  })
const WORKER =
  'oninstall = () => skipWaiting(); onactivate = (e) => e.waitUntil(clients.claim());' +
  'onfetch = (e) => { if (e.request.method === "GET") e.respondWith(fetch(e.request)) }'
const form = (title) =>
  page(title + '<form method="post"><button>Save</button></form><script>' +
    'navigator.serviceWorker.register("/worker.js")</script>')
const first = Bun.serve({
  hostname: 'localhost',
  port: last && kind === 'wrong' ? 0 : port,
  idleTimeout: 60,
  async fetch(request) {
    const { pathname } = new URL(request.url)
    if (pathname === '/worker.js')
      return new Response(WORKER, { headers: { 'content-type': 'text/javascript' } })
    if (pathname !== '/') return new Response('', { status: 404 })
    if (request.method === 'POST') return new Response('<h1>Name taken</h1>', {
      status: 422,
      headers: { 'content-type': 'text/html' },
    })
    if (again && !last) return kind === 'worker' ? form('First run') : page('First run')
    if (++asked === 2) both()
    if (kind === 'never') console.log('home asked ' + asked)
    if (last) await together
    if (last && kind === 'quits') process.exit(1)
    if (kind === 'error') {
      await Bun.sleep(5000)
      console.log('home asked ' + asked)
      return new Response('<h1>Broken</h1>', {
        status: 500,
        headers: { 'content-type': 'text/html' },
      })
    }
    await (kind === 'never' ? new Promise(() => {}) : together)
    console.log('home asked ' + asked)
    if (kind === 'worker') {
      if (request.headers.has('user-agent')) await Bun.sleep(300)
      return form('Second run')
    }
    if (!api) return page('Slow home')
    setTimeout(() => {
      const web = Bun.serve({ hostname: 'localhost', port: 0, fetch: () => page('Web app') })
      console.log('Local: ' + web.url)
    }, 200)
    return Response.json({ ok: true })
  },
})
if (again && !last) writeFileSync('.port', String(first.port))
if (last && kind === 'wrong') {
  const answer = (socket) => {
    socket.end('HTTP/1.1 200 OK\\r\\ncontent-type: application/json\\r\\ncontent-length: 2\\r\\n\\r\\n{}')
    const web = Bun.serve({ hostname: 'localhost', port, fetch: () => page('Web app') })
    console.log('Local: ' + web.url)
  }
  const wrong = Bun.listen({
    hostname: 'localhost',
    port: 0,
    socket: {
      data(socket, bytes) {
        if (/user-agent/i.test(bytes.toString())) socket.end()
        else setTimeout(answer, 1000, socket)
      },
    },
  })
  console.log('API on http://localhost:' + wrong.port + '/')
} else console.log((api ? 'API on ' : 'Local: ') + first.url)
`

/** The project's app made one whose home page takes a while. Write it before the project opens. */
export function slowHome(
  root: string,
  kind: 'page' | 'api' | 'never' | 'error' | 'quits' | 'wrong' | 'worker',
) {
  writeFileSync(join(root, 'server.js'), SERVER)
  const file = join(root, 'package.json')
  const pkg = JSON.parse(readFileSync(file, 'utf8'))
  pkg.scripts.dev = `bun server.js ${kind}`
  writeFileSync(file, JSON.stringify(pkg, null, 2))
}
