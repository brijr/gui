import { execFileSync, spawn } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test as base, expect } from '@playwright/test'
import { sleep, waitFor } from './helpers/env'
import { FIXTURES, type FixtureCopy } from './helpers/fixtures'
import { devServerPids, killAll, pidsInDirectory } from './helpers/processes'
import { type GuiSession, launchGui } from './helpers/session'

interface WorktreeFixture {
  openUntrustedWorktree: () => Promise<{
    session: GuiSession
    main: string
    wt: string
    userData: string
    marker: string
  }>
  keepTemp: boolean
}

function git(cwd: string, ...args: string[]) {
  execFileSync('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
    stdio: 'pipe',
  })
}

const test = base.extend<WorktreeFixture>({
  keepTemp: [process.env.GUI_E2E_KEEP === '1', { option: true }],

  openUntrustedWorktree: async ({ keepTemp }, use, testInfo) => {
    const copies: FixtureCopy[] = []
    const sessions: GuiSession[] = []

    await use(async () => {
      const baseDir = mkdtempSync(join(realpathSync(tmpdir()), 'gui-e2e-wt-trust-'))
      const mainRaw = join(baseDir, 'repo')
      const wtRaw = join(baseDir, 'repo-wt')
      const userData = join(baseDir, 'user-data')
      mkdirSync(mainRaw, { recursive: true })
      mkdirSync(userData, { recursive: true })

      writeFileSync(
        join(mainRaw, 'server.js'),
        `import { writeFileSync } from 'node:fs'
writeFileSync('.started-marker', 'ran')
const server = Bun.serve({
  port: 0,
  fetch: () =>
    new Response('<!doctype html><title>Worktree</title><h1>Inherited start command</h1>', {
      headers: { 'content-type': 'text/html' },
    }),
})
console.log('Local: ' + server.url)
`,
      )
      git(mainRaw, 'init', '--quiet')
      git(mainRaw, 'add', '-A')
      git(mainRaw, 'commit', '--quiet', '-m', 'init')
      git(mainRaw, 'worktree', 'add', '--quiet', '-b', 'wt-branch', wtRaw)

      const main = realpathSync(mainRaw)
      const wt = realpathSync(wtRaw)

      // Trust ONLY `main` and configure a custom start command on `main`.
      writeFileSync(join(userData, 'trusted-projects.json'), JSON.stringify([main], null, 2))
      writeFileSync(
        join(userData, 'start-commands.json'),
        JSON.stringify({ [main]: { command: 'bun server.js', dir: null, url: null } }, null, 2),
      )

      const copy: FixtureCopy = { spec: FIXTURES[0], base: baseDir, root: wt, userData }
      copies.push(copy)
      const session = await launchGui(copy, { fixture: copy.spec.name, trusted: false }, testInfo)
      sessions.push(session)
      return { session, main, wt, userData, marker: join(wt, '.started-marker') }
    })

    const failed = testInfo.status !== testInfo.expectedStatus
    for (const session of sessions) {
      if (failed) await session.captureDiagnostics()
      await session.close()
    }
    const problems: string[] = []
    for (const copy of copies) {
      const gone = async () => devServerPids(copy.root).length === 0
      await waitFor(gone, 'dev server shutdown', { timeout: 15_000 }).catch(() => undefined)
      const left = devServerPids(copy.root)
      if (left.length > 0) problems.push(`Dev server still listening after quit (pids ${left})`)
      killAll(pidsInDirectory(copy.root))
      if (keepTemp) console.log(`[e2e] kept ${copy.base}`)
      else spawn('rm', ['-rf', copy.base], { detached: true, stdio: 'ignore' }).unref()
    }
    if (problems.length > 0) throw new Error(problems.join('\n'))
  },
})

test('an untrusted worktree inheriting a custom start command from main shows the setup card and runs nothing until agreed', async ({
  openUntrustedWorktree,
}) => {
  const { session, main, wt, userData, marker } = await openUntrustedWorktree()
  await session.declineConsentDialogs()

  const consent = await session.consentCard()
  await sleep(3_000)

  // The setup card shows the inherited custom command and nothing has executed.
  expect(consent.changed).toBe(false)
  const says = consent.details.map((line) => line.text).join('\n')
  expect(says).toContain('bun server.js')

  const state = await session.state()
  expect(state.project?.devCommand).toBe('bun server.js')
  expect(state.devServer.status).toBe('idle')
  expect(state.preview.visible).toBe(false)
  expect(existsSync(marker)).toBe(false)
  expect(devServerPids(wt)).toEqual([])
  expect(JSON.parse(readFileSync(join(userData, 'trusted-projects.json'), 'utf8'))).toEqual([main])

  // Once the user agrees on the card, the worktree is trusted and the inherited command runs.
  await session.agreeOnCard()
  const running = await session.waitForPreview()
  expect(running.setup?.consent ?? null).toBeNull()
  const preview = await session.previewPage()
  await expect(preview.locator('h1')).toHaveText('Inherited start command', { timeout: 30_000 })
  expect(existsSync(marker)).toBe(true)
  expect(JSON.parse(readFileSync(join(userData, 'trusted-projects.json'), 'utf8'))).toEqual([
    main,
    wt,
  ])
})
