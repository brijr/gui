import { afterAll, expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { forgetVersions, requireVersion } from '../src/main/agent'
import { cliVersion, readCliVersion, VERSION_TIMEOUT_MS } from '../src/main/agent-binaries'
import { resolveAgent } from '../src/main/agents'
import { agentUnavailable } from '../src/main/analytics-queue'
import { AgentTooOldError, DetailedError, TimeoutError } from '../src/main/errors'

// Gui reads an agent's `--version` before starting it (agent.ts `requireVersion`). A version it
// couldn't read used to count as too old, telling the user to update a CLI that may be current:
// a first `--version` can be slow (Muse's launcher downloads its binary on a first run; agy and
// muse update themselves), and some CLIs print their version and exit non-zero.

const dir = mkdtempSync(join(tmpdir(), 'gui-version-read-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

function script(name: string, body: string) {
  const path = join(dir, name)
  writeFileSync(path, `#!/bin/sh\n${body}\n`)
  chmodSync(path, 0o755)
  return path
}

const MUSE = { version: '1.4.23', update: 'muse update' }

test('a slow first --version has half a minute, not ten seconds', () => {
  expect(VERSION_TIMEOUT_MS).toBeGreaterThanOrEqual(30_000)
})

// Fake CLIs below are POSIX shell scripts.
const unixTest = test.skipIf(process.platform === 'win32')

unixTest('a CLI that takes a while still has a version', async () => {
  const slow = script('slow-muse', 'sleep 1; echo "Muse Code 1.4.25 (1.4.25-R9361.1)"')
  expect(await cliVersion(slow, process.env)).toBe('1.4.25')
})

unixTest('a CLI that prints its version and exits 1 still has a version', async () => {
  const noisy = script('noisy-agy', 'echo 1.5.17; exit 1')
  expect(await cliVersion(noisy, process.env)).toBe('1.5.17')
})

unixTest('one that runs out of time says so', async () => {
  const stuck = script('stuck', 'exec sleep 5')
  const read = await readCliVersion(stuck, process.env, 200)
  expect(read).toMatchObject({ version: null, timedOut: true })
})

unixTest('a version Gui couldn’t read is not too old: the check failed', async () => {
  const silent = script('silent', 'echo "unknown option" >&2; exit 2')
  const error = await requireVersion({ name: 'Muse Code' }, silent, MUSE, process.env).catch(
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(DetailedError)
  expect(error).not.toBeInstanceOf(TimeoutError)
  expect((error as Error).message).toBe(
    'Gui couldn’t read Muse Code’s version, so it didn’t start it. It may still be setting itself up. Try again in a moment.',
  )
  expect((error as DetailedError).detail).toContain('exited with code 2')
  expect(agentUnavailable(error)).toBe('error')
})

unixTest('a version below the floor is still too old', async () => {
  const old = script('old-muse', 'echo "Muse Code 1.4.20"')
  const error = await requireVersion({ name: 'Muse Code' }, old, MUSE, process.env).catch(
    (e: unknown) => e,
  )
  expect(agentUnavailable(error)).toBe('too_old')
  expect(error).toBeInstanceOf(AgentTooOldError)
  expect(error).toMatchObject({
    message: 'Gui needs Muse Code 1.4.23 or newer. You have 1.4.20.',
    version: '1.4.20',
    command: 'muse update',
  })
})

// 0.15.0 has no `acp` command. OpenCode 1 does, and was refused while Gui asked for 2.2.6.
unixTest('OpenCode 1 is new enough, and OpenCode 0.15.0 isn’t', async () => {
  const { launch } = await resolveAgent('opencode')
  const minVersion = launch.kind === 'command' ? launch.minVersion : undefined
  if (!minVersion) throw new Error('OpenCode has no minimum version')
  const check = (version: string) => {
    const cli = script(`opencode-${version}`, `echo "${version}"`)
    return requireVersion({ name: 'OpenCode' }, cli, minVersion, process.env)
  }
  await expect(check('1.0.0')).resolves.toBe(undefined)
  await expect(check('1.19.6')).resolves.toBe(undefined)
  const error = await check('0.15.0').catch((e: unknown) => e)
  expect(error).toBeInstanceOf(AgentTooOldError)
  expect(error).toMatchObject({ version: '0.15.0', command: 'opencode upgrade' })
})

unixTest('trying again reads the version again', async () => {
  const path = join(dir, 'later')
  script('later', 'exit 1')
  await expect(requireVersion({ name: 'Muse Code' }, path, MUSE, process.env)).rejects.toThrow(
    'couldn’t read',
  )
  script('later', 'echo "Muse Code 1.4.25"')
  await expect(requireVersion({ name: 'Muse Code' }, path, MUSE, process.env)).resolves.toBe(
    undefined,
  )
})

// Reading a version starts the whole program, so Gui remembers the ones it found new enough. An
// older one must still never be started: it would take Gui's arguments as a prompt.

/** The size of an agent's own program; a launcher is far smaller. The padding takes no space. */
const PROGRAM = 60 * 1024 * 1024
const log = join(dir, 'reads')
const LOG_READ = `echo read >> '${log}'`

/** A self-contained CLI at `path` that prints `version`, written over what's there. */
function program(path: string, version: string) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `#!/bin/sh\n${LOG_READ}\necho "${version}"\nexit\n`)
  truncateSync(path, PROGRAM)
  chmodSync(path, 0o755)
  return path
}

/** Whether Gui would start the CLI at `path`, and how many times it ran it to find out. */
async function start(path: string, version = MUSE.version) {
  writeFileSync(log, '')
  const refused = await requireVersion(
    { name: 'Muse Code' },
    path,
    { ...MUSE, version },
    process.env,
  ).then(
    () => false,
    (error: unknown) => {
      expect(error).toBeInstanceOf(DetailedError)
      return true
    },
  )
  return { starts: !refused, reads: readFileSync(log, 'utf8').split('\n').length - 1 }
}

unixTest('a program found new enough isn’t run again to read its version', async () => {
  const cli = program(join(dir, 'same', 'muse'), '1.5.0')
  expect(await start(cli)).toEqual({ starts: true, reads: 1 })
  expect(await start(cli)).toEqual({ starts: true, reads: 0 })
  // Asked for a newer one, or to look again, it reads it again.
  expect(await start(cli, '1.5.1')).toEqual({ starts: false, reads: 1 })
  expect(await start(cli)).toEqual({ starts: true, reads: 0 })
  forgetVersions()
  expect(await start(cli)).toEqual({ starts: true, reads: 1 })
})

unixTest('one that was too old, or gave no version, is read each time', async () => {
  const cli = program(join(dir, 'old', 'muse'), '1.4.0')
  expect(await start(cli)).toEqual({ starts: false, reads: 1 })
  expect(await start(cli)).toEqual({ starts: false, reads: 1 })
  program(cli, 'updating')
  expect(await start(cli)).toEqual({ starts: false, reads: 1 })
  expect(await start(cli)).toEqual({ starts: false, reads: 1 })
  program(cli, '1.5.0')
  expect(await start(cli)).toEqual({ starts: true, reads: 1 })
})

unixTest('an older program put in its place is refused, whatever its size and date', async () => {
  const cli = program(join(dir, 'swapped', 'muse'), '1.5.0')
  const { size, atime, mtime } = statSync(cli)
  expect(await start(cli)).toEqual({ starts: true, reads: 1 })

  // Another file moved there, as an updater does.
  const older = program(join(dir, 'swapped', 'next'), '1.4.0')
  utimesSync(older, atime, mtime)
  renameSync(older, cli)
  expect(statSync(cli)).toMatchObject({ size, mtime })
  expect(await start(cli)).toEqual({ starts: false, reads: 1 })

  // The same file written over.
  program(cli, '1.5.0')
  utimesSync(cli, atime, mtime)
  expect(await start(cli)).toEqual({ starts: true, reads: 1 })
  const { ino } = statSync(cli)
  program(cli, '1.4.0')
  utimesSync(cli, atime, mtime)
  expect(statSync(cli)).toMatchObject({ ino, size, mtime })
  expect(await start(cli)).toEqual({ starts: false, reads: 1 })
})

unixTest('a link moved to an older version is refused (Homebrew)', async () => {
  const link = join(dir, 'brew', 'muse')
  const current = program(join(dir, 'cellar', '1.5.0', 'muse'), '1.5.0')
  const older = program(join(dir, 'cellar', '1.4.0', 'muse'), '1.4.0')
  mkdirSync(dirname(link))
  symlinkSync(current, link)
  expect(await start(link)).toEqual({ starts: true, reads: 1 })
  expect(await start(link)).toEqual({ starts: true, reads: 0 })
  rmSync(link)
  symlinkSync(older, link)
  expect(await start(link)).toEqual({ starts: false, reads: 1 })
})

unixTest('a launcher is asked every time: its program can change without it', async () => {
  const hidden = program(join(dir, 'launched', 'program'), '1.5.0')
  const launcher = join(dir, 'launched', 'muse')
  writeFileSync(launcher, `#!/bin/sh\nexec '${hidden}' "$@"\n`)
  chmodSync(launcher, 0o755)
  expect(await start(launcher)).toEqual({ starts: true, reads: 1 })
  expect(await start(launcher)).toEqual({ starts: true, reads: 1 })
  program(hidden, '1.4.0')
  expect(await start(launcher)).toEqual({ starts: false, reads: 1 })
})

unixTest('a version manager’s link to itself is asked every time, however big it is', async () => {
  const chosen = join(dir, 'mise', 'chosen')
  const mise = join(dir, 'mise', 'mise')
  const shim = join(dir, 'mise', 'shims', 'muse')
  mkdirSync(dirname(shim), { recursive: true })
  writeFileSync(chosen, '1.5.0\n')
  writeFileSync(mise, `#!/bin/sh\n${LOG_READ}\ncat '${chosen}'\nexit\n`)
  truncateSync(mise, PROGRAM)
  chmodSync(mise, 0o755)
  symlinkSync(mise, shim)
  expect(await start(shim)).toEqual({ starts: true, reads: 1 })
  expect(await start(shim)).toEqual({ starts: true, reads: 1 })
  writeFileSync(chosen, '1.4.0\n')
  expect(await start(shim)).toEqual({ starts: false, reads: 1 })
})

unixTest('a program replaced while its version is read isn’t remembered', async () => {
  const cli = join(dir, 'busy', 'muse')
  const next = program(join(dir, 'busy', 'next'), '1.5.1')
  mkdirSync(dirname(cli), { recursive: true })
  // Updates itself as it runs, as agy does.
  writeFileSync(cli, `#!/bin/sh\n${LOG_READ}\nmv '${next}' '${cli}'\necho 1.5.0\nexit\n`)
  truncateSync(cli, PROGRAM)
  chmodSync(cli, 0o755)
  expect(await start(cli)).toEqual({ starts: true, reads: 1 })
  expect(existsSync(next)).toBe(false)
  expect(await start(cli)).toEqual({ starts: true, reads: 1 })
  expect(await start(cli)).toEqual({ starts: true, reads: 0 })
})
