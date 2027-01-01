import { afterAll, expect, mock, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import * as real from '../../src/main/process'
import { remove } from './remove'

// Isolated process, run by tests/install-names.test.ts: Gui's own installs of an agent's CLI and
// of Node.js, for users whose folder has any name. Nothing is made up but the packages: they're
// unpacked by the tar Gui uses, which on Windows can't open a path with letters its code page
// lacks. Elsewhere it can, so there only what it's given tells.

const windows = process.platform === 'win32'
const dir = mkdtempSync(join(tmpdir(), 'gui-install-names-'))
const manifest = join(dir, 'manifest.json')
let data = ''
/** What each program was started with */
const started: string[][] = []
const { execFile } = real
mock.module('../../src/main/process', () => ({
  ...real,
  execFile: ((file, args, options, callback) => {
    started.push([...args])
    return execFile(file, args, options, callback)
  }) as typeof execFile,
}))
mock.module('electron', () => ({
  app: { isPackaged: false, getPath: () => data, getAppPath: () => dir, on: () => undefined },
}))
mock.module('../../src/main/shell-env', () => ({
  getShellEnv: async () => ({ PATH: '' }),
  onShellEnvArrived: () => () => undefined,
  addToPath: async () => undefined,
}))
const { tarPath } = await import('../../src/main/os')

/** An archive of `files`, made in a folder with a plain name */
async function archive(name: string, files: string[], flags: string[]) {
  const from = join(dir, `${name}-files`)
  for (const file of files) {
    mkdirSync(dirname(join(from, file)), { recursive: true })
    writeFileSync(join(from, file), file)
    chmodSync(join(from, file), 0o755)
  }
  const [top] = files[0].split('/')
  await new Promise<void>((resolve, reject) => {
    const args = [...flags, `../${name}`, '-C', '.', top]
    execFile(tarPath(), args, { cwd: from, timeout: 30_000 }, (error) =>
      error ? reject(error) : resolve(),
    )
  })
  return readFile(join(dir, name))
}
const cli = await archive('cli.tgz', ['package/codex.exe'], ['-czf'])
const bins = windows ? ['node.exe', 'npm.cmd', 'npx.cmd'] : ['bin/node', 'bin/npm', 'bin/npx']
const node = await archive(
  windows ? 'node.zip' : 'node.tar.xz',
  bins.map((bin) => `node-v1/${bin}`),
  windows ? ['-a', '-cf'] : ['-cJf'],
)

const server = createServer(({ url }, response) => response.end(url === '/node' ? node : cli))
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
process.env.GUI_AGENT_REGISTRY = origin
process.env.GUI_AGENT_MANIFEST = manifest
afterAll(async () => {
  server.closeAllConnections()
  server.close()
  await remove(dir)
})

// Built into Gui at build time; the manifest above is used in its place.
Object.assign(globalThis, { __GUI_AGENT_BINARIES__: {} })
const { installAgentBinary } = await import('../../src/main/agent-binaries')
const { NODE, folderFor, nodeFolder } = await import('../../src/main/node-paths')
const { nodeRuntime } = await import('../../src/main/node-runtime')
const { unpack } = await import('../../src/main/unpack')

const platform = `${process.platform}-${process.arch}`
const integrity = `sha512-${createHash('sha512').update(cli).digest('base64')}`
const spec = { package: '@openai/codex', version: '9.9.9', integrity, bin: 'codex.exe' }
const versions = { devDir: 'none', cliVersion: '9.9.9', minCliVersion: '1.0.0' }
writeFileSync(manifest, JSON.stringify({ codex: { [platform]: { ...spec, ...versions } } }))
NODE.sha256[platform] = createHash('sha256').update(node).digest('hex')

// No code page has all of these.
const users = ['Müller', 'Łukasz', '山田太郎', 'Иван', '홍길동', '王小明', 'राज', 'mia 😀', '-C']
test.each(users)('Claude Code, Codex and Node.js are installed for the user %s', async (user) => {
  data = join(dir, 'Users', user, 'Gui')
  started.length = 0
  await installAgentBinary('codex', () => undefined, new AbortController().signal)
  const version = join(data, 'agents', 'codex', folderFor('9.9.9'))
  expect(await readFile(join(version, 'package', 'codex.exe'), 'utf8')).toBe('package/codex.exe')

  const { fetch } = globalThis
  globalThis.fetch = Object.assign(() => fetch(`${origin}/node`), fetch)
  await nodeRuntime.install().finally(() => {
    globalThis.fetch = fetch
  })
  expect(nodeRuntime.state).toEqual({ status: 'ready', progress: null, error: null })
  const runtime = join(data, 'runtimes', 'node')
  expect(readdirSync(runtime)).toEqual([nodeFolder])
  for (const bin of bins)
    expect(await readFile(join(runtime, nodeFolder, bin), 'utf8')).toBe(`node-v1/${bin}`)

  // tar, twice: it's never told where it is.
  expect(started).toHaveLength(2)
  for (const arg of started.flat()) expect(arg).not.toContain(dir)
})

test('an archive that can’t be unpacked fails the install', async () => {
  const broken = join(dir, 'broken.tgz')
  writeFileSync(broken, cli.subarray(0, cli.length / 2))
  const to = join(dir, 'broken')
  mkdirSync(to)
  await expect(unpack(broken, to, 'Codex', ['-xzf'])).rejects.toThrow('Couldn’t unpack Codex: ')
})
