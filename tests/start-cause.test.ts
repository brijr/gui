import { describe, expect, test } from 'bun:test'
import { APP_START_CAUSES, type AppStartCause } from '../src/main/analytics-queue'
import { causeOfExit, causeOfLine } from '../src/main/start-cause'

/** The cause of a run that ended with `exitCode` after printing `output`, as dev-server.ts reads it. */
function cause(output: string, exitCode: number | null = 1) {
  let sign: AppStartCause | null = null
  for (const line of output.split('\n')) sign ??= causeOfLine(line.trim())
  return causeOfExit(exitCode, sign)
}

describe('why an app didn’t start, from what its command printed', () => {
  // Each was printed by the tool's real version, or is in its source.
  const real: [AppStartCause, string, (number | null)?][] = [
    ['already_running', '⨯ Another next dev server is already running.'],
    [
      'already_running',
      '⨯ Unable to acquire lock at /Users/me/shop/.next/dev/lock, is another instance of next dev running?',
    ],
    ['already_running', 'Another astro dev server is already running.'],
    [
      'already_running',
      'Error: Found another Vite dev process for this project at http://localhost:5173/ (PID 79518).',
    ],
    [
      'port_taken',
      `node:events:487
      throw er; // Unhandled 'error' event
      ^

Error: listen EADDRINUSE: address already in use 127.0.0.1:47313`,
    ],
    ['port_taken', 'Error: Port 5173 is already in use'],
    ['port_taken', "Port 4200 is already in use. Use '--port' to specify a different port."],
    [
      'port_taken',
      'Port 8081 is in use. Stop what is using it, or take the port out of the start script.',
      null,
    ],
    [
      'old_node',
      'You are using Node.js 18.20.8. For Next.js, Node.js version ">=20.9.0" is required.',
    ],
    [
      'old_node',
      "SyntaxError: The requested module 'node:util' does not provide an export named 'styleText'",
    ],
    [
      'old_node',
      `npm error code EBADENGINE
npm error engine Unsupported engine
npm error notsup Required: {"node":">=22.17"}`,
    ],
    [
      'packages_missing',
      "vite.config.ts (1:553) [UNRESOLVED_IMPORT] Could not resolve '@vitejs/plugin-react' in vite.config.ts",
    ],
    ['packages_missing', "Error: Cannot find module 'express'"],
    ['packages_missing', "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'vite' imported from"],
    [
      'packages_missing',
      'Error: Cannot find native binding. npm has a bug related to optional dependencies',
    ],
    ['tool_missing', 'sh: bun: command not found', 127],
    [
      'tool_missing',
      "'doppler' is not recognized as an internal or external command,\noperable program or batch file.",
    ],
    ['tool_missing', '', 127],
    ['ended_normally', 'Built in 2.1s', 0],
    ['ended_normally', "Error: Cannot find module 'express'", 0],
    ['stopped_outside', '', 143],
    ['stopped_outside', 'Local: http://localhost:3000', 130],
    ['other', "Error: Cannot find module './config'"],
    ['other', "Error: Cannot find module '/Users/me/shop/server.js'"],
    ['other', 'TypeError: x is not a function'],
    ['other', '', null],
  ]
  test('each cause has a real message', () => {
    for (const [expected, output, exitCode] of real) {
      expect([output, cause(output, exitCode)]).toEqual([output, expected])
    }
    const named = new Set(real.map(([expected]) => expected))
    expect(APP_START_CAUSES.filter((each) => !named.has(each))).toEqual([])
  })

  test('a warning on the way isn’t the cause', () => {
    for (const line of [
      'Port 5173 is in use, trying another one...',
      '⚠ Port 3000 is in use by process 4242, using available port 3001 instead.',
      'WARNING   port 3000 is in use, using port 3001 instead.',
      'npm warn EBADENGINE Unsupported engine {',
    ]) {
      expect(causeOfLine(line)).toBeNull()
    }
  })

  test('the first cause counts, not what follows from it', () => {
    expect(cause('Another astro dev server is already running.\nsh: x: command not found', 1)).toBe(
      'already_running',
    )
    expect(cause('sh: vite: command not found\nError: listen EADDRINUSE', 127)).toBe('tool_missing')
  })

  test('a line made to be long costs nothing', () => {
    const began = performance.now()
    for (const part of ["Cannot find module '", 'port 1 is in use ', 'Node.js version "', 'a.'])
      causeOfLine(part.repeat(20_000))
    expect(performance.now() - began).toBeLessThan(500)
  })
})
