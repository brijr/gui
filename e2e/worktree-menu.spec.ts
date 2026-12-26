import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { waitFor } from './helpers/env'
import { git } from './helpers/fixtures'
import { chooseFromButtonMenu } from './helpers/menus'
import { devServerPids } from './helpers/processes'
import type { GuiSession } from './helpers/session'
import { expect, test } from './helpers/test'

// The branch's name in the toolbar opens the repository's worktrees when it has more than one
// (src/main/worktrees.ts). Choosing one opens it as its folder would be: in a tab of its own,
// with the trust card and nothing run, or in the tab it's open in already.

const switcher = (session: GuiSession) =>
  session.chrome.getByRole('button', { name: /^Switch worktree/ })

/** The user comes back to the window, as from a Terminal where they made a worktree. */
const comeBack = (session: GuiSession) =>
  session.app.evaluate(({ BrowserWindow }) => {
    for (const win of BrowserWindow.getAllWindows()) win.emit('focus')
  })

test('the branch opens the worktrees, each in its own tab, trusted by the user first', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  const { root, base, userData } = session.fixture
  const before = await session.waitForPreview()
  const toolbar = session.chrome.locator('header').first()
  const project = toolbar.locator('[aria-haspopup="menu"]').first()

  // One worktree: the branch is only read, inside the project button.
  expect(before.branch).toEqual({
    branch: git(root, 'branch', '--show-current').trim(),
    worktrees: false,
    behind: 0,
    pulling: false,
    got: false,
  })
  await expect(project).toHaveAccessibleName(new RegExp(`, branch ${before.branch?.branch}$`))
  await expect(switcher(session)).toHaveCount(0)
  const resting = await project.boundingBox()

  const other = join(base, 'other')
  git(root, 'worktree', 'add', '--quiet', '-b', 'feat/other', other)
  await comeBack(session)
  await expect(switcher(session)).toHaveAccessibleName(`Switch worktree: ${before.branch?.branch}`)
  // Nothing in the bar moved, and the new button is over the branch's name, inside the old one.
  expect(await project.boundingBox()).toEqual(resting)
  const over = await switcher(session).boundingBox()
  expect(over?.width).toBeGreaterThan(20)
  expect(over?.x).toBeGreaterThan(resting?.x ?? 0)
  expect((over?.x ?? 0) + (over?.width ?? 0)).toBeLessThan(
    (resting?.x ?? 0) + (resting?.width ?? 0),
  )

  // One made while the window stays put is in the menu too: it's read as it opens.
  git(root, 'worktree', 'add', '--quiet', '--detach', join(base, 'detached'))
  const offered = await chooseFromButtonMenu(session.app, switcher(session), 'feat/other')
  expect(offered).toEqual([
    before.branch?.branch,
    git(root, 'rev-parse', 'HEAD').slice(0, 7),
    'feat/other',
  ])

  const consent = await session.consentCard()
  expect(consent.changed).toBe(false)
  const opened = await session.state()
  expect(opened.project?.root).toBe(other)
  expect(opened.tabs).toHaveLength(2)
  expect(opened.devServer.status).toBe('idle')
  expect(opened.preview.visible).toBe(false)
  expect(devServerPids(other)).toEqual([])
  expect(existsSync(join(other, 'node_modules'))).toBe(false)
  expect(JSON.parse(readFileSync(join(userData, 'trusted-projects.json'), 'utf8'))).toEqual([root])
  // Not trusted yet: git doesn't run there, so its branch is only read.
  expect(opened.branch).toEqual({
    branch: 'feat/other',
    worktrees: false,
    behind: 0,
    pulling: false,
    got: false,
  })
  await expect(switcher(session)).toHaveCount(0)

  // The first tab carried on, and choosing the same worktree there goes to its tab.
  const [first, second] = opened.tabs
  await session.chrome.evaluate((id) => window.gui.selectTab(id), first?.id ?? '')
  await waitFor(async () => (await session.state()).activeTab === first?.id, 'the first tab')
  const back = await session.state()
  expect(back.devServer.status).toBe('running')
  expect(back.preview.visible).toBe(true)
  await chooseFromButtonMenu(session.app, switcher(session), 'feat/other')
  await waitFor(async () => (await session.state()).activeTab === second?.id, 'the same tab')
  expect((await session.state()).tabs.map(({ id }) => id)).toEqual([first?.id, second?.id])
})
