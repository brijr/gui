import { afterEach, describe, expect, test } from 'bun:test'
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DevServer } from '../src/main/dev-server'
import type { DevServerState } from '../src/shared/types'

const dirs: string[] = []
const servers: Server[] = []

function scratch() {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'gui-attach-'))
  dirs.push(dir)
  return dir
}

async function waitFor<T>(
  check: () => T | null | undefined | false,
  label: string,
  timeoutMs = 5000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const result = check()
    if (result) return result
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error(`Timed out waiting for ${label}`)
}

async function listenTcp(host: string, port = 0): Promise<{ server: Server; port: number }> {
  const server = createServer()
  servers.push(server)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      server.removeListener('error', reject)
      resolve()
    })
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Expected TCP address')
  return { server, port: address.port }
}

async function closeTcp(server: Server) {
  await new Promise<void>((resolve) => server.close(() => resolve()))
}

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await closeTcp(server).catch(() => undefined)
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('DevServer.attach lifecycle', () => {
  test('probes exact 127.0.0.1 port, preserves path, and transitions to running with attached: true', async () => {
    const { port } = await listenTcp('127.0.0.1')
    const url = `http://127.0.0.1:${port}/marketplace/funds`
    const dev = new DevServer(scratch())
    try {
      await dev.attach(url)
      const running = await waitFor(
        () => (dev.state.status === 'running' ? dev.state : null),
        'attached server running',
      )
      expect(running.attached).toBe(true)
      expect(running.cameUp).toBe(true)
      expect(running.command).toBeNull()
      expect(running.url).toBe(url)
      expect(running.errorLine).toBe('')
      expect(dev.logs()).toContain('You run this dev server yourself')
    } finally {
      await dev.dispose()
    }
  })

  test('probes localhost via dual-stack loopback', async () => {
    const { port } = await listenTcp('127.0.0.1')
    const dev = new DevServer(scratch())
    try {
      await dev.attach(`http://localhost:${port}/`)
      const running = await waitFor(
        () => (dev.state.status === 'running' ? dev.state : null),
        'localhost attached server running',
      )
      expect(running.attached).toBe(true)
      expect(running.url).toBe(`http://localhost:${port}/`)
    } finally {
      await dev.dispose()
    }
  })

  test('transitions to waiting (never exited) when external server stops, and auto-reconnects when it restarts', async () => {
    const first = await listenTcp('127.0.0.1')
    const url = `http://127.0.0.1:${first.port}/`
    const states: DevServerState[] = []
    const dev = new DevServer(scratch())
    dev.on('change', (state) => states.push(state))
    try {
      await dev.attach(url)
      await waitFor(() => dev.state.status === 'running', 'initial attach')

      await closeTcp(first.server)
      const waiting = await waitFor(
        () => (dev.state.status === 'starting' ? dev.state : null),
        'waiting state after server stop',
      )
      expect(waiting.attached).toBe(true)
      expect(waiting.cameUp).toBe(true)
      expect(waiting.lastLine).toContain('Waiting for your app at')
      expect(waiting.errorLine).toBe('')
      expect(states.some((s) => s.status === 'exited')).toBe(false)

      await listenTcp('127.0.0.1', first.port)
      const reconnected = await waitFor(
        () => (dev.state.status === 'running' ? dev.state : null),
        'auto-reconnect after server restart',
      )
      expect(reconnected.attached).toBe(true)
      expect(reconnected.url).toBe(url)
    } finally {
      await dev.dispose()
    }
  })

  test('stopAndWait detaches cleanly without closing the external server', async () => {
    const { server, port } = await listenTcp('127.0.0.1')
    const dev = new DevServer(scratch())
    try {
      await dev.attach(`http://127.0.0.1:${port}/`)
      await waitFor(() => dev.state.status === 'running', 'initial attach')

      await dev.stopAndWait()
      expect(dev.state.status).toBe('idle')
      expect(dev.state.attached).toBe(false)
      expect(dev.state.url).toBeNull()
      expect(server.listening).toBe(true)
      expect(dev.logs()).toContain('Disconnected')
    } finally {
      await dev.dispose()
    }
  })

  test('fails fast for non-loopback URLs without polling', async () => {
    const dev = new DevServer(scratch())
    try {
      await dev.attach('http://example.com:4006/')
      expect(dev.state.status).toBe('exited')
      expect(dev.state.attached).toBe(false)
      expect(dev.state.errorLine).toContain('address must be on')
    } finally {
      await dev.dispose()
    }
  })

  test('tails a large log file boundedly, streams appends, and handles truncation', async () => {
    const root = scratch()
    const logPath = join(root, 'dev.log')
    const prefix = 'x'.repeat(80 * 1024)
    writeFileSync(logPath, `${prefix}\ninitial-tail-line\n`)

    const { port } = await listenTcp('127.0.0.1')
    const dev = new DevServer(root)
    const lines: string[] = []
    dev.on('line', (line) => lines.push(line))
    try {
      await dev.attach(`http://127.0.0.1:${port}/`, 'dev.log')
      await waitFor(() => dev.logs().includes('initial-tail-line'), 'initial tail read')
      // Bounded: must not slurp the entire 80 KB prefix.
      expect(dev.logs().length).toBeLessThan(72 * 1024)
      expect(lines).toContain('initial-tail-line')

      appendFileSync(logPath, 'appended-line\n')
      await waitFor(() => dev.logs().includes('appended-line'), 'appended line')
      expect(lines).toContain('appended-line')

      truncateSync(logPath, 0)
      writeFileSync(logPath, 'after-truncate\n')
      await waitFor(() => dev.logs().includes('after-truncate'), 'post-truncate line')
      expect(lines).toContain('after-truncate')
    } finally {
      await dev.dispose()
    }
  })

  test('handles missing and non-regular log files gracefully without breaking attach polling', async () => {
    const root = scratch()
    mkdirSync(join(root, 'a-directory'))
    const { port } = await listenTcp('127.0.0.1')

    const devMissing = new DevServer(root)
    try {
      await devMissing.attach(`http://127.0.0.1:${port}/`, 'missing.log')
      await waitFor(() => devMissing.state.status === 'running', 'attach with missing log')
      await waitFor(
        () => devMissing.logs().includes('not found') || devMissing.logs().includes('Waiting for'),
        'missing log notice',
      )
      // File created after initial ENOENT should still be tailed and track inode rotation.
      const missingPath = join(root, 'missing.log')
      writeFileSync(missingPath, 'first-created-line\n')
      await waitFor(() => devMissing.logs().includes('first-created-line'), 'created log line')
      expect(await devMissing.runTask('echo nope', root)).toBeNull()
      await devMissing.stop()
      expect(devMissing.state.attached).toBe(false)
      expect(devMissing.state.status).toBe('idle')
    } finally {
      await devMissing.dispose()
    }

    const devDir = new DevServer(root)
    try {
      await devDir.attach(`http://127.0.0.1:${port}/`, 'a-directory')
      await waitFor(() => devDir.state.status === 'running', 'attach with directory log')
      await waitFor(() => devDir.logs().includes('regular file'), 'non-regular file notice')
    } finally {
      await devDir.dispose()
    }
  })

  test('a log file swapped for a link out of the project or to a secret is not read', async () => {
    const cwd = scratch()
    const outside = join(scratch(), 'private.txt')
    writeFileSync(outside, 'OUTSIDE\n')
    writeFileSync(join(cwd, '.env'), 'ENVSECRET=1\n')
    const log = join(cwd, 'dev.log')
    writeFileSync(log, 'first\n')
    const { port } = await listenTcp('127.0.0.1')
    const dev = new DevServer(cwd)
    await dev.attach(`http://127.0.0.1:${port}/`, 'dev.log')
    await waitFor(() => dev.logs().includes('first'), 'the log')
    rmSync(log)
    symlinkSync(outside, log)
    await waitFor(() => dev.logs().includes('isn’t in this project'), 'the refusal')
    rmSync(log)
    symlinkSync(join(cwd, '.env'), log)
    await waitFor(() => dev.logs().includes('can’t be read'), 'the refusal of a secret')
    rmSync(log)
    writeFileSync(log, 'back\n')
    await waitFor(() => dev.logs().includes('back'), 'the log again')
    expect(dev.logs()).not.toContain('OUTSIDE')
    expect(dev.logs()).not.toContain('ENVSECRET')
    void dev.dispose()
  })

  test('drops partial first line on >64 KiB log write bursts', async () => {
    const root = scratch()
    const logPath = join(root, 'burst.log')
    writeFileSync(logPath, 'seed\n')
    const { port } = await listenTcp('127.0.0.1')
    const dev = new DevServer(root)
    const lines: string[] = []
    dev.on('line', (line) => lines.push(line))
    try {
      await dev.attach(`http://127.0.0.1:${port}/`, 'burst.log')
      await waitFor(() => dev.logs().includes('seed'), 'seed line')
      appendFileSync(logPath, `${'z'.repeat(80 * 1024)}\npost-burst-line\n`)
      await waitFor(() => dev.logs().includes('post-burst-line'), 'post-burst line')
      expect(lines).toContain('post-burst-line')
    } finally {
      await dev.dispose()
    }
  })
})
