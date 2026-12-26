import { describe, expect, test } from 'bun:test'
import {
  CauseReader,
  describeServer,
  isRunnerLine,
  looksLikeError,
  startupFailure,
  startupReport,
} from '../src/main/startup'
import type { DevServerState, ProjectInfo } from '../src/shared/types'

// "Your app stopped" says why in the output's own words: the first line that reads like the
// cause, never the package manager's line about the script it ran.
describe('the line a failed start shows', () => {
  const first = (lines: string[]) => lines.find(looksLikeError) ?? null

  test('Node: the module error, not the loader frame or bun’s exit line', () => {
    expect(
      first([
        'node:internal/modules/cjs/loader:1228',
        '  throw err;',
        "Error: Cannot find module './config'",
        '    at Module._resolveFilename (node:internal/modules/cjs/loader:1225:15)',
        'error: script "dev" exited with code 1',
      ]),
    ).toBe("Error: Cannot find module './config'")
  })

  test('npm and pnpm say the script failed; that is never the cause', () => {
    for (const line of [
      'error: script "dev" exited with code 1',
      'npm ERR! code ELIFECYCLE',
      'npm error command failed',
      'npm ERR! Failed at the app@1.0.0 dev script.',
      ' ELIFECYCLE  Command failed with exit code 1.',
      'error Command failed with exit code 1.',
      'at Object.<anonymous> (/app/server.js:3:1)',
    ]) {
      expect(isRunnerLine(line.trim()), line).toBe(true)
      expect(looksLikeError(line.trim()), line).toBe(false)
    }
  })

  test('a port in use and a missing command read as the cause', () => {
    expect(looksLikeError('Error: listen EADDRINUSE: address already in use :::3000')).toBe(true)
    expect(looksLikeError('sh: vite: command not found')).toBe(true)
    expect(looksLikeError('  VITE v6.0.0  ready in 300 ms')).toBe(false)
  })
})

describe('the cause, out of a whole output', () => {
  const cause = (output: string) => {
    const reader = new CauseReader()
    for (const line of output.split('\n')) if (line.trim()) reader.read(line.trim())
    return reader.line
  }

  test('a port in use: the error, not Node.js’s own code that threw it', () => {
    expect(
      cause(`> node server.js
node:events:487
      throw er; // Unhandled 'error' event
      ^

Error: listen EADDRINUSE: address already in use 127.0.0.1:47313
    at Server.setupListenHandle [as _listen2] (node:net:1940:16)
Emitted 'error' event on Server instance at:
    at emitErrorNT (node:net:1919:8) {
  code: 'EADDRINUSE',
}

Node.js v24.24.0`),
    ).toBe('Error: listen EADDRINUSE: address already in use 127.0.0.1:47313')
  })

  test('an app’s own check: what it says, not the code that says it', () => {
    expect(
      cause(`/shop/env.js:3
if(!process.env.DATABASE_URL){throw new Error('Invalid environment variables')}
                              ^

Error: Invalid environment variables
    at Object.<anonymous> (/shop/env.js:3:37)`),
    ).toBe('Error: Invalid environment variables')
  })

  test('Vite and Next.js announce it on one line and say it on the next', () => {
    expect(cause('error when starting dev server:\nError: Port 5173 is already in use')).toBe(
      'Error: Port 5173 is already in use',
    )
    expect(
      cause('⨯ Failed to start server\nError: listen EADDRINUSE: address already in use :::3000'),
    ).toBe('Error: listen EADDRINUSE: address already in use :::3000')
  })

  test('an old Node.js, and what npm says about it', () => {
    expect(
      cause(`file:///shop/node_modules/rolldown/dist/cli.mjs:3
import { styleText } from "node:util";
         ^^^^^^^^^
SyntaxError: The requested module 'node:util' does not provide an export named 'styleText'
    at ModuleJob._instantiate (node:internal/modules/esm/module_job:123:21)

Node.js v18.20.8`),
    ).toBe(
      "SyntaxError: The requested module 'node:util' does not provide an export named 'styleText'",
    )
    expect(
      cause(`npm error code ERESOLVE
npm error syscall open
npm error ERESOLVE unable to resolve dependency tree`),
    ).toBe('npm error ERESOLVE unable to resolve dependency tree')
    expect(cause('npm ERR! code ENOTFOUND\nnpm ERR! request to https://registry.npmjs.org')).toBe(
      'npm ERR! request to https://registry.npmjs.org',
    )
  })

  test('nothing like an error: the last thing it said', () => {
    expect(cause('> node build.js\nBuilt 12 files in 80ms')).toBe('Built 12 files in 80ms')
    expect(cause('Checking:\nWhat now:')).toBe('What now:')
  })
})

describe('attached external dev server descriptions', () => {
  const attachedProject = (logFile: string | null = null): ProjectInfo => ({
    root: '/app',
    name: 'phoenix-app',
    packageManager: 'npm',
    devCommand: null,
    devScript: null,
    appDir: null,
    custom: { mode: 'attach', url: 'http://127.0.0.1:4006/', logFile },
    productionScript: null,
    expo: null,
  })
  const attachedState = (patch: Partial<DevServerState> = {}): DevServerState => ({
    status: 'running',
    command: null,
    url: 'http://127.0.0.1:4006/',
    exitCode: null,
    lastLine: '',
    errorLine: '',
    slow: false,
    cameUp: true,
    attached: true,
    alreadyRunning: null,
    ...patch,
  })

  test('describeServer reports attached mode cleanly without missing-script or package-manager lines', () => {
    const running = describeServer({
      project: attachedProject('log/dev.log'),
      setup: null,
      devServer: attachedState(),
      preview: { url: 'http://127.0.0.1:4006/', error: null },
    })
    expect(running).toContain('Status: connected to http://127.0.0.1:4006/')
    expect(running).toContain('Gui doesn’t start or stop it')
    expect(running).toContain('Log file: log/dev.log')
    expect(running).not.toContain('Start command: none found')
    expect(running).not.toContain('Package manager:')

    const waiting = describeServer({
      project: attachedProject(null),
      setup: null,
      devServer: attachedState({ status: 'starting', slow: true }),
      preview: { url: null, error: null },
    })
    expect(waiting).toContain('Status: waiting for the app at http://127.0.0.1:4006/')
    expect(waiting).toContain('Log file: none configured')

    const detached = describeServer({
      project: attachedProject(null),
      setup: null,
      devServer: attachedState({ status: 'idle', attached: false, url: null }),
      preview: { url: null, error: null },
    })
    expect(detached).toContain('Status: disconnected (http://127.0.0.1:4006/)')
  })

  test('startupFailure never reports a crash or missing script when attached', () => {
    expect(
      startupFailure({
        project: attachedProject(),
        setup: null,
        devServer: attachedState({ status: 'idle', attached: false, url: null }),
        preview: { url: null, error: null },
      }),
    ).toBeNull()

    expect(
      startupFailure({
        project: attachedProject(),
        setup: null,
        devServer: attachedState({ status: 'starting', slow: true }),
        preview: { url: null, error: null },
      }),
    ).toContain('Nothing answers at http://127.0.0.1:4006/ yet')
  })

  test('startupReport mentions attach mode as an option with tools', () => {
    const report = startupReport(
      {
        project: {
          root: '/app',
          name: 'app',
          packageManager: 'npm',
          devCommand: null,
          devScript: null,
          appDir: null,
          custom: null,
          productionScript: null,
          expo: null,
        },
        setup: null,
        devServer: attachedState({ status: 'idle', attached: false, url: null, cameUp: false }),
        preview: { url: null, error: null },
      },
      '',
      true,
    )
    expect(report).toContain("mode: 'attach'")
  })
})
