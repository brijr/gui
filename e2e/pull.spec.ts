import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { waitFor } from './helpers/env'
import { git } from './helpers/fixtures'
import type { GuiSession } from './helpers/session'
import { expect, test } from './helpers/test'

// A branch behind its upstream says so in the toolbar, and a click pulls it, fast-forward only
// (src/main/pull.ts).

/** The user comes back to the window. */
const comeBack = (session: GuiSession) =>
  session.app.evaluate(({ BrowserWindow }) => {
    for (const win of BrowserWindow.getAllWindows()) win.emit('focus')
  })

test('the toolbar shows how far the branch is behind, and a click pulls', async ({ launch }) => {
  const session = await launch({ fixture: 'vite' })
  const { root, base } = session.fixture
  await session.waitForPreview()
  const button = session.chrome.getByRole('button', { name: /^\d+ behind$/ })
  await expect(button).toHaveCount(0)

  // Someone else pushes two commits.
  const remote = join(base, 'remote.git')
  const theirs = join(base, 'theirs')
  const branch = git(root, 'branch', '--show-current').trim()
  git(base, 'clone', '--quiet', '--bare', root, remote)
  git(root, 'remote', 'add', 'origin', remote)
  git(root, 'fetch', '--quiet', 'origin')
  git(root, 'branch', '--quiet', `--set-upstream-to=origin/${branch}`)
  git(base, 'clone', '--quiet', remote, theirs)
  for (const text of ['one', 'two']) {
    writeFileSync(join(theirs, 'news.txt'), text)
    git(theirs, 'add', 'news.txt')
    git(theirs, 'commit', '--quiet', '-m', text)
  }
  git(theirs, 'push', '--quiet')

  await comeBack(session)
  await expect(button).toHaveText('2 behind')
  await button.click()
  await expect(button).toHaveCount(0)
  await waitFor(async () => (await session.state()).branch?.pulling === false, 'the pull to end')
  expect(readFileSync(join(root, 'news.txt'), 'utf8')).toBe('two')
  expect(git(root, 'rev-parse', 'HEAD')).toBe(git(theirs, 'rev-parse', 'HEAD'))
})
