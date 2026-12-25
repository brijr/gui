import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** What the app's own server does once it goes away, in ms: then it answers again. */
export interface Away {
  /** Its port closed: nothing listens there */
  closed?: number
  /** Then it accepts each connection and hangs up without an answer */
  hangUp?: number
}

interface RestartingApp extends Away {
  /** It takes the preview's requests and never answers them, as a slow first compile does. */
  holds?: boolean
  /** A script of its own draws its page: it goes away as the preview asks for that instead. */
  scripted?: boolean
}

// Bun's server, which says where it is as dev servers do. When the command says so, it goes
// away with the preview's first request unanswered, as a dev server restarting just then does:
// Gui's own look at it, which comes first, is answered (and isn't a browser's). It goes away
// again whenever /away?closed=…&hangup=… asks. Its page counts the pages it answered.
const SERVER = `
const [closed = 0, hangUp = 0, holds = 0, scripted = 0] = process.argv.slice(2).map(Number)
let answered = 0
let leaving = closed > 0 || hangUp > 0
let server = null
const away = (closedMs, hangUpMs) => {
  const { port } = server
  // No new connections at once; a moment later the open ones go too, unanswered.
  server.stop()
  setTimeout(() => server.stop(true), 50)
  setTimeout(() => {
    const hanging = hangUpMs > 0
      ? Bun.listen({ hostname: 'localhost', port, socket: { data: (socket) => socket.end() } })
      : null
    setTimeout(() => {
      hanging?.stop(true)
      serve(port)
    }, hangUpMs)
  }, closedMs)
}
const serve = (port) => {
  server = Bun.serve({
    hostname: 'localhost',
    port,
    fetch(request) {
      const { pathname, searchParams } = new URL(request.url)
      if (pathname === '/away') {
        away(Number(searchParams.get('closed') ?? 0), Number(searchParams.get('hangup') ?? 0))
        return new Response('away')
      }
      const browser = request.headers.get('user-agent')?.includes('Chrome/')
      if (holds && browser) return new Promise(() => {})
      const script = pathname === '/page.js'
      if (leaving && browser && script === Boolean(scripted)) {
        leaving = false
        away(closed, hangUp)
        return new Promise(() => {})
      }
      if (script)
        return new Response('document.body.innerHTML = "<h1>Page ' + answered + '</h1>"', {
          headers: { 'content-type': 'text/javascript' },
        })
      answered++
      const body = scripted
        ? '<body><script type="module" src="/page.js"></script></body>'
        : '<h1>Page ' + answered + '</h1>'
      return new Response('<!doctype html><title>Restarting app</title>' + body, {
        headers: { 'content-type': 'text/html' },
      })
    },
  })
}
serve(0)
console.log('Local: ' + server.url)
`

/**
 * The project's app made a server of its own that goes away as a dev server restarting does
 * (Vite reloading its config, `node --watch` after an edit), for as long as `away` says, just
 * as the preview first loads its page. Write it before the project opens.
 */
export function restartingApp(
  root: string,
  { closed = 0, hangUp = 0, holds = false, scripted = false }: RestartingApp = {},
) {
  writeFileSync(join(root, 'server.js'), SERVER)
  const file = join(root, 'package.json')
  const pkg = JSON.parse(readFileSync(file, 'utf8'))
  pkg.scripts.dev = `bun server.js ${closed} ${hangUp} ${holds ? 1 : 0} ${scripted ? 1 : 0}`
  writeFileSync(file, JSON.stringify(pkg, null, 2))
}

/** Sends the running app at `url` away now, for as long as `away` says. */
export async function sendAway(url: string, { closed = 0, hangUp = 0 }: Away) {
  const response = await fetch(new URL(`/away?closed=${closed}&hangup=${hangUp}`, url))
  await response.text()
}
