import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { BranchStatus } from '../src/shared/types'
import { sleep, waitFor } from './helpers/env'
import { git } from './helpers/fixtures'
import { type GitRemote, serveRepository } from './helpers/git-remote'
import type { GuiSession } from './helpers/session'
import { expect, test } from './helpers/test'
import { ask, installToolAgent } from './helpers/tool-agent'

// New commits on the branch's remote show after its name in the toolbar, as an arrow and their
// number (src/renderer/src/app/pull-button.tsx), and a click brings them in, fast-forward only
// (src/main/pull.ts).

const remotes: GitRemote[] = []
test.afterEach(async () => {
  for (const remote of remotes.splice(0)) await remote.close()
})

/** The user comes back to the window. */
const comeBack = (session: GuiSession) =>
  session.app.evaluate(({ BrowserWindow }) => {
    for (const win of BrowserWindow.getAllWindows()) win.emit('focus')
  })

const button = (session: GuiSession, name: string) =>
  session.chrome.getByRole('button', { name, exact: true })

/** The project's branch follows one at a web address, that someone else pushes to. */
async function remoteFor({ root, base }: GuiSession['fixture']) {
  const bare = join(base, 'remote.git')
  const theirs = join(base, 'theirs')
  const branch = git(root, 'branch', '--show-current').trim()
  git(base, 'clone', '--quiet', '--bare', root, bare)
  git(root, 'remote', 'add', 'origin', bare)
  git(root, 'fetch', '--quiet', 'origin')
  git(root, 'branch', '--quiet', `--set-upstream-to=origin/${branch}`)
  git(base, 'clone', '--quiet', bare, theirs)
  // Gui looks for new commits by itself only at an address like this one.
  const remote = await serveRepository(base)
  remotes.push(remote)
  git(bare, 'update-server-info')
  git(root, 'remote', 'set-url', 'origin', `${remote.url}/remote.git`)
  const push = (...texts: string[]) => {
    for (const text of texts) {
      writeFileSync(join(theirs, 'news.txt'), text)
      git(theirs, 'add', 'news.txt')
      git(theirs, 'commit', '--quiet', '-m', text)
    }
    git(theirs, 'push', '--quiet')
    git(bare, 'update-server-info')
  }
  return { remote, theirs, branch, push }
}

/** Every change of the branch from here on, as the toolbar hears of it. */
async function watchBranch({ chrome }: GuiSession) {
  await chrome.evaluate(() => {
    const seen: BranchStatus[] = []
    ;(window as unknown as { branches: BranchStatus[] }).branches = seen
    window.gui.onState(({ branch }) => {
      if (branch) seen.push(branch)
    })
  })
  return () =>
    chrome.evaluate(() =>
      (window as unknown as { branches: BranchStatus[] }).branches
        .map(({ pulling, behind }) => `${pulling ? 'getting' : 'at rest'} ${behind}`)
        .filter((each, i, all) => each !== all[i - 1]),
    )
}

/** Every name the commits' button has from here on. */
async function watchButton({ chrome }: GuiSession) {
  await chrome.evaluate(() => {
    const seen: string[] = []
    ;(window as unknown as { names: string[] }).names = seen
    new MutationObserver(() => {
      const name = document.querySelector('[data-pull]')?.getAttribute('aria-label')
      if (name && name !== seen.at(-1)) seen.push(name)
    }).observe(document.body, { subtree: true, childList: true, attributes: true })
  })
  return () => chrome.evaluate(() => (window as unknown as { names: string[] }).names)
}

/** Opens `folder` in the tab shown, from the system's own dialog. */
async function openFolder(session: GuiSession, folder: string) {
  await session.app.evaluate(({ dialog }, path) => {
    const chosen = async () => ({ canceled: false, filePaths: [path] })
    dialog.showOpenDialog = chosen as typeof dialog.showOpenDialog
  }, folder)
  await session.chrome.evaluate(() => void window.gui.openProject())
  await waitFor(async () => (await session.state()).project?.root === folder, 'the folder to open')
}

/** Where the toolbar's own controls are: the project button's left edge, and the address field. */
const places = (session: GuiSession) =>
  session.chrome.evaluate(() => {
    const box = (selector: string) => document.querySelector(selector)?.getBoundingClientRect()
    const field = box('header form')
    return { project: box('header button')?.left, field: [field?.left, field?.right] }
  })

/** The commits' button at rest: how wide it is. */
const width = (session: GuiSession) =>
  waitFor(
    () =>
      session.chrome.evaluate(() => {
        const el = document.querySelector<HTMLElement>('[data-pull]')
        return document.querySelector('header [data-fit-to]') ? null : el?.offsetWidth
      }),
    'the button at rest',
  )

test('new commits show after the branch, and a click brings them in', async ({ launch }) => {
  const session = await launch({ fixture: 'vite' })
  const { root } = session.fixture
  await session.waitForPreview()
  // Commits that arrive while the pointer is over the project button wait for it to go.
  await session.chrome.mouse.move(600, 300)
  await expect(session.chrome.locator('[data-pull]')).toHaveCount(0)
  const before = await places(session)

  const { remote, theirs, branch, push } = await remoteFor(session.fixture)
  push('one', 'two')
  await comeBack(session)
  const get = button(session, 'Get 2 commits')
  await expect(get).toBeVisible()
  await expect(get).toHaveAttribute(
    'title',
    `2 new commits on ${branch}\nClick to bring them into your project`,
  )
  const closed = await width(session)
  expect(closed).toBeLessThan(48)
  expect(await places(session)).toEqual(before)
  // Asked once: coming back again within five minutes only counts.
  const asked = remote.asked()
  await comeBack(session)
  await sleep(1000)
  expect(remote.asked()).toBe(asked)

  // Pointed at, it opens to its words, and nothing else in the bar moves.
  await get.hover()
  await waitFor(async () => (await width(session)) > closed + 40, 'its words')
  expect(await places(session)).toEqual(before)

  await get.click()
  // It says they're in, then goes.
  await expect(button(session, 'Got 2 commits')).toBeVisible()
  await expect(session.chrome.locator('header [role=status]', { hasText: 'Got' })).toHaveCount(1)
  await expect(session.chrome.locator('[data-pull]')).toHaveCount(0)
  expect(await places(session)).toEqual(before)
  await waitFor(async () => (await session.state()).branch?.pulling === false, 'the pull to end')
  expect(readFileSync(join(root, 'news.txt'), 'utf8')).toBe('two')
  expect(git(root, 'rev-parse', 'HEAD')).toBe(git(theirs, 'rev-parse', 'HEAD'))
})

test('a click while Gui is looking waits for that, and says how many really came in', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  const { root } = session.fixture
  await session.waitForPreview()
  await session.chrome.mouse.move(600, 300)
  const { remote, theirs, push } = await remoteFor(session.fixture)
  push('one', 'two')
  await comeBack(session)
  const get = button(session, 'Get 2 commits')
  await expect(get).toBeVisible()

  await session.app.evaluate(() => {
    const now = Date.now.bind(Date)
    Date.now = () => now() + 10 * 60_000
  })
  push('three')
  remote.hold()
  await comeBack(session)
  await remote.waiting()
  const branches = await watchBranch(session)
  await get.click()
  await sleep(500)
  expect(existsSync(join(root, 'news.txt'))).toBe(false)
  remote.release()
  await expect(button(session, 'Got 3 commits')).toBeVisible()
  await expect(session.chrome.locator('[data-pull]')).toHaveCount(0)
  // The end of it and its count come in one step.
  expect(await branches()).toEqual(['getting 2', 'getting 3', 'at rest 0'])
  expect(readFileSync(join(root, 'news.txt'), 'utf8')).toBe('three')
  expect(git(root, 'rev-parse', 'HEAD')).toBe(git(theirs, 'rev-parse', 'HEAD'))
  expect(await session.consentPrompts()).toEqual([])
})

test('from the keyboard, new commits open to their words, and the project button is next', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  await session.chrome.mouse.move(600, 300)
  const { push } = await remoteFor(session.fixture)
  push('one')
  await comeBack(session)
  const get = button(session, 'Get 1 commit')
  await expect(get).toBeVisible()
  const closed = await width(session)

  // Linux has Gui's own menu button before it.
  const project = session.chrome
    .locator('header [aria-haspopup="menu"]:not([aria-label="Menu"])')
    .first()
  await project.focus()
  await session.chrome.keyboard.press('Tab')
  await expect(get).toBeFocused()
  await waitFor(async () => (await width(session)) > closed + 40, 'its words')
  await session.chrome.keyboard.press('Enter')
  await expect(session.chrome.locator('[data-pull]')).toHaveCount(0)
  await expect(project).toBeFocused()
})

test('commits that can’t be brought in leave the button as it was', async ({ launch }) => {
  const session = await launch({ fixture: 'vite' })
  const { root } = session.fixture
  await session.waitForPreview()
  await session.chrome.mouse.move(600, 300)
  const { push } = await remoteFor(session.fixture)
  push('theirs')
  // The user's own file is where the new one would go.
  writeFileSync(join(root, 'news.txt'), 'mine')
  await session.declineConsentDialogs()
  await comeBack(session)
  const get = button(session, 'Get 1 commit')
  await get.click()
  const [why] = await waitFor(async () => {
    const prompts = await session.consentPrompts()
    return prompts.length > 0 ? prompts : null
  }, 'why not')
  expect(why?.message).toBe('Your own changes are in the way')
  expect(why?.detail).toContain('news.txt')
  await expect(get).toBeVisible()
  await expect(button(session, 'Got 1 commit')).toHaveCount(0)
  expect(readFileSync(join(root, 'news.txt'), 'utf8')).toBe('mine')
})

test('closing the project while it gets new commits leaves its files alone', async ({ launch }) => {
  const session = await launch({ fixture: 'vite' })
  const { root } = session.fixture
  await session.waitForPreview()
  await session.chrome.mouse.move(600, 300)
  const { remote, push } = await remoteFor(session.fixture)
  push('one')
  await comeBack(session)
  const get = button(session, 'Get 1 commit')
  await expect(get).toBeVisible()
  const before = git(root, 'rev-parse', 'HEAD')
  const [tab] = (await session.state()).tabs
  remote.hold()
  await get.click()
  await remote.waiting()
  await session.chrome.evaluate(() => window.gui.newTab())
  await session.chrome.evaluate((id) => window.gui.closeTab(id), tab?.id ?? '')
  await waitFor(async () => (await session.state()).tabs.length === 1, 'the tab to close')
  remote.release()
  await sleep(2000)
  expect(existsSync(join(root, 'news.txt'))).toBe(false)
  expect(git(root, 'rev-parse', 'HEAD')).toBe(before)
  expect(git(root, 'status', '--porcelain').trim()).toBe('')
  expect(await session.consentPrompts()).toEqual([])
})

test('an agent in another tab waits for new commits, and undoing its work keeps them', async ({
  launch,
}) => {
  test.skip(process.platform === 'win32', 'a shell script stands in for a slow download')
  const session = await launch({ fixture: 'vite' })
  const { root, base } = session.fixture
  await session.waitForPreview()
  await session.declineConsentDialogs()
  await session.chrome.mouse.move(600, 300)
  await installToolAgent(session)
  const site = join(root, 'site')
  mkdirSync(site)
  const pages = (text: string, folder = site) => {
    for (const name of ['a', 'z']) writeFileSync(join(folder, `${name}.html`), text)
  }
  pages('old')
  git(root, 'add', 'site')
  git(root, 'commit', '--quiet', '-m', 'site')
  const { theirs, push } = await remoteFor(session.fixture)
  pages('new', join(theirs, 'site'))
  git(theirs, 'add', 'site')
  push('one')
  // Git is at z.html for as long as the test likes, as with a large file it has to download.
  const [slow, go] = [join(base, 'slow'), join(base, 'go')]
  writeFileSync(join(root, '.git/info/attributes'), 'site/z.html filter=slow\n')
  const wait = `touch ${slow}; while [ ! -e ${go} ]; do sleep 0.1; done; cat`
  git(root, 'config', 'filter.slow.smudge', `sh -c '${wait}'`)
  git(root, 'config', 'filter.slow.clean', 'cat')

  // Another tab, on a folder of the same repository.
  const [first] = (await session.state()).tabs
  await session.chrome.evaluate(() => window.gui.newTab())
  await openFolder(session, site)
  await session.agreeOnCard()
  await session.chrome.evaluate(() => window.gui.setAgent('grok'))
  const second = await waitFor(async () => {
    const chats = session.app.windows().filter((page) => page.url().includes('chat.html'))
    for (const page of chats) {
      if (page === session.chat) continue
      const chat = await page.evaluate(() => window.gui.getChat()).catch(() => null)
      if (chat?.meta.agentId === 'grok') return page
    }
    return null
  }, 'the other tab’s chat')
  const turn = async () => (await second.evaluate(() => window.gui.getChat())).turns[0]

  await session.chrome.evaluate((id) => window.gui.selectTab(id), first?.id ?? '')
  await comeBack(session)
  await button(session, 'Get 1 commit').click()
  await waitFor(() => existsSync(slow), 'git to be at the files')
  const steps = JSON.stringify([{ write: { path: 'mine.html', text: 'mine' } }])
  expect(await second.evaluate((text) => window.gui.send(text), `TOOLS ${steps}`)).toBe(true)
  await waitFor(async () => (await turn())?.items.length, 'word that it waits')
  await sleep(1500)
  expect((await turn())?.items).toMatchObject([
    { kind: 'notice', text: 'Waiting for the new commits to come in.' },
  ])
  expect(existsSync(join(site, 'mine.html'))).toBe(false)
  writeFileSync(go, '')
  await expect(button(session, 'Got 1 commit')).toBeVisible()
  const done = await waitFor(async () => {
    const now = await turn()
    return now?.status === 'done' ? now : null
  }, 'the agent to finish')
  expect(done.changes?.map(({ path }) => path)).toEqual(['mine.html'])
  await second.evaluate((id) => window.gui.restoreTurn(id), done.id)
  expect(existsSync(join(site, 'mine.html'))).toBe(false)
  for (const name of ['a', 'z']) {
    expect(readFileSync(join(site, `${name}.html`), 'utf8')).toBe('new')
  }
  expect(git(root, 'status', '--porcelain').trim()).toBe('')
})

test('a hook that hangs holds up neither the chat nor closing and opening the project', async ({
  launch,
}) => {
  test.skip(process.platform === 'win32', 'the hook is a shell script')
  const session = await launch({ fixture: 'vite' })
  const { root, base } = session.fixture
  await session.waitForPreview()
  await session.declineConsentDialogs()
  await session.chrome.mouse.move(600, 300)
  await installToolAgent(session)
  const { push } = await remoteFor(session.fixture)
  const [hook, pid] = [join(root, '.git/hooks/post-merge'), join(base, 'pid')]
  writeFileSync(hook, `#!/bin/sh\necho $$ > "${pid}"\nexec sleep 300\n`)
  chmodSync(hook, 0o755)
  push('one')
  await comeBack(session)
  await button(session, 'Get 1 commit').click()
  await expect(button(session, 'Got 1 commit')).toBeVisible()
  expect(readFileSync(join(root, 'news.txt'), 'utf8')).toBe('one')
  const running = Number(await waitFor(() => existsSync(pid) && readFileSync(pid, 'utf8'), 'it'))
  try {
    await ask(session, [{ write: { path: 'mine.txt', text: 'mine' } }])
    expect(readFileSync(join(root, 'mine.txt'), 'utf8')).toBe('mine')
    const [tab] = (await session.state()).tabs
    await session.chrome.evaluate(() => window.gui.newTab())
    await session.chrome.evaluate((id) => window.gui.closeTab(id), tab?.id ?? '')
    await waitFor(async () => (await session.state()).tabs.length === 1, 'the tab to close')
    await openFolder(session, root)
    await waitFor(async () => (await session.state()).preview.visible, 'the project to show')
    expect(process.kill(running, 0)).toBe(true)
  } finally {
    process.kill(running)
  }
})

test('commits taken back online, or for a branch left since, aren’t said to be in', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  const { root, base } = session.fixture
  await session.waitForPreview()
  await session.declineConsentDialogs()
  await session.chrome.mouse.move(600, 300)
  const { theirs, branch, push } = await remoteFor(session.fixture)
  push('one', 'two')
  await comeBack(session)
  await expect(button(session, 'Get 2 commits')).toBeVisible()
  const before = git(root, 'rev-parse', 'HEAD')
  git(theirs, 'reset', '--quiet', '--hard', 'HEAD~2')
  git(theirs, 'push', '--quiet', '--force')
  git(join(base, 'remote.git'), 'update-server-info')
  const names = await watchButton(session)
  await button(session, 'Get 2 commits').click()
  await expect(session.chrome.locator('[data-pull]')).toHaveCount(0)
  expect((await names()).at(-1)).toBe('Getting 2 commits')
  expect(git(root, 'rev-parse', 'HEAD')).toBe(before)

  // Another branch, with a new commit of its own.
  git(theirs, 'config', 'push.default', 'current')
  git(theirs, 'switch', '--quiet', '-c', 'feat')
  push('feat')
  git(theirs, 'switch', '--quiet', branch)
  push('three', 'four')
  // From the folder: this process serves the web address, and waits for git here.
  const all = '+refs/heads/*:refs/remotes/origin/*'
  git(root, 'fetch', '--quiet', join(base, 'remote.git'), all)
  git(root, 'branch', '--quiet', 'feat', before.trim())
  git(root, 'branch', '--quiet', '--set-upstream-to=origin/feat', 'feat')
  // Commits just found wait while the pointer is where the last click left it.
  await session.chrome.mouse.move(600, 300)
  await comeBack(session)
  await expect(button(session, 'Get 2 commits')).toBeVisible()
  // In the terminal, with the window still in front.
  git(root, 'switch', '--quiet', 'feat')
  await button(session, 'Get 2 commits').click()
  const refreshed = { branch: 'feat', behind: 1, pulling: false, got: false }
  await expect.poll(async () => (await session.state()).branch).toMatchObject(refreshed)
  await session.chrome.mouse.move(600, 300)
  await expect(button(session, 'Get 1 commit')).toBeVisible()
  expect((await names()).filter((name) => name.startsWith('Got'))).toEqual([])
  expect(existsSync(join(root, 'news.txt'))).toBe(false)
  for (const each of ['feat', branch]) expect(git(root, 'rev-parse', each)).toBe(before)
  expect(await session.consentPrompts()).toEqual([])
})
