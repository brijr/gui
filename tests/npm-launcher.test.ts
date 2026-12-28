import { afterAll, expect, test } from 'bun:test'
import { execFile } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { agentBinaries } from '../scripts/agent-binaries'
import { behindLauncher, type PinnedAgentId } from '../src/main/agent-binaries'

// Windows: npm, pnpm, Yarn and Volta put a batch file on the PATH, which Gui can't start. The
// launchers here are the ones each of them wrote on a Windows computer, word for word.

// Its whole name: GitHub's Windows gives a short one (`RUNNER~1`).
const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'gui-launcher [ä] ')))
afterAll(() => rmSync(root, { recursive: true, force: true }))

const binaries = agentBinaries(join(import.meta.dirname, '..'))
const specs = { claude: binaries.claude['win32-x64'], codex: binaries.codex['win32-x64'] }
const find = (dir: string, id: PinnedAgentId, spec = specs[id]) =>
  behindLauncher(join(root, dir), id, spec as NonNullable<typeof spec>)

function put(path: string, text = '') {
  const full = join(root, path)
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, text)
  chmodSync(full, 0o755)
  return full
}
const lines = (...all: string[]) => `${all.join('\r\n')}\r\n`

/** npm (cmd-shim), for a program and for a script. */
const NPM_START = ['@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start']
const npmProgram = (target: string) =>
  lines(...NPM_START, 'SETLOCAL', 'CALL :find_dp0', `"%dp0%\\${target}"   %*`)
const npmScript = (target: string) =>
  lines(
    ...NPM_START,
    'SETLOCAL',
    'CALL :find_dp0',
    '',
    'IF EXIST "%dp0%\\node.exe" (',
    '  SET "_prog=%dp0%\\node.exe"',
    ') ELSE (',
    '  SET "_prog=node"',
    '  SET PATHEXT=%PATHEXT:;.JS;=;%',
    ')',
    '',
    `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${target}" %*`,
  )
const nodePath = (path: string) => [
  '@IF NOT DEFINED NODE_PATH (',
  `  @SET "NODE_PATH=${path}"`,
  ') ELSE (',
  `  @SET "NODE_PATH=${path};%NODE_PATH%"`,
  ')',
]
/** pnpm and Yarn 1 (@zkochan/cmd-shim, @yarnpkg/cmd-shim), given the path as they quote it. */
const pnpmProgram = (quoted: string) =>
  lines('@SETLOCAL', ...nodePath('C:\\pnpm\\node_modules'), `@${quoted}   %*`)
const pnpmScript = (quoted: string) =>
  lines(
    '@SETLOCAL',
    ...nodePath('C:\\pnpm\\node_modules'),
    '@IF EXIST "%~dp0\\node.exe" (',
    `  "%~dp0\\node.exe"  ${quoted} %*`,
    ') ELSE (',
    '  @SET PATHEXT=%PATHEXT:;.JS;=;%',
    `  node  ${quoted} %*`,
    ')',
  )
const VOLTA = '@echo off\nvolta run %~n0 %*\n'

const CLAUDE = '@anthropic-ai/claude-code/bin/claude.exe'
const SCRIPT = '@openai/codex/bin/codex.js'
const PROGRAM = `@openai/codex-win32-x64/${specs.codex?.bin}`
const win = (path: string) => path.replaceAll('/', '\\')

test('npm: the program in the package', async () => {
  put('npm/claude.cmd', npmProgram(win(`node_modules/${CLAUDE}`)))
  const claude = put(`npm/node_modules/${CLAUDE}`)
  expect(await find('npm', 'claude')).toBe(claude)

  put('npm/codex.cmd', npmScript(win(`node_modules/${SCRIPT}`)))
  put(`npm/node_modules/${SCRIPT}`)
  const codex = put(`npm/node_modules/@openai/codex/node_modules/${PROGRAM}`)
  expect(await find('npm', 'codex')).toBe(codex)
})

test('pnpm: the program beside the package, also from a whole path', async () => {
  const store = 'global/5/.pnpm/@openai+codex@0.180.0/node_modules'
  put('pnpm/codex.CMD', pnpmScript(`"%~dp0\\${win(`${store}/${SCRIPT}`)}"`))
  // Windows doesn't mind which case; other systems' disks may.
  put('pnpm/codex.cmd', pnpmScript(`"%~dp0\\${win(`${store}/${SCRIPT}`)}"`))
  put(`pnpm/${store}/${SCRIPT}`)
  const codex = put(`pnpm/${store}/${PROGRAM}`)
  expect(await find('pnpm', 'codex')).toBe(codex)

  const claude = put(`other-drive/node_modules/${CLAUDE}`)
  put('pnpm/claude.cmd', pnpmProgram(`"${win(claude)}"`))
  expect(await find('pnpm', 'claude')).toBe(claude)
})

test('Yarn: through the launcher beside the package', async () => {
  const modules = 'yarn/Data/global/node_modules'
  for (const name of ['claude', 'codex']) {
    put(
      `yarn/bin/${name}.cmd`,
      lines(`@"%~dp0\\..\\Data\\global\\node_modules\\.bin\\${name}.cmd"   %*`),
    )
  }
  put(`${modules}/.bin/claude.cmd`, lines(`@"%~dp0\\..\\${win(CLAUDE)}"   %*`))
  put(`${modules}/.bin/codex.cmd`, pnpmScript(`"%~dp0\\..\\${win(SCRIPT)}"`))
  const claude = put(`${modules}/${CLAUDE}`)
  put(`${modules}/${SCRIPT}`)
  const codex = put(`${modules}/${PROGRAM}`)
  expect(await find('yarn/bin', 'claude')).toBe(claude)
  expect(await find('yarn/bin', 'codex')).toBe(codex)
})

test('Volta: in the folder it keeps for the package', async () => {
  put('volta/bin/claude.cmd', VOLTA)
  const image = 'volta/tools/image/packages/@anthropic-ai/claude-code'
  put(`${image}/claude.cmd`, npmProgram(win(`node_modules/${CLAUDE}`)))
  const claude = put(`${image}/node_modules/${CLAUDE}`)
  expect(await find('volta/bin', 'claude')).toBe(claude)
})

test('nothing where the package has no program for this computer', async () => {
  // Claude Code from before it came as a program.
  put('old/claude.cmd', npmScript('node_modules\\@anthropic-ai\\claude-code\\cli.js'))
  put('old/node_modules/@anthropic-ai/claude-code/cli.js')
  expect(await find('old', 'claude')).toBeNull()
  // Codex without its optional package, or with the one for another processor.
  put('bare/codex.cmd', npmScript(win(`node_modules/${SCRIPT}`)))
  put(`bare/node_modules/${SCRIPT}`)
  expect(await find('bare', 'codex')).toBeNull()
  expect(await find('npm', 'codex', binaries.codex['win32-arm64'])).toBeNull()
  // Removed by hand, but for the launcher.
  put('gone/claude.cmd', npmProgram(win(`node_modules/${CLAUDE}`)))
  expect(await find('gone', 'claude')).toBeNull()
  expect(await find('nowhere', 'claude')).toBeNull()
})

test('a launcher somebody wrote for something else is left alone', async () => {
  const target = `"${win(put(`own/node_modules/${CLAUDE}`))}"`
  put('own/tools/claude.exe')
  put('own/claude.js')
  const others = {
    'another program': '@"%~dp0\\tools\\claude.exe" %*',
    'another script': '@node "%~dp0\\claude.js" %*',
    'its own arguments': `@${target} --settings C:\\work.json %*`,
    'its own settings': `@echo off\r\nset ANTHROPIC_BASE_URL=http://proxy\r\n${target} %*`,
    'its own settings, quoted': `@set "ANTHROPIC_BASE_URL=http://proxy" & ${target} %*`,
    'its own question': `@set /p ANTHROPIC_API_KEY=Key?\r\n@${target} %*`,
    'a package that only looks like it': '@"%~dp0\\my-node_modules\\claude-code\\claude.exe" %*',
    itself: '@"%~dp0\\claude.cmd" %*',
    'nothing at all': '',
  }
  for (const [what, text] of Object.entries(others)) {
    put('own/claude.cmd', text)
    expect([what, await find('own', 'claude')]).toEqual([what, null])
  }
  // Only names the package: the same as its own.
  put('own/claude.cmd', `@${target} %*`)
  expect(await find('own', 'claude')).toEndWith('claude.exe')
})

// Which one Gui takes when there are several: tests/fast/npm-launcher-pick.ts, in a process of
// its own, which tells Gui it's on Windows. Real Windows can't run its stand-ins.
test.skipIf(process.platform === 'win32')(
  'the program behind a launcher only counts when no other will do',
  async () => {
    const file = join(import.meta.dirname, 'fast', 'npm-launcher-pick.ts')
    const env = { ...process.env, HOME: root, USERPROFILE: root }
    const result = await promisify(execFile)(process.execPath, ['test', file], { env }).catch(
      (error: { stdout: string; stderr: string }) => error,
    )
    // The whole report, so a failure in there is shown here.
    const report = `${result.stdout}${result.stderr}`
    expect(report).toContain('\n 0 fail\n')
    expect(report).toContain('\n 10 pass\n')
  },
  20_000,
)
