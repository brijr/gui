import { describe, expect, test } from 'bun:test'
import {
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
