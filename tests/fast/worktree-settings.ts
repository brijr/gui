import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { remove } from './remove'

let userData = ''
mock.module('electron', () => ({ app: { getPath: () => userData } }))

const { getStartCommand, listStartCommands, resolveProject, saveStartCommand } = await import(
  '../../src/main/start-commands'
)
const { isAutoApprove, setAutoApprove } = await import('../../src/main/auto-approve')
const { flushPrefsSync, getPrefs } = await import('../../src/main/prefs')
const { agreedScripts, isOwnAppPick, scriptsOf, startChanged } = await import(
  '../../src/main/start-scripts'
)
const { isTrusted, trust } = await import('../../src/main/trust')
const { lookupProjectSetting } = await import('../../src/main/worktree')

let base = ''
let main = ''
let wt = ''
let wtFollower = ''
let legacyAsk = ''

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

beforeAll(() => {
  base = mkdtempSync(join(realpathSync(tmpdir()), 'gui-wt-settings-'))
  userData = join(base, 'user-data')
  mkdirSync(userData, { recursive: true })
  const rawMain = join(base, 'repo')
  const rawWt = join(base, 'repo-wt')
  const rawFollower = join(base, 'repo-wt-follower')
  mkdirSync(join(rawMain, 'apps', 'web'), { recursive: true })
  mkdirSync(join(rawMain, 'apps', 'docs'), { recursive: true })
  writeFileSync(
    join(rawMain, 'package.json'),
    JSON.stringify({ name: 'mono', private: true, workspaces: ['apps/*'] }),
  )
  writeFileSync(
    join(rawMain, 'apps', 'web', 'package.json'),
    JSON.stringify({ name: 'web', scripts: { dev: 'vite' }, dependencies: { vite: '7' } }),
  )
  writeFileSync(
    join(rawMain, 'apps', 'docs', 'package.json'),
    JSON.stringify({ name: 'docs', scripts: { dev: 'astro dev' }, dependencies: { astro: '5' } }),
  )
  git(rawMain, 'init', '--quiet')
  git(rawMain, 'add', '-A')
  git(rawMain, 'commit', '--quiet', '-m', 'init')
  git(rawMain, 'worktree', 'add', '--quiet', '-b', 'wt-branch', rawWt)
  git(rawMain, 'worktree', 'add', '--quiet', '-b', 'wt-follower', rawFollower)
  main = realpathSync(rawMain)
  wt = realpathSync(rawWt)
  wtFollower = realpathSync(rawFollower)
  legacyAsk = join(base, 'legacy-ask-project')
  mkdirSync(legacyAsk, { recursive: true })
  legacyAsk = realpathSync(legacyAsk)
  // Seed a pre-existing prefs.json with `askRoots` and no `autoRoots` field.
  writeFileSync(join(userData, 'prefs.json'), JSON.stringify({ askRoots: [legacyAsk] }, null, 2))
})

afterAll(async () => {
  flushPrefsSync()
  await remove(base)
})

describe('worktree settings inheritance', () => {
  test('linked worktrees inherit custom start commands, support overrides, and honor Use detected', async () => {
    const mainStart = { command: 'bun run dev:custom', dir: 'apps/web', url: null }
    await saveStartCommand(main, mainStart)
    expect(await getStartCommand(wt)).toEqual(mainStart)

    // Worktree override takes precedence without mutating main.
    const wtStart = { command: 'bun run dev:wt', dir: null, url: 'http://localhost:4000/' }
    await saveStartCommand(wt, wtStart)
    expect(await getStartCommand(wt)).toEqual(wtStart)
    expect(await getStartCommand(main)).toEqual(mainStart)

    // "Use detected" (null) on the worktree opts out instead of snapping back to main's command,
    // and never appears as a bogus null entry in listStartCommands.
    await saveStartCommand(wt, null)
    expect(await getStartCommand(wt)).toBeNull()
    expect(await getStartCommand(main)).toEqual(mainStart)
    expect(await listStartCommands()).toEqual([{ root: main, start: mainStart }])

    // Cleanup main.
    await saveStartCommand(main, null)
    expect(await getStartCommand(main)).toBeNull()
  })

  test('does not inherit a start command whose subfolder does not exist in the worktree', async () => {
    mkdirSync(join(main, 'only-in-main'), { recursive: true })
    await saveStartCommand(main, { command: 'bun dev', dir: 'only-in-main', url: null })
    expect(await getStartCommand(wtFollower)).toBeNull()
    await saveStartCommand(main, null)
  })

  test('new untrusted worktree with a start command inherited from trusted main stays untrusted', async () => {
    const mainStart = { command: 'bun run custom-server', dir: null, url: null }
    await trust(main)
    await saveStartCommand(main, mainStart)

    expect(await isTrusted(main)).toBe(true)
    expect(await isTrusted(wtFollower)).toBe(false)

    const { project } = await resolveProject(wtFollower, null)
    expect(project.devCommand).toBe('bun run custom-server')
    expect(project.custom).toEqual(mainStart)

    await saveStartCommand(main, null)
  })

  test('Ask/Auto is inherited when unset on a worktree, and toggling a worktree never changes main', () => {
    // Pre-existing askRoots entries (with no autoRoots field on disk) keep their meaning.
    expect(isAutoApprove(legacyAsk)).toBe(false)
    expect(getPrefs().autoRoots).toEqual([])

    // No own choice: follows main, including as main changes later.
    expect(isAutoApprove(main)).toBe(true)
    expect(isAutoApprove(wtFollower)).toBe(true)

    setAutoApprove(main, false)
    expect(isAutoApprove(main)).toBe(false)
    expect(isAutoApprove(wtFollower)).toBe(false)

    setAutoApprove(main, true)
    expect(isAutoApprove(main)).toBe(true)
    expect(isAutoApprove(wtFollower)).toBe(true)

    // Auto on in a worktree leaves main (and other worktrees with no own choice) on Ask.
    setAutoApprove(main, false)
    expect(isAutoApprove(wt)).toBe(false)
    expect(isAutoApprove(wtFollower)).toBe(false)

    setAutoApprove(wt, true)
    expect(isAutoApprove(wt)).toBe(true)
    expect(isAutoApprove(main)).toBe(false)
    expect(isAutoApprove(wtFollower)).toBe(false)
    expect(getPrefs().askRoots).toContain(main)
    expect(getPrefs().autoRoots).toContain(wt)

    // Ask in a worktree leaves main on Auto.
    setAutoApprove(main, true)
    expect(isAutoApprove(main)).toBe(true)
    expect(isAutoApprove(wtFollower)).toBe(true)

    setAutoApprove(wt, false)
    expect(isAutoApprove(wt)).toBe(false)
    expect(isAutoApprove(main)).toBe(true)
    expect(isAutoApprove(wtFollower)).toBe(true)
    expect(getPrefs().askRoots).toContain(wt)
    expect(getPrefs().autoRoots).not.toContain(wt)

    // Reset worktree to Auto leaves main untouched too.
    setAutoApprove(wt, true)
    expect(isAutoApprove(wt)).toBe(true)
    expect(isAutoApprove(main)).toBe(true)
  })

  test('an inherited monorepo app pick selects the app to show, but does not count as consent', async () => {
    const apps: Record<string, string> = { [main]: 'apps/docs' }
    // Inherited app selection works for choosing which app to show:
    expect(lookupProjectSetting(apps, wt)).toBe('apps/docs')

    // In a worktree already trusted for apps/web, switching main's remembered app to apps/docs
    // must NOT count as consent to run apps/docs's script from the worktree's branch.
    const { project: webProject } = await resolveProject(wt, 'apps/web')
    const saved = agreedScripts(await scriptsOf(webProject, false), false, null)

    const { project: docsProject } = await resolveProject(
      wt,
      lookupProjectSetting(apps, wt) ?? null,
    )
    expect(docsProject.appDir).toBe('apps/docs')
    const docsNow = await scriptsOf(docsProject, false)

    expect(isOwnAppPick(apps, wt, docsProject.appDir)).toBe(false)
    expect(
      startChanged(docsProject, docsNow, saved, isOwnAppPick(apps, wt, docsProject.appDir)),
    ).toBe(true)

    // Only once the user picks apps/docs on the worktree itself does it count as their pick.
    apps[wt] = 'apps/docs'
    expect(isOwnAppPick(apps, wt, docsProject.appDir)).toBe(true)
    expect(
      startChanged(docsProject, docsNow, saved, isOwnAppPick(apps, wt, docsProject.appDir)),
    ).toBe(false)
  })
})
