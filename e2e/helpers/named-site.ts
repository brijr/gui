import { execFileSync } from 'node:child_process'
import { createHash, X509Certificate } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { type IncomingMessage, request, type ServerResponse } from 'node:http'
import { createServer } from 'node:https'
import { type AddressInfo, connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Duplex } from 'node:stream'

/** A certificate made here and kept nowhere: Chromium is told of it by its key's hash. */
export function certificate(names: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'gui-e2e-certificate-'))
  try {
    const [key, cert] = [join(dir, 'key.pem'), join(dir, 'cert.pem')]
    const alternative = `subjectAltName=${names.map((name) => `DNS:${name}`).join(',')}`
    execFileSync(
      'openssl',
      ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-keyout', key].concat([
        '-out',
        cert,
        '-subj',
        `/CN=${names[0]}`,
        '-addext',
        alternative,
      ]),
      { stdio: 'ignore' },
    )
    return { key: readFileSync(key), cert: readFileSync(cert) }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const keyHash = (cert: Buffer) =>
  createHash('sha256')
    .update(new X509Certificate(cert).publicKey.export({ type: 'spki', format: 'der' }))
    .digest('base64')

/** What a name serves: a page of its own, or the server on a port of this computer. */
type Site = { html: string } | { port: number }

/**
 * A proxy such as Laravel Herd's or DDEV's, in front of several projects: one port, https, and
 * the name says whose app it is. Nothing of it touches the system: the names lead here, and the
 * certificate is trusted, only for a Gui launched with its `args`. `address`: where it listens.
 */
export async function namedSites(sites: Record<string, Site>, address = '127.0.0.1') {
  const names = Object.keys(sites)
  const { key, cert } = certificate(names)
  /** Every request, as `name/path` */
  const asked: string[] = []
  /** The connection each of them came on, by number */
  const over: number[] = []
  const connections = new WeakMap<object, number>()
  let connected = 0
  const sockets = new Set<Duplex>()
  const nameOf = (req: IncomingMessage) => (req.headers.host ?? '').replace(/:\d+$/, '')
  const upstream = (req: IncomingMessage, port: number) => ({
    host: 'localhost',
    port,
    method: req.method,
    path: req.url,
    headers: { ...req.headers, host: `localhost:${port}` },
  })
  const answer = (req: IncomingMessage, res: ServerResponse) => {
    const name = nameOf(req)
    asked.push(`${name}${req.url}`)
    over.push(connections.get(req.socket) ?? 0)
    const site = sites[name]
    if (!site) return res.writeHead(404).end()
    if ('html' in site) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      return res.end(`<!doctype html><title>${name}</title>${site.html}`)
    }
    const passed = request(upstream(req, site.port), (from) => {
      res.writeHead(from.statusCode ?? 502, from.headers)
      from.pipe(res)
    })
    passed.on('error', () => res.writeHead(502).end())
    req.pipe(passed)
  }
  const server = createServer({ key, cert }, answer)
  // Open for as long as a browser would use it again.
  server.keepAliveTimeout = 60_000
  server.on('secureConnection', (socket) => connections.set(socket, ++connected))
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  // Hot reload's web socket goes through too.
  server.on('upgrade', (req, socket: Duplex, head) => {
    const site = sites[nameOf(req)]
    if (!site || 'html' in site) return socket.destroy()
    const to = connect(site.port, 'localhost', () => {
      const headers = Object.entries({ ...req.headers, host: `localhost:${site.port}` })
      const lines = headers.map(([name, value]) => `${name}: ${value}`)
      to.write([`GET ${req.url} HTTP/1.1`, ...lines, '', ''].join('\r\n'))
      to.write(head)
      to.pipe(socket).pipe(to)
    })
    sockets.add(to)
    to.on('error', () => socket.destroy())
    socket.on('error', () => to.destroy())
  })
  await new Promise<void>((resolve) => server.listen(0, address, resolve))
  const { port } = server.address() as AddressInfo
  return {
    sites,
    asked,
    over,
    connected: () => connected,
    names,
    address,
    keyHash: keyHash(cert),
    url: (name: string, path = '/') => `https://${name}:${port}${path}`,
    close: () => {
      for (const socket of sockets) socket.destroy()
      return new Promise((resolve) => server.close(resolve))
    },
  }
}

export type NamedSites = Awaited<ReturnType<typeof namedSites>>

/**
 * What a Gui needs to find them: each name leads to where they listen, and `trusted`'s certificate is
 * one the system would trust. `elsewhere`: names that lead to another computer (an address that
 * documentation uses, which nobody has).
 */
export function siteArgs(trusted: NamedSites, others: NamedSites[] = [], elsewhere: string[] = []) {
  const rules = [
    ...[trusted, ...others].flatMap(({ names, address }) =>
      names.map((name) => `MAP ${name} ${address}`),
    ),
    ...elsewhere.map((name) => `MAP ${name} 203.0.113.9`),
  ]
  return [
    `--host-resolver-rules=${rules.join(',')}`,
    `--ignore-certificate-errors-spki-list=${trusted.keyHash}`,
  ]
}
