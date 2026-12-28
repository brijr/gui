import { afterAll, beforeEach, expect, mock, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { tarPath } from '../../src/main/os'
import { execFileSync } from '../../src/main/process'

// Isolated process, run by tests/install-proxy.test.ts: Gui's own installs of an agent's CLI and
// of Node.js where only the system's proxy gets out. Electron's `net` is a stand-in that asks a
// proxy here; Node's `fetch` doesn't know of it, and gets nowhere.

const dir = mkdtempSync(join(tmpdir(), 'gui-install-proxy-'))
const data = join(dir, 'data')
const REGISTRY = 'https://registry.example.com'
mkdirSync(join(dir, 'package'))
writeFileSync(join(dir, 'package', 'codex'), 'the CLI', { mode: 0o755 })
execFileSync(tarPath(), ['-czf', 'cli.tgz', 'package'], { cwd: dir, timeout: 30_000 })
const cli = readFileSync(join(dir, 'cli.tgz'))

/** What the proxy was asked for */
const asked: string[] = []
const proxy = createServer(({ url = '' }, response) => {
  asked.push(url)
  if (url.startsWith(REGISTRY)) response.end(cli)
  else response.writeHead(503).end()
})
await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
const { port } = proxy.address() as AddressInfo
afterAll(() => {
  proxy.closeAllConnections()
  proxy.close()
  rmSync(dir, { recursive: true, force: true })
})

class Request extends EventEmitter {
  private readonly headers: Record<string, string> = {}
  constructor(private readonly url: string) {
    super()
  }
  setHeader(name: string, value: string) {
    this.headers[name] = value
  }
  abort() {}
  end() {
    const { headers, url: path } = this
    httpRequest({ host: '127.0.0.1', port, path, headers }, (answer) =>
      this.emit('response', answer),
    )
      .on('error', (error) => this.emit('error', error))
      .end()
  }
}
/** What each request was made with, its address aside */
const made: object[] = []
mock.module('electron', () => ({
  app: { isPackaged: false, getPath: () => data, getAppPath: () => dir, on: () => undefined },
  net: {
    request: ({ url, ...options }: { url: string }) => {
      made.push(options)
      return new Request(url)
    },
  },
  session: { fromPartition: (...given: unknown[]) => given },
}))
mock.module('../../src/main/shell-env', () => ({
  getShellEnv: async () => ({ PATH: '' }),
  onShellEnvArrived: () => () => undefined,
  addToPath: async () => undefined,
}))
/** What Node's `fetch` was asked for */
const directly: string[] = []
let blocked = true
globalThis.fetch = Object.assign(async (url: unknown) => {
  directly.push(String(url))
  if (blocked) throw new TypeError('fetch failed')
  return new Response(cli)
}, globalThis.fetch)

const platform = `${process.platform}-${process.arch}`
const manifest = join(dir, 'manifest.json')
const integrity = `sha512-${createHash('sha512').update(cli).digest('base64')}`
const spec = { package: '@openai/codex', version: '9.9.9', integrity, bin: 'codex' }
const versions = { devDir: 'none', cliVersion: '9.9.9', minCliVersion: '1.0.0' }
writeFileSync(manifest, JSON.stringify({ codex: { [platform]: { ...spec, ...versions } } }))
process.env.GUI_AGENT_REGISTRY = REGISTRY
process.env.GUI_AGENT_MANIFEST = manifest
// Built into Gui at build time; the manifest above is used in its place.
Object.assign(globalThis, { __GUI_AGENT_BINARIES__: {} })
const { installAgentBinary } = await import('../../src/main/agent-binaries')
const { folderFor } = await import('../../src/main/node-paths')
const { nodeRuntime } = await import('../../src/main/node-runtime')

beforeEach(() => {
  for (const list of [asked, made, directly]) list.length = 0
  blocked = true
  rmSync(join(data, 'agents'), { recursive: true, force: true })
})
const installed = join(data, 'agents', 'codex', folderFor('9.9.9'), 'package', 'codex')
const file = `${REGISTRY}/@openai/codex/-/codex-9.9.9.tgz`

test('the system’s proxy hears of nothing where an agent’s CLI comes without it', async () => {
  blocked = false
  await installAgentBinary('codex', () => undefined, new AbortController().signal)
  expect(readFileSync(installed, 'utf8')).toBe('the CLI')
  expect(directly).toEqual([file])
  expect([...asked, ...made]).toEqual([])
})

test('an agent’s CLI comes through the system’s proxy, and nothing of it is kept elsewhere', async () => {
  await installAgentBinary('codex', () => undefined, new AbortController().signal)
  expect(readFileSync(installed, 'utf8')).toBe('the CLI')
  expect(directly).toEqual([file])
  expect(asked).toEqual([file])
  // No cookies or passwords, and a session in memory (`persist:` would keep it) without a cache.
  const keepsNothing = { credentials: 'omit', cache: 'no-store' }
  const session = ['downloads', { cache: false }]
  expect(made).toEqual([{ redirect: 'manual', ...keepsNothing, session }])
})

test('Node.js is asked for directly, then through the system’s proxy', async () => {
  await nodeRuntime.install()
  expect(asked).toHaveLength(1)
  expect(asked[0]).toStartWith('https://nodejs.org/dist/')
  expect(directly).toEqual(asked)
  // What the proxy said, not that the other way got no answer.
  expect(nodeRuntime.state.error).toBe('Couldn’t download Node.js (503).')
})
