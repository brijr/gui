import { execFileSync } from 'node:child_process'
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { AGENTS } from '../src/shared/types'
import { expect, test } from './helpers/agent-install'

// Gui doesn't ship the agent CLIs, so a Mac without one has to be offered a download.
// What it downloads becomes the program Gui runs on the user's behalf, which is why the
// checks here are about what ends up on disk, not only about what the UI says.
//
// Everything runs against a local registry and a fake codex package (a shell script that
// prints a version); the real npm registry is never contacted. The fake CLI can't speak
// ACP, so the health check that follows an install may end in `error`. These tests only
// look at which CLI Gui chose and whether an install is still on offer.

test('a missing agent CLI is offered, then installed into the data folder', async ({
  launchInstall,
}) => {
  const gui = await launchInstall({ registry: 'serves-package' })

  // `install` reads 'update' instead of 'install' when the developer's own codex is the
  // wrong version; either way the user is offered Gui's copy and nothing is running yet.
  const offered = await gui.waitForCodex(
    (health) => health.status === 'not-installed',
    'codex to be offered for install',
  )
  expect(offered.install).not.toBeNull()
  expect(offered.binary).toBeNull()
  // Finding out that a CLI is missing must not download anything: the user hasn't agreed.
  expect(gui.requests).toEqual([])
  expect(gui.installedEntries()).toEqual([])

  await gui.install()
  // An install error leaves `binary` null; a later health-check error does not.
  const installed = await gui.waitForCodex(
    (health) => health.binary !== null || health.status === 'error',
    'codex to be installed',
  )
  expect(installed.binary, `the install failed: ${installed.message}`).not.toBeNull()

  // Gui now runs its own verified copy, so the adapter gets a CLI that matches it exactly.
  expect(installed.binary).toEqual({ source: 'gui', version: gui.cliVersion })
  expect(installed.install).toBeNull()
  expect(installed.status).not.toBe('not-installed')

  // The file the app resolves "Gui's own copy" from is the one that was served, and it runs.
  expect(gui.requests).toEqual([gui.route])
  expect(() => accessSync(gui.binaryPath, constants.X_OK)).not.toThrow()
  const printed = execFileSync(gui.binaryPath, ['--version'], { encoding: 'utf8' })
  expect(printed.trim()).toBe(gui.cliOutput)

  // An interrupted or finished install must not leave temp files behind, or the folder
  // would grow with every attempt.
  const entries = gui.installedEntries()
  expect(entries.filter((name) => name.startsWith('.'))).toEqual([])
  expect(entries).toEqual([gui.version])

  // The window can show a progress bar: it saw the download start and finish. The final
  // update skips the 150ms throttle, so a tiny file still reports its full size.
  const history = await gui.history()
  expect(history.some((health) => health.status === 'installing')).toBe(true)
  expect(history.map((health) => health.progress)).toContainEqual({
    received: gui.tarballSize,
    total: gui.tarballSize,
  })
})

test('a download that fails its checksum is rejected and nothing is installed', async ({
  launchInstall,
}) => {
  // The manifest pins one checksum, the registry serves other bytes: a tampered or
  // truncated package must never become the program Gui runs.
  const gui = await launchInstall({ registry: 'serves-package', checksum: 'differs' })
  await gui.waitForCodex(
    (health) => health.status === 'not-installed',
    'codex to be offered for install',
  )

  await gui.install()
  const failed = await gui.waitForCodex(
    (health) => health.status === 'error',
    'the install to fail',
  )

  expect(failed.message).toMatch(/checksum/i)
  // The bytes did arrive; they were refused on content, not lost on the way.
  expect(gui.requests).toEqual([gui.route])
  // Nothing was unpacked, and the rejected download was deleted.
  expect(gui.installedEntries()).toEqual([])
  expect(existsSync(gui.binaryPath)).toBe(false)
  // Still on offer, so the user can retry; no CLI was chosen and no progress bar is stuck.
  expect(failed.install).not.toBeNull()
  expect(failed.binary).toBeNull()
  expect(failed.progress).toBeNull()
})

test('a registry error is reported and installs nothing, leaving the install on offer', async ({
  launchInstall,
}) => {
  const gui = await launchInstall({ registry: 'not-found' })
  await gui.waitForCodex(
    (health) => health.status === 'not-installed',
    'codex to be offered for install',
  )

  await gui.install()
  const failed = await gui.waitForCodex(
    (health) => health.status === 'error',
    'the install to fail',
  )

  // The user is told what went wrong (the HTTP status), rather than seeing a stuck spinner.
  expect(failed.message).toContain('404')
  expect(gui.requests).toEqual([gui.route])
  expect(gui.installedEntries()).toEqual([])
  expect(existsSync(gui.binaryPath)).toBe(false)
  expect(failed.install).not.toBeNull()
  expect(failed.binary).toBeNull()
  expect(failed.progress).toBeNull()
})

// The floating chat gives the message box three fifths of its height. A too-old Claude Code's
// card, the Design mode hint and the note about Auto needed more: Send was below the edge.
test('a first chat with a too-old Claude Code has its card and Send in sight, sent or not', async ({
  launch,
}, info) => {
  test.skip(process.platform !== 'darwin', 'other systems set the text in fonts of other widths')
  const dir = info.outputPath('agents')
  const bin = join(dir, 'bin')
  mkdirSync(bin, { recursive: true })
  const cli = join(bin, 'claude')
  writeFileSync(cli, '#!/bin/sh\necho "2.1.200 (Claude Code)"\n')
  chmodSync(cli, 0o755)
  // The whole PATH, and a home of its own: Gui takes the developer's own Claude Code otherwise.
  for (const tool of ['bun', 'node']) {
    const own = execFileSync('/usr/bin/which', [tool], { encoding: 'utf8' }).trim()
    symlinkSync(own, join(bin, tool))
  }
  const pin = {
    package: '@gui-e2e/none',
    version: '2.1.319',
    integrity: 'sha512-none',
    bin: 'none',
    devDir: '@gui-e2e/not-installed',
    cliVersion: '2.1.319',
    minCliVersion: '2.1.296',
  }
  const manifest = join(dir, 'agents.json')
  const pins = { 'darwin-arm64': pin, 'darwin-x64': pin }
  writeFileSync(manifest, JSON.stringify({ claude: pins, codex: pins }))

  const { app, chat, chrome, fixture } = await launch({
    fixture: 'vite',
    open: 'recent',
    prefs: {
      agentId: 'claude',
      disabledAgents: AGENTS.map(({ id }) => id).filter((id) => id !== 'claude'),
    },
    env: {
      // Found on PATH, as a user's own is.
      GUI_AGENT_STAND_INS: '',
      GUI_AGENT_MANIFEST: manifest,
      GUI_PATH: `${bin}:/usr/bin:/bin`,
      HOME: dir,
    },
  })
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]?.setContentSize(1280, 800)
  })
  await chrome.evaluate((root) => window.gui.openRecent(root), fixture.root)
  await expect(chat.getByText('Claude Code 2.1.200 is too old for Gui.')).toBeVisible()
  await expect(chat.getByText('Auto is on: your agent')).toBeVisible()
  const fits = async () => {
    await expect(chat.getByRole('button', { name: 'Install Claude Code for Gui' })).toBeVisible()
    await expect(chat.getByRole('button', { name: 'Send', exact: true })).toBeInViewport({
      ratio: 1,
    })
    // Nothing of it is scrolled out of the message box either.
    await expect
      .poll(() =>
        chat.evaluate(() => {
          const form = document.querySelector('form')
          return form && form.scrollHeight - form.clientHeight
        }),
      )
      .toBe(0)
  }
  await fits()
  expect(await chat.evaluate(() => window.gui.send('Make the title bigger'))).toBe(true)
  await expect(chat.getByText('Sends once your agent is set up')).toBeInViewport()
  await fits()
  // The message that waits as well, and in the smallest window there is.
  const waiting = chat.getByRole('list', { name: 'Queued messages' }).getByRole('listitem')
  await expect(waiting).toBeInViewport({ ratio: 1 })
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(960, 640))
  await expect.poll(() => chrome.evaluate(() => window.innerWidth)).toBe(960)
  await fits()
  await expect(waiting).toBeInViewport({ ratio: 1 })
  // More than fit there: the rest is a scroll away.
  for (const more of ['Then the text', 'And the footer'])
    expect(await chat.evaluate((text) => window.gui.send(text), more)).toBe(true)
  await expect(waiting).toHaveCount(3)
  await fits()
  await waiting.first().hover({ position: { x: 60, y: 8 } })
  await expect(async () => {
    await chat.mouse.wheel(0, 400)
    await expect(waiting.last()).toBeInViewport({ ratio: 0.95, timeout: 250 })
  }).toPass({ timeout: 10_000 })
  await fits()
  // Nor does a long message being typed push Send out.
  await chat.locator('[data-composer]').fill('Make the heading larger. '.repeat(30))
  await fits()
})
