import { afterAll, beforeEach, expect, mock, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { agentBinaries } from '../../scripts/agent-binaries'
import * as platform from '../../src/shared/platform'

// Isolated process, run by tests/npm-launcher.test.ts: which Claude Code Gui takes on Windows
// when some are programs and some only have npm's launcher on the PATH. Gui is told it's on
// Windows; the programs are scripts that print a version, so real Windows can't run this.

const dir = mkdtempSync(join(tmpdir(), 'gui-launcher-pick-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

let path = ''
mock.module('../../src/shared/platform', () => ({ ...platform, IS_WINDOWS: true }))
mock.module('electron', () => ({
  app: { isPackaged: true, getPath: () => dir, getAppPath: () => dir, on: () => undefined },
}))
mock.module('../../src/main/shell-env', () => ({
  getShellEnv: async () => ({ PATH: path, HOME: dir }),
}))
// What Windows does with a file that's named .exe and isn't a program: it throws at once.
const real = { ...(await import('../../src/main/process')) }
mock.module('../../src/main/process', () => ({
  ...real,
  execFile: (file: string, ...rest: unknown[]) => {
    if (file.includes('stub')) throw new Error('spawn UNKNOWN')
    return (real.execFile as unknown as (...all: unknown[]) => unknown)(file, ...rest)
  },
}))
const manifest = agentBinaries(join(import.meta.dirname, '../..'))
const here = `${process.platform}-${process.arch}`
Object.assign(globalThis, {
  __GUI_AGENT_BINARIES__: { ...manifest, claude: { [here]: manifest.claude['win32-x64'] } },
})
const { agentBinary, forgetBinaries, requireAgentBinary } = await import(
  '../../src/main/agent-binaries'
)

function put(file: string, text: string) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
  chmodSync(file, 0o755)
  return file
}
const prints = (version: string) => `#!/bin/sh\necho "${version} (Claude Code)"\n`
const program = (name: string, version: string) =>
  dirname(put(join(dir, name, 'claude.exe'), prints(version)))
const PACKAGED = 'node_modules/@anthropic-ai/claude-code/bin/claude.exe'
function npm(name: string, text: string, packaged = PACKAGED) {
  put(join(dir, name, packaged), text)
  const launcher = `"%dp0%\\${packaged.replaceAll('/', '\\')}"   %*\r\n`
  return dirname(put(join(dir, name, 'claude.cmd'), launcher))
}
const picked = async (...folders: string[]) => {
  path = folders.join(delimiter)
  forgetBinaries()
  return agentBinary('claude')
}
const ready = (path: string, version: string) => ({
  kind: 'ready' as const,
  binary: { path, version, source: 'yours' as const },
})

beforeEach(() => forgetBinaries())

const exe = program('exe', '2.1.300')
const oldExe = program('old-exe', '2.1.200')
const viaNpm = npm('npm', prints('2.1.310'))
const oldNpm = npm('old-npm', prints('2.1.210'))

test('only npm’s launcher: the program behind it', async () => {
  expect(await picked(viaNpm)).toEqual(ready(join(viaNpm, PACKAGED), '2.1.310'))
})

test('a program Gui can run is still the one, before or after the launcher', async () => {
  for (const folders of [
    [exe, viaNpm],
    [viaNpm, exe],
  ]) {
    expect(await picked(...folders)).toEqual(ready(join(exe, 'claude.exe'), '2.1.300'))
  }
})

test('one that’s too old gives way to a launcher’s that isn’t', async () => {
  expect(await picked(oldExe, viaNpm)).toEqual(ready(join(viaNpm, PACKAGED), '2.1.310'))
})

test('all too old: named as before, and a launcher’s only when there’s nothing else', async () => {
  const missing = { kind: 'missing', mismatch: 'older' }
  expect(await picked(oldNpm, oldExe)).toMatchObject({ ...missing, found: { version: '2.1.200' } })
  expect(await picked(oldNpm)).toMatchObject({ ...missing, found: { version: '2.1.210' } })
})

test('npm’s stand-in for a program it didn’t set up reads as not installed', async () => {
  const stub = npm('stub', 'echo "Error: claude native binary not installed." >&2\n')
  expect(await picked(stub)).toMatchObject({ kind: 'missing', found: null })
})

test('a version that went with an update isn’t run again: its successor is', async () => {
  const at = (version: string) => `store/${version}/${PACKAGED}`
  const pnpm = npm('pnpm', prints('2.1.310'), at('1'))
  await picked(pnpm)
  expect((await requireAgentBinary('claude')).path).toBe(join(pnpm, at('1')))
  rmSync(join(pnpm, 'store'), { recursive: true })
  npm('pnpm', prints('2.1.311'), at('2'))
  expect(await requireAgentBinary('claude')).toEqual(ready(join(pnpm, at('2')), '2.1.311').binary)
})
