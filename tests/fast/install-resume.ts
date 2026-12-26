import { afterAll, beforeEach, expect, mock, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Isolated process, run by tests/install-resume.test.ts with `bun test`: Gui's own installs of
// an agent's CLI and of Node.js, from a server here in the place of npm and nodejs.org, over a
// connection that breaks partway.

const dir = mkdtempSync(join(tmpdir(), 'gui-install-resume-'))
const data = join(dir, 'data')
const manifest = join(dir, 'manifest.json')
mock.module('electron', () => ({
  app: { isPackaged: false, getPath: () => data, getAppPath: () => dir, on: () => undefined },
}))
mock.module('../../src/main/shell-env', () => ({
  getShellEnv: async () => ({ PATH: '' }),
  onShellEnvArrived: () => () => undefined,
  addToPath: async () => undefined,
}))

/** `files`, as an archive, of noise so that it's no smaller than they are */
function archive(name: string, files: string[], top: string, flag: string) {
  const from = join(dir, name)
  for (const file of files) {
    mkdirSync(join(from, file, '..'), { recursive: true })
    writeFileSync(join(from, file), randomBytes(100_000))
    chmodSync(join(from, file), 0o755)
  }
  execFileSync('/usr/bin/tar', [flag, `${from}.tar`, '-C', from, top])
  return readFileSync(`${from}.tar`)
}
const cli = archive('cli', ['package/codex', 'package/more'], 'package', '-czf')
const node = archive('node', ['v1/bin/node', 'v1/bin/npm', 'v1/bin/npx'], 'v1', '-cJf')

/** What the server has: the first time it's asked, the connection breaks a third of the way. */
let served = cli
/** The range each request asked for */
const asked: (string | null)[] = []
const server = createServer(({ headers: { range } }, response) => {
  asked.push(range ?? null)
  const size = served.length
  const from = Number(range?.match(/^bytes=(\d+)-$/)?.[1] ?? 0)
  response.writeHead(from ? 206 : 200, {
    'accept-ranges': 'bytes',
    'content-length': size - from,
    ...(from ? { 'content-range': `bytes ${from}-${size - 1}/${size}` } : {}),
  })
  if (from) return void response.end(served.subarray(from))
  response.write(served.subarray(0, Math.floor(size / 3)))
  setTimeout(() => response.destroy(), 50)
})
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
process.env.GUI_AGENT_REGISTRY = origin
process.env.GUI_AGENT_MANIFEST = manifest
afterAll(() => {
  server.closeAllConnections()
  server.close()
  rmSync(dir, { recursive: true, force: true })
})

// Built into Gui at build time; the manifest above is used in its place.
Object.assign(globalThis, { __GUI_AGENT_BINARIES__: {} })
const { installAgentBinary } = await import('../../src/main/agent-binaries')
const { NODE, folderFor, nodeFolder } = await import('../../src/main/node-paths')
const { nodeRuntime } = await import('../../src/main/node-runtime')

const platform = `${process.platform}-${process.arch}`
const twoParts = () => [null, `bytes=${Math.floor(served.length / 3)}-`]
const agents = join(data, 'agents', 'codex')
const installCodex = () =>
  installAgentBinary('codex', () => undefined, new AbortController().signal)

beforeEach(() => {
  asked.length = 0
  const integrity = `sha512-${createHash('sha512').update(cli).digest('base64')}`
  const spec = { package: '@openai/codex', version: '9.9.9', integrity, bin: 'codex' }
  const versions = { devDir: 'none', cliVersion: '9.9.9', minCliVersion: '1.0.0' }
  writeFileSync(manifest, JSON.stringify({ codex: { [platform]: { ...spec, ...versions } } }))
})

test('an agent’s CLI that isn’t what Gui pins is refused, and nothing of it is kept', async () => {
  served = Buffer.from(cli)
  served[served.length - 1] ^= 1
  await expect(installCodex()).rejects.toThrow('expected checksum')
  expect(asked).toEqual(twoParts())
  expect(readdirSync(agents)).toEqual([])
})

test('an agent’s CLI is installed in one go', async () => {
  served = cli
  await installCodex()
  expect(asked).toEqual(twoParts())
  expect(readdirSync(agents)).toEqual([folderFor('9.9.9')])
  const installed = readFileSync(join(agents, folderFor('9.9.9'), 'package', 'codex'))
  expect(installed).toEqual(readFileSync(join(dir, 'cli', 'package', 'codex')))
})

test('Node.js is installed in one go', async () => {
  served = node
  NODE.sha256[platform] = createHash('sha256').update(node).digest('hex')
  const real = globalThis.fetch
  globalThis.fetch = Object.assign(
    (_url: unknown, options?: RequestInit) => real(`${origin}/node`, options),
    real,
  )
  try {
    await nodeRuntime.install()
  } finally {
    globalThis.fetch = real
  }
  expect(nodeRuntime.state).toEqual({ status: 'ready', progress: null, error: null })
  expect(asked).toEqual(twoParts())
  expect(readdirSync(join(data, 'runtimes', 'node'))).toEqual([nodeFolder])
})
