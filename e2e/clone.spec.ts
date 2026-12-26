import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { type AddressInfo, createServer, type Socket } from 'node:net'
import { join } from 'node:path'
import { sleep, waitFor } from './helpers/env'
import type { GuiSession, LaunchOptions } from './helpers/session'
import { expect, test } from './helpers/test'

// Clone… on the start screen, stopped while it copies. No real host is asked: git's own settings
// send ada's repositories to a server here that accepts and says nothing, and bee's to a folder.

/** The typed address, whose copy never gets further than the connection. */
const SILENT = 'ada/quiet-site'

const leaves = (name: string) => `node -e "require('fs').writeFileSync('ran-${name}', '')"`
/** bee/app's scripts, each of which leaves a file when it runs */
const APP = { postinstall: leaves('install'), predev: leaves('before'), dev: leaves('dev') }

async function launchWithRemotes(launch: (options: LaunchOptions) => Promise<GuiSession>) {
  const connections = new Set<Socket>()
  const server = createServer((socket) => {
    connections.add(socket)
    socket.resume()
    socket.on('error', () => undefined)
    socket.on('close', () => connections.delete(socket))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  const config = test.info().outputPath('gitconfig')
  const remotes = test.info().outputPath('remotes')
  writeFileSync(
    config,
    [
      `[url "http://127.0.0.1:${port}/ada/"]`,
      '\tinsteadOf = https://github.com/ada/',
      `[url "file://${remotes}/bee/"]`,
      '\tinsteadOf = https://github.com/bee/',
      '[user]\n\tname = Test\n\temail = test@test.invalid\n',
    ].join('\n'),
  )
  const env = { GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1' }
  const host = (name: string, file: string, content: string) => {
    const repo = join(remotes, 'bee', `${name}.git`)
    mkdirSync(repo, { recursive: true })
    writeFileSync(join(repo, file), content)
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: repo, env: { ...process.env, ...env }, stdio: 'pipe' })
    git('init', '--quiet', '--initial-branch=main')
    git('add', '-A')
    git('commit', '--quiet', '-m', 'one')
  }
  host('site', 'index.html', '<!doctype html><h1>Site</h1>')
  host('app', 'package.json', JSON.stringify({ scripts: APP, workspaces: [] }))

  const session = await launch({ fixture: 'vite', open: 'recent', env })
  const parent = join(session.fixture.base, 'copies')
  mkdirSync(parent)
  const { chrome, app } = session
  /** Answers the folder picker from now on: at once, or when `answer` is called (`stays`). */
  const picker = async (stays = false) => {
    await app.evaluate(
      ({ dialog }, { parent, stays }) => {
        const answered = new Promise<void>((resolve) => {
          Object.assign(globalThis, { guiAnswerPicker: resolve, guiPickerAsked: false })
          if (!stays) resolve()
        })
        dialog.showOpenDialog = (async () => {
          Object.assign(globalThis, { guiPickerAsked: true })
          await answered
          return { canceled: false, filePaths: [parent] }
        }) as typeof dialog.showOpenDialog
      },
      { parent, stays },
    )
    return {
      asked: () =>
        app.evaluate(() => (globalThis as unknown as { guiPickerAsked: boolean }).guiPickerAsked),
      answer: () =>
        app.evaluate(() =>
          (globalThis as unknown as { guiAnswerPicker(): void }).guiAnswerPicker(),
        ),
    }
  }
  await picker()
  const form = {
    open: () => chrome.getByRole('button', { name: 'Clone…', exact: true }).click(),
    heading: chrome.getByRole('heading', { name: 'Clone a repository' }),
    field: chrome.getByLabel('GitHub repository', { exact: true }),
    clone: chrome.locator('form').getByRole('button', { name: 'Clone…', exact: true }),
    cancel: chrome.locator('form').getByRole('button', { name: 'Cancel', exact: true }),
    alert: chrome.locator('form').getByRole('alert'),
  }
  /** The form while git waits for the silent server. */
  const copying = async () => {
    await form.clone.click()
    await waitFor(() => connections.size === 1, 'git to connect')
    expect(readdirSync(parent)).toEqual(['quiet-site'])
    await expect(form.clone).toHaveAttribute('aria-busy', 'true')
  }
  /** Git is gone, its folder too, and the form is as it was, with nothing said. */
  const stopped = async () => {
    await expect(form.clone).not.toHaveAttribute('aria-busy', 'true')
    expect(readdirSync(parent)).toEqual([])
    await waitFor(() => connections.size === 0, 'git to end')
    await expect(form.field).toHaveValue(SILENT)
    await expect(form.field).toBeEditable()
    await expect(form.alert).toHaveCount(0)
  }
  return {
    session,
    parent,
    form,
    picker,
    copying,
    stopped,
    connections,
    close: () => server.close(),
  }
}

test('Cancel and Escape stop a clone and leave the form as it was; once more leaves it', async ({
  launch,
}) => {
  const remotes = await launchWithRemotes(launch)
  const { session, parent, form, picker, copying, stopped, connections } = remotes
  const { chrome } = session
  await form.open()
  await form.field.fill(SILENT)

  await copying()
  await expect(form.cancel).toBeEnabled()
  await session.shot('copying')
  await form.cancel.click()
  await stopped()

  await copying()
  await form.field.press('Escape')
  await stopped()
  await expect(form.field).toBeFocused()

  // While it's asked where to put it: the answer that comes later starts nothing.
  const choosing = await picker(true)
  await form.clone.click()
  await expect.poll(choosing.asked).toBe(true)
  await form.cancel.click()
  await stopped()
  await choosing.answer()
  await picker()
  // Time for a git that shouldn't start.
  await sleep(500)
  expect(readdirSync(parent)).toEqual([])
  expect(connections.size).toBe(0)

  // Something of the person's in the folder stays, and is said with its place.
  await copying()
  writeFileSync(join(parent, 'quiet-site', 'notes.txt'), 'mine')
  await form.cancel.click()
  await expect(form.alert).toContainText('there’s something of yours in it')
  await expect(form.alert).toContainText(join(parent, 'quiet-site'))
  expect(readdirSync(join(parent, 'quiet-site'))).toEqual(['notes.txt'])
  await session.shot('left')

  // Nothing copies now, so it leaves the form, the keyboard on the button it came from.
  await form.field.press('Escape')
  await expect(form.heading).toBeHidden()
  await expect(chrome.getByRole('button', { name: 'Clone…', exact: true })).toBeFocused()

  // One that isn't stopped opens, as ever.
  await form.open()
  await form.field.fill('bee/site')
  await form.clone.click()
  const site = join(parent, 'site')
  await waitFor(async () => (await session.state()).project?.root === site, 'the project')
  expect(existsSync(join(site, 'index.html'))).toBe(true)
  remotes.close()
})

test('a clone asks before it runs, also where a project you trusted used to be', async ({
  launch,
}) => {
  const remotes = await launchWithRemotes(launch)
  const { session, parent, form } = remotes
  const root = join(parent, 'app')
  // Agreed to long ago, in a folder that's gone.
  const trusted = join(session.fixture.userData, 'trusted-projects.json')
  writeFileSync(trusted, JSON.stringify([session.fixture.root, root]))
  await form.open()
  await form.field.fill('bee/app')
  await form.clone.click()
  await waitFor(async () => (await session.state()).project?.root === root, 'the project')
  const card = await session.consentCard()
  expect(card).toMatchObject({ action: 'install', changed: false })
  for (const [name, script] of Object.entries(APP))
    expect(card.details).toContainEqual({ text: `${name}: ${script}`, script: true })
  await sleep(1_000)
  expect(readdirSync(root).sort()).toEqual(['.git', 'package.json'])
  expect(JSON.parse(readFileSync(trusted, 'utf8'))).toEqual([session.fixture.root])
  remotes.close()
})

test('closing the tab, or quitting, ends its clone and removes the folder', async ({ launch }) => {
  const remotes = await launchWithRemotes(launch)
  const { session, parent, form, copying, connections } = remotes
  const { chrome } = session
  await chrome.evaluate(() => window.gui.newTab())
  await form.open()
  await form.field.fill(SILENT)
  await copying()
  const { activeTab } = await session.state()
  await chrome.evaluate((id) => window.gui.closeTab(id), activeTab)
  await waitFor(() => connections.size === 0, 'git to end')
  await waitFor(() => readdirSync(parent).length === 0, 'the folder to go')
  const { tabs, project } = await session.state()
  expect(tabs).toHaveLength(1)
  expect(project).toBeNull()

  await form.open()
  await form.field.fill(SILENT)
  await copying()
  await session.close()
  // Gone before Gui is.
  expect(readdirSync(parent)).toEqual([])
  await waitFor(() => connections.size === 0, 'git to end')
  remotes.close()
})

test('a new project being made can’t be cancelled from its form', async ({ launch }) => {
  const remotes = await launchWithRemotes(launch)
  const { session, form, picker, parent } = remotes
  const { chrome } = session
  const choosing = await picker(true)
  await chrome.getByRole('button', { name: 'New project…', exact: true }).click()
  await chrome.getByLabel('Project name', { exact: true }).fill('my-app')
  await chrome.getByRole('button', { name: 'Create…', exact: true }).click()
  await expect.poll(choosing.asked).toBe(true)
  await expect(form.cancel).toBeDisabled()
  await chrome.getByLabel('Project name', { exact: true }).press('Escape')
  await expect(chrome.getByRole('heading', { name: 'New project', exact: true })).toBeVisible()
  await choosing.answer()
  await waitFor(() => existsSync(join(parent, 'my-app')), 'the project')
  remotes.close()
})
