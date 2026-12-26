import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join, normalize } from 'node:path'

/**
 * Git remotes on a loopback web address, which Gui asks for new commits by itself. It serves the files of the bare repositories in `folder`, which git can fetch
 * from as they are after `git update-server-info`.
 */
export async function serveRepository(folder: string) {
  let password: string | null = null
  let held: (() => void)[] | null = null
  let asked = 0
  const send = async (
    path: string,
    { authorization }: IncomingHttpHeaders,
    res: ServerResponse,
  ) => {
    if (password !== null && authorization !== `Basic ${btoa(`me:${password}`)}`) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="test"' }).end()
      return
    }
    const file = join(folder, normalize(path))
    const found = await stat(file).catch(() => null)
    if (!found?.isFile()) res.writeHead(404).end()
    else createReadStream(file).pipe(res)
  }
  const server = createServer((req, res) => {
    // The whole address, when git comes to it as a proxy.
    const path = decodeURIComponent(new URL(req.url ?? '/', 'http://127.0.0.1').pathname)
    if (path.endsWith('/info/refs')) asked++
    if (held) held.push(() => void send(path, req.headers, res))
    else void send(path, req.headers, res)
  })
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    /** How often git asked where its branches are, as each command that needs a remote does first */
    asked: () => asked,
    /** Asks for a password from here on, and lets `me` in with this one. */
    lock: (secret = 'unknown') => {
      password = secret
    },
    unlock: () => {
      password = null
    },
    /** Answers nothing until `release`. */
    hold: () => {
      held ??= []
    },
    release: () => {
      const waiting = held ?? []
      held = null
      for (const answer of waiting) answer()
    },
    /** Once a request waits for `release`. */
    waiting: async () => {
      while (!held?.length) await new Promise((later) => setTimeout(later, 10))
    },
    close: () =>
      new Promise<void>((closed) => {
        server.closeAllConnections()
        server.close(() => closed())
      }),
  }
}

export type GitRemote = Awaited<ReturnType<typeof serveRepository>>
