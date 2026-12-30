import { createReadStream, type Stats } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { parseRange } from './byte-range'
import { SiteWatch, savedAs } from './site-watch'

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.pdf': 'application/pdf',
  '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm',
}

/**
 * Tells the page, and so Gui, which file of the project it is, as saved when, and the `folder`
 * its addresses start in when that isn't the project's own (read by served-text.ts).
 */
function servedAs(folder: string, file: string, info: Stats) {
  const name = encodeURIComponent(folder ? `${folder}/${file}` : file)
  const start = folder && ` ${encodeURIComponent(folder)}`
  return { 'Server-Timing': `gui;desc="${name} ${savedAs(info)}${start}"` }
}

export interface StaticServerOptions {
  /** Called (debounced) when a visible file in the project changes. */
  onChange?: () => void
  /** Debounce window for `onChange` in milliseconds. */
  debounceMs?: number
  /** The page at the root's own address while there's no index.html there. */
  page?: string
  /** The project, when the served root is a folder in it (`public`). */
  project?: string
}

type StaticReply =
  | {
      kind: 'simple'
      status: number
      headers: Record<string, string | number>
      body?: string
    }
  | {
      kind: 'file'
      path: string
      info: Stats
      type: string
      rangeHeader: string | null
      /** A page's: which file it is, for the edits made in it (served-text.ts) */
      page: Record<string, string>
    }

const textReply = (
  status: number,
  body: string,
  extra: Record<string, string | number> = {},
): StaticReply => ({
  kind: 'simple',
  status,
  headers: {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extra,
  },
  body,
})

function hasHiddenOrTraversalSegment(segments: string[]): boolean {
  return segments.some((part) => part === '..' || part.startsWith('.'))
}

function isAllowedHost(host: string | undefined, port: number): boolean {
  if (!host) return false
  const lower = host.toLowerCase()
  return lower === `127.0.0.1:${port}` || lower === `localhost:${port}`
}

/**
 * Resolves `candidate` through symlinks and verifies it stays inside `rootReal` without
 * passing through any hidden file or folder (`.git`, `.env`, etc.). Returns the real file
 * path and its stats when it's a regular file, or null otherwise.
 */
function withinRoot(rootReal: string, candidate: string) {
  const prefix = rootReal.endsWith(sep) ? rootReal : rootReal + sep
  return candidate === rootReal || candidate.startsWith(prefix)
}

async function resolveContainedFile(
  rootReal: string,
  candidate: string,
): Promise<{ path: string; info: Stats } | null> {
  const real = await realpath(candidate).catch(() => null)
  if (!real || !withinRoot(rootReal, real)) return null
  const rel = relative(rootReal, real)
  if (!rel || isAbsolute(rel) || rel.startsWith('..')) return null
  if (rel.split(sep).some((part) => part.startsWith('.'))) return null
  const info = await stat(real).catch(() => null)
  return info?.isFile() ? { path: real, info } : null
}

/**
 * Small loopback HTTP server for plain static HTML projects (an `index.html` at the root
 * with no `package.json` dev script). Streams contained non-hidden files with byte-range
 * support and watches for edits so Gui can refresh the preview.
 */
export class StaticServer {
  readonly port: number
  readonly url: string
  private readonly watch: SiteWatch | null
  private readonly page: string | null
  private closing: Promise<void> | null = null

  private constructor(
    private readonly rootReal: string,
    /** Where that is in the project, as `/` paths; empty for the project itself */
    private readonly folder: string,
    private readonly server: Server,
    port: number,
    options: StaticServerOptions,
  ) {
    this.port = port
    this.url = `http://127.0.0.1:${port}/`
    this.page = options.page ?? null
    this.watch = options.onChange
      ? new SiteWatch(rootReal, options.onChange, options.debounceMs)
      : null
  }

  static async start(root: string, options: StaticServerOptions = {}): Promise<StaticServer> {
    const rootReal = await realpath(root)
    const project = options.project ? await realpath(options.project) : rootReal
    const folder = relative(project, rootReal).split(sep).join('/')
    let instance: StaticServer | null = null
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      if (!instance) {
        res.writeHead(503)
        res.end()
        return
      }
      void instance.handle(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(500)
        if (!res.writableEnded) res.end()
      })
    })
    await new Promise<void>((done, fail) => {
      server.once('error', fail)
      server.listen(0, '127.0.0.1', () => done())
    })
    const { port } = server.address() as AddressInfo
    instance = new StaticServer(rootReal, folder, server, port, options)
    return instance
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? 'GET'
    const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range : null
    const reply = await this.resolveReply(req.url ?? '/', method, req.headers.host, rangeHeader)
    if (reply.kind === 'simple') {
      res.writeHead(reply.status, reply.headers)
      res.end(method === 'HEAD' ? undefined : reply.body)
      return
    }

    const { path, info, type, page } = reply
    const { size } = info
    const baseHeaders: Record<string, string | number> = {
      'Content-Type': type,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Accept-Ranges': 'bytes',
      ...page,
    }
    const range = parseRange(reply.rangeHeader, size)
    if (range === 'unsatisfiable') {
      res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${size}` })
      res.end()
      return
    }
    const { start, end } = range ?? { start: 0, end: size - 1 }
    const length = Math.max(0, end - start + 1)
    const headers: Record<string, string | number> = {
      ...baseHeaders,
      'Content-Length': length,
      ...(range ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}),
    }
    res.writeHead(range ? 206 : 200, headers)
    if (method === 'HEAD' || length === 0) {
      res.end()
      return
    }
    const name = relative(this.rootReal, path)
    this.watch?.serves(name, info)
    const stream = createReadStream(path, { start, end })
    res.on('close', () => stream.destroy())
    stream.on('error', () => {
      this.watch?.failed(name)
      if (!res.writableEnded) res.destroy()
    })
    stream.pipe(res)
  }

  private async resolveReply(
    rawUrl: string,
    method: string,
    host: string | undefined,
    rangeHeader: string | null,
  ): Promise<StaticReply> {
    if (method !== 'GET' && method !== 'HEAD') {
      return textReply(405, 'Method not allowed', { Allow: 'GET, HEAD' })
    }
    if (!isAllowedHost(host, this.port)) {
      return textReply(403, 'Forbidden')
    }
    const queryIndex = rawUrl.indexOf('?')
    const hashIndex = rawUrl.indexOf('#')
    const pathEnd = Math.min(
      queryIndex === -1 ? rawUrl.length : queryIndex,
      hashIndex === -1 ? rawUrl.length : hashIndex,
    )
    const rawPath = rawUrl.slice(0, pathEnd) || '/'
    const query =
      queryIndex !== -1 && (hashIndex === -1 || queryIndex < hashIndex)
        ? rawUrl.slice(queryIndex, hashIndex === -1 ? rawUrl.length : hashIndex)
        : ''

    let decoded: string
    try {
      decoded = decodeURIComponent(rawPath)
    } catch {
      return textReply(400, 'Bad request')
    }
    if (decoded.includes('\0')) return textReply(400, 'Bad request')

    const segments = decoded.split(/[/\\]/).filter(Boolean)
    if (hasHiddenOrTraversalSegment(segments)) return textReply(404, 'Not found')

    const target = resolve(this.rootReal, ...segments)
    if (!withinRoot(this.rootReal, target)) {
      return textReply(404, 'Not found')
    }

    const realTarget = await realpath(target).catch(() => null)
    if (!realTarget || !withinRoot(this.rootReal, realTarget)) {
      return textReply(404, 'Not found')
    }
    const relTarget = relative(this.rootReal, realTarget)
    if (
      relTarget &&
      (isAbsolute(relTarget) ||
        relTarget.startsWith('..') ||
        relTarget.split(sep).some((part) => part.startsWith('.')))
    ) {
      return textReply(404, 'Not found')
    }

    const info = await stat(realTarget).catch(() => null)
    if (!info) return textReply(404, 'Not found')

    let file: { path: string; info: Stats } | null = null
    if (info.isDirectory()) {
      const find = (name: string) => resolveContainedFile(this.rootReal, join(realTarget, name))
      const own = realTarget === this.rootReal ? this.page : null
      const indexFile = (await find('index.html')) ?? (own && (await find(own)))
      if (!indexFile) return textReply(404, 'Not found')
      if (!rawPath.endsWith('/')) {
        const location = segments.length
          ? `/${segments.map(encodeURIComponent).join('/')}/${query}`
          : `/${query}`
        return {
          kind: 'simple',
          status: 301,
          headers: {
            Location: location,
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          },
          body: '',
        }
      }
      file = indexFile
    } else if (info.isFile()) {
      file = await resolveContainedFile(this.rootReal, realTarget)
    }
    if (!file) return textReply(404, 'Not found')

    const type = CONTENT_TYPES[extname(file.path).toLowerCase()] ?? 'application/octet-stream'
    const name = relative(this.rootReal, file.path).split(sep).join('/')
    const page = type.startsWith('text/html') ? servedAs(this.folder, name, file.info) : {}
    return { kind: 'file', path: file.path, info: file.info, type, rangeHeader, page }
  }

  close(): Promise<void> {
    if (this.closing) return this.closing
    this.watch?.close()
    this.closing = new Promise<void>((resolveClose) => {
      this.server.close(() => resolveClose())
      this.server.closeAllConnections?.()
    })
    return this.closing
  }
}
