import { afterEach, expect, test } from 'bun:test'
import { type ChildProcess, spawn } from 'node:child_process'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { createInterface } from 'node:readline'

// Before it answers a new session, pi-acp writes a greeting that says whether npm has a newer Pi.
// Gui drops the greeting, and the first message waited up to 800 ms for npm. patches/pi-acp@*.patch
// leaves it out; an update of the adapter has to keep it out.

let folder: string | null = null
let adapter: ChildProcess | null = null
afterEach(async () => {
  adapter?.kill('SIGKILL')
  if (folder) await rm(folder, { recursive: true, force: true })
  folder = adapter = null
})

/** Pi in RPC mode, as far as a new session needs it. */
const FAKE_PI = `
const answers = {
  get_state: { model: { provider: 'fake', id: 'one' }, thinkingLevel: 'off' },
  get_available_models: { models: [{ provider: 'fake', id: 'one', name: 'One' }] },
  get_available_thinking_levels: { levels: ['off'] },
  get_commands: { commands: [] },
}
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, type } = JSON.parse(line)
  console.log(JSON.stringify({ type: 'response', id, success: true, data: answers[type] ?? {} }))
})
`

// The stand-ins are shell scripts. On Windows the adapter's `npm` finds no npm.cmd to begin with.
test.skipIf(process.platform === 'win32')(
  'a new chat with Pi starts without asking npm for a newer Pi',
  async () => {
    folder = await mkdtemp(join(tmpdir(), 'gui-pi-adapter-'))
    const log = join(folder, 'log')
    await writeFile(log, '')
    await writeFile(join(folder, 'pi.cjs'), FAKE_PI)
    const script = async (name: string, body: string) => {
      const file = join(folder as string, name)
      await writeFile(file, `#!/bin/sh\necho "${name} $*" >> '${log}'\n${body}\n`)
      await chmod(file, 0o755)
    }
    const run = `exec '${process.execPath}' '${join(folder, 'pi.cjs')}'`
    await script('pi', `[ "$1" = --version ] && { echo 1.0.0; exit; }\n${run}`)
    await script('npm', 'echo 9.9.9')

    adapter = spawn(
      process.execPath,
      [join(import.meta.dirname, '..', 'node_modules', 'pi-acp', 'dist', 'index.js')],
      {
        cwd: folder,
        env: {
          PATH: `${folder}${delimiter}${process.env.PATH}`,
          HOME: folder,
          PI_CODING_AGENT_DIR: join(folder, 'pi-home'),
        },
        stdio: ['pipe', 'pipe', 'ignore'],
      },
    )
    const { stdin, stdout } = adapter
    if (!stdin || !stdout) throw new Error('no pipes')
    const answered = new Map<number, (message: { result?: unknown; error?: unknown }) => void>()
    createInterface({ input: stdout }).on('line', (line) => {
      const message = JSON.parse(line)
      if (message.method === undefined) answered.get(message.id)?.(message)
    })
    const ask = (id: number, method: string, params: object) =>
      new Promise<{ result?: unknown; error?: unknown }>((resolve) => {
        answered.set(id, resolve)
        stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
      })

    await ask(1, 'initialize', { protocolVersion: 1, clientCapabilities: {} })
    const { result, error } = await ask(2, 'session/new', { cwd: folder, mcpServers: [] })
    expect(error).toBeUndefined()
    // The session is all there, and nothing is left for Gui to drop.
    expect(result).toMatchObject({
      sessionId: expect.any(String),
      models: { currentModelId: 'fake/one' },
      _meta: { piAcp: { startupInfo: null } },
    })
    expect((await readFile(log, 'utf8')).trim().split('\n')).toEqual(['pi --mode rpc --no-themes'])
  },
  30_000,
)
