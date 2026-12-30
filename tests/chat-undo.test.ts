import { describe, expect, test } from 'bun:test'
import { type ExecFileException, execFile } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'

const folder = join(import.meta.dirname, 'fast', 'chat-undo')
const files = readdirSync(folder).filter((file) => file !== 'setup.ts')

/** On Windows more of them are through no sooner in all, and each one takes longer. */
const AT_ONCE = 4
/**
 * For one file, from when it starts: a test's own limit also counts its wait for a turn. Twice
 * what the slowest one takes on GitHub's Windows on ARM.
 */
const LIMIT = 90_000

let running = 0
const waiting: (() => void)[] = []

async function run(file: string) {
  if (running < AT_ONCE) running++
  else await new Promise<void>((resolve) => waiting.push(resolve))
  try {
    return await promisify(execFile)(process.execPath, [join(folder, file)], {
      timeout: LIMIT,
      killSignal: 'SIGKILL',
    })
  } catch (error) {
    const { killed, stdout, stderr } = error as ExecFileException
    if (!killed) throw error
    throw new Error(`${file} was not done after ${LIMIT / 1000} s. It said:\n${stdout}${stderr}`)
  } finally {
    // The next one takes over this one's turn.
    const next = waiting.shift()
    if (next) next()
    else running--
  }
}

// Each is a process of its own, most of whose time goes to waiting for git: see setup.ts.
describe('undo and redo from the chat keep what no version holds, and say so', () => {
  test.concurrent.each(files)(
    '%s',
    async (file) => {
      const result = await run(file)
      expect(result.stdout).toContain(' passed.')
      expect(result.stderr).toBe('')
    },
    files.length * LIMIT,
  )
})
