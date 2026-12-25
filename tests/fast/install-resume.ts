import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

// Isolated process, run by tests/install-resume.test.ts with `bun test`: Gui's own installs of
// an agent's CLI and of Node.js, from a server here in the place of npm and nodejs.org. A run
// keeps the first stubs it loads.
//
// Each try used to start from nothing: on a connection that breaks now and then, a 142 MB
// download never got to its end.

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

/** What the server has */
let served = cli
/** Answers in the server's place */
let serve: ((response: ServerResponse) => unknown) | null = null
/** The range each request asked for */
const asked: (string | null)[] = []
const server = createServer((request, response) => {
  const { range } = request.headers
  asked.push(range ?? null)
  if (serve) return void serve(response)
  const from = Number(range?.match(/^bytes=(\d+)-$/)?.[1] ?? 0)
  if (from && from >= served.length) return void response.writeHead(416).end()
  const size = served.length
  if (from) response.writeHead(206, { 'content-range': `bytes ${from}-${size - 1}/${size}` })
  response.end(served.subarray(from))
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
const { NODE } = await import('../../src/main/node-paths')
const { nodeRuntime } = await import('../../src/main/node-runtime')

const platform = `${process.platform}-${process.arch}`
/** The CLI Gui pins, by its version and what its archive is */
function pin(version: string, bytes: Buffer) {
  const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`
  const spec = { package: '@openai/codex', version, integrity, bin: 'codex' }
  const versions = { devDir: 'none', cliVersion: '9.9.9', minCliVersion: '1.0.0' }
  writeFileSync(manifest, JSON.stringify({ codex: { [platform]: { ...spec, ...versions } } }))
}

beforeEach(() => {
  rmSync(data, { recursive: true, force: true })
  asked.length = 0
  serve = null
})

/** A third of it, then the connection is lost. */
const lose = (response: ServerResponse) => {
  response.setHeader('content-length', served.length)
  response.write(served.subarray(0, served.length / 3), () =>
    setTimeout(() => response.destroy(), 50),
  )
}

describe('an agent’s CLI', () => {
  const root = join(data, 'agents', 'codex')
  const part = join(root, `.download-9.9.9-${platform}.tgz`)
  const install = ({ signal } = new AbortController()) =>
    installAgentBinary('codex', () => undefined, signal)
  const installed = () => {
    expect(readdirSync(root)).toEqual(['9.9.9'])
    const path = join(root, '9.9.9', 'package', 'codex')
    expect(readFileSync(path)).toEqual(readFileSync(join(dir, 'cli', 'package', 'codex')))
  }
  beforeEach(() => {
    served = cli
    pin('9.9.9', cli)
  })

  test('is asked for once, whole, when nothing goes wrong', async () => {
    await install()
    installed()
    expect(asked).toEqual([null])
  })

  test('goes on from where the connection was lost, twice', async () => {
    serve = lose
    await expect(install()).rejects.toThrow()
    const first = statSync(part).size
    expect(first).toBeGreaterThan(0)
    serve = (response) => {
      const some = cli.subarray(first, first + 1000)
      response.writeHead(206, {
        'content-range': `bytes ${first}-${cli.length - 1}/${cli.length}`,
        'content-length': cli.length - first,
      })
      response.write(some, () => setTimeout(() => response.destroy(), 50))
    }
    await expect(install()).rejects.toThrow()
    const second = statSync(part).size
    expect(second).toBeGreaterThan(first)
    serve = null
    await install()
    installed()
    expect(asked).toEqual([null, `bytes=${first}-`, `bytes=${second}-`])
  })

  test('goes on from where Gui quit', async () => {
    serve = (response) => response.write(cli.subarray(0, 50_000))
    const quitting = new AbortController()
    const first = install(quitting).catch((error: unknown) => error)
    while (!statSync(part, { throwIfNoEntry: false })?.size) await sleep(5)
    quitting.abort()
    expect(await first).toHaveProperty('name', 'AbortError')
    const { size } = statSync(part)
    serve = null
    await install()
    installed()
    expect(asked).toEqual([null, `bytes=${size}-`])
  })

  test('what’s left of other versions, and of unpacking, goes', async () => {
    mkdirSync(join(root, '.unpack-abc', 'package'), { recursive: true })
    const old = [`.download-9.9.8-${platform}.tgz`, '.download-0123456789ab.tgz']
    for (const name of old) writeFileSync(join(root, name), 'old')
    writeFileSync(part, cli.subarray(0, 1000))
    serve = lose
    await expect(install()).rejects.toThrow()
    expect(readdirSync(root)).toEqual([`.download-9.9.9-${platform}.tgz`])
  })

  test('is had whole when what’s left of it is damaged, or is all of it', async () => {
    for (const left of [Buffer.alloc(1000), cli, Buffer.concat([cli, cli])]) {
      rmSync(root, { recursive: true, force: true })
      mkdirSync(root, { recursive: true })
      writeFileSync(part, left)
      asked.length = 0
      await install()
      installed()
      expect(asked).toEqual([`bytes=${left.length}-`, null])
    }
  })

  test('that isn’t what Gui pins, or can’t be unpacked, leaves nothing', async () => {
    served = Buffer.from('not the CLI')
    await expect(install()).rejects.toThrow('expected checksum')
    expect(readdirSync(root)).toEqual([])
    pin('9.9.9', served)
    await expect(install()).rejects.toThrow('Couldn’t unpack')
    expect(readdirSync(root)).toEqual([])
  })
})

test('Node.js goes on from where the connection was lost', async () => {
  served = node
  NODE.sha256[platform] = createHash('sha256').update(node).digest('hex')
  const real = globalThis.fetch
  globalThis.fetch = Object.assign(
    (_url: unknown, options?: RequestInit) => real(`${origin}/node`, options),
    real,
  )
  try {
    const root = join(data, 'runtimes', 'node')
    mkdirSync(root, { recursive: true })
    writeFileSync(join(root, '.download-node-v1.0.0-old.tar.xz'), 'old')
    serve = lose
    await nodeRuntime.install()
    expect(nodeRuntime.state.status).toBe('failed')
    const left = readdirSync(root)
    expect(left).toEqual([`.download-node-v${NODE.version}-${platform}.tar.xz`])
    const { size } = statSync(join(root, left[0] ?? ''))
    expect(size).toBeGreaterThan(0)
    serve = null
    await nodeRuntime.install()
    expect(nodeRuntime.state).toEqual({ status: 'ready', progress: null, error: null })
    expect(asked).toEqual([null, `bytes=${size}-`])
    expect(readdirSync(root)).toEqual([NODE.version])
  } finally {
    globalThis.fetch = real
  }
})
