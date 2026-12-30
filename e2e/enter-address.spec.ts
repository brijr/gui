import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { inPage } from './helpers/ended-page'
import { sleep, waitFor } from './helpers/env'
import { namedSites, siteArgs } from './helpers/named-site'
import { devServerPids } from './helpers/processes'
import type { GuiSession } from './helpers/session'
import { expect, test } from './helpers/test'

// Someone who starts their app themselves (Docker, a virtual machine, Herd) says where it runs on
// the first card a project shows, and that's the last question. The name and the server behind it
// are the test's own (helpers/named-site.ts).

const closers: (() => unknown)[] = []
test.afterEach(async () => {
  for (const close of closers.splice(0)) await close()
})

const canvas = (session: GuiSession) => session.chrome.getByRole('main')
const button = (session: GuiSession, name: string) =>
  canvas(session).getByRole('button', { name, exact: true })
const field = (session: GuiSession) => canvas(session).getByLabel('Address', { exact: true })
const SEES = 'Your agent can see and use it.'
const TRUSTS = 'Only connect projects you trust.'

/** What Gui keeps in `file`, by project; null when it keeps nothing. */
const kept = (session: GuiSession, file: string) => {
  const path = join(session.fixture.userData, file)
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null
}

async function openProject(session: GuiSession, root: string) {
  await session.chrome.evaluate((path) => window.gui.openRecent(path), root)
  const opened = async () => (await session.state()).project?.root === root
  await waitFor(opened, 'the project to open')
}

test('Enter address is one field, and Connect is the only yes: nothing is asked after it', async ({
  launch,
}) => {
  const sites = await namedSites({ 'myapp.test': { html: '<h1>My own app</h1>' } })
  closers.push(sites.close)
  const session = await launch({
    fixture: 'vite',
    trusted: false,
    open: 'recent',
    args: siteArgs(sites, [], ['elsewhere.test']),
  })
  await session.declineConsentDialogs()
  const { root } = session.fixture
  const url = sites.url('myapp.test')
  await openProject(session, root)
  const consent = await session.consentCard()
  await expect(button(session, 'Start dev server')).toBeVisible()
  await session.shot('start')

  // Back, by its button or Escape, is to the same card and the button that led here.
  for (const back of ['Back', 'Escape']) {
    await button(session, 'Enter address').click()
    await expect(field(session)).toBeFocused()
    if (back === 'Back') await button(session, 'Back').click()
    else await field(session).press('Escape')
    await expect(button(session, 'Enter address')).toBeFocused()
  }

  // What Connect agrees to is there to read before anything is typed, and Gui typed nothing.
  await button(session, 'Enter address').click()
  await expect(canvas(session)).toContainText('Where is gui-e2e-vite running?')
  await expect(canvas(session)).toContainText(SEES)
  await expect(canvas(session)).toContainText(TRUSTS)
  await expect(field(session)).toHaveValue('')
  await expect(button(session, 'Connect')).toBeDisabled()
  await session.shot('address')

  // The chat's page, which shows what an agent wrote, can't press it.
  const pressed = await session.chat.evaluate(
    (address) =>
      window.gui.connectApp(address, true).then(
        () => 'connected',
        (error: Error) => error.message,
      ),
    url,
  )
  expect(pressed).toContain('only from Gui’s own UI')

  // Nor does an address Gui refuses count: it says why, and nothing is kept, trusted or started.
  await field(session).fill('http://elsewhere.test:3000')
  await button(session, 'Connect').click()
  await expect(canvas(session)).toContainText('elsewhere.test leads somewhere else.')
  await session.shot('refused')
  const files = ['trusted-projects.json', 'own-names.json', 'start-commands.json']
  for (const file of files) expect(kept(session, file), file).toBeNull()
  expect(sites.asked).toEqual([])
  expect(devServerPids(root)).toEqual([])

  // Their own: the app is what comes next.
  await field(session).fill(url)
  await expect(canvas(session)).not.toContainText('leads somewhere else')
  await field(session).press('Enter')
  const asked = new Set<string>()
  const app = async () => {
    const { preview, setup, nameQuestion } = await session.state()
    if (setup?.consent) asked.add(setup.consent.id)
    if (nameQuestion) asked.add(nameQuestion.name)
    return preview.visible && preview.url === url && preview.selectable
  }
  await waitFor(app, 'the app', { interval: 50 })
  // The first card was there until now; no other came in between.
  expect([...asked].filter((id) => id !== consent.id)).toEqual([])
  await expect
    .poll(() => inPage(session, `document.querySelector('h1')?.textContent`))
    .toBe('My own app')
  await session.shot('app')

  // As much as the two cards would have kept: the folder, none of its scripts, and this one name.
  expect(kept(session, 'trusted-projects.json')).toEqual([root])
  const nothing = { starts: {}, hooks: {}, installs: null }
  expect(kept(session, 'trusted-scripts.json')).toEqual({ [root]: nothing })
  expect(kept(session, 'own-names.json')).toEqual({ [root]: { 'myapp.test': 'own' } })
  expect(devServerPids(root)).toEqual([])
  expect(await session.consentPrompts()).toEqual([])

  // From then on it connects by itself.
  const { activeTab } = await session.state()
  await session.chrome.evaluate(() => window.gui.newTab())
  await session.chrome.evaluate((id) => window.gui.closeTab(id), activeTab)
  await waitFor(async () => (await session.state()).project === null, 'the project to close')
  await openProject(session, root)
  asked.clear()
  await waitFor(app, 'the app again', { interval: 50 })
  expect([...asked]).toEqual([])
})

test('Enter address is there with several apps, a Laravel app, or nothing to start', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite', open: 'recent' })
  const { base, userData } = session.fixture
  const project = (name: string, files: Record<string, string | object>) => {
    const root = join(base, name)
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(join(root, file, '..'), { recursive: true })
      writeFileSync(join(root, file), typeof text === 'string' ? text : JSON.stringify(text))
    }
    return { root, name, openedAt: 1 }
  }
  const app = (name: string) => ({ name, scripts: { dev: 'node server.js' } })
  const recent = [
    project('workspace', {
      'package.json': { name: 'workspace', private: true, workspaces: ['apps/*'] },
      'apps/web/package.json': app('web'),
      'apps/docs/package.json': app('docs'),
    }),
    project('hopper', {
      artisan: '',
      'composer.json': { require: { 'laravel/framework': '^13.0' } },
    }),
    project('notes', { 'README.md': '# Notes' }),
  ]
  writeFileSync(join(userData, 'recent-projects.json'), JSON.stringify(recent))
  const [workspace, laravel, notes] = recent

  // One look at each project's address card, with what's on the card before it.
  const look = async ({ name }: (typeof recent)[number], trusts: boolean) => {
    await expect(button(session, 'Enter address')).toBeVisible()
    await session.shot(name)
    await button(session, 'Enter address').click()
    await expect(canvas(session)).toContainText(`Where is ${name} running?`)
    await expect(field(session)).toHaveValue('')
    // What the address is agreed to for is always said; the folder only if nobody agreed to it yet.
    await expect(canvas(session)).toContainText(SEES)
    if (trusts) await expect(canvas(session)).toContainText(TRUSTS)
    else await expect(canvas(session)).not.toContainText(TRUSTS)
    await session.shot(`${name}-address`)
  }

  await openProject(session, workspace.root)
  await look(workspace, true)
  expect(kept(session, 'trusted-projects.json')).not.toContain(workspace.root)

  await openProject(session, laravel.root)
  await session.agreeOnCard()
  // What Start would run is there to read, as before.
  await expect(canvas(session)).toContainText('php artisan serve')
  await expect(button(session, 'Start dev server')).toBeVisible()
  await look(laravel, false)
  // Herd and Valet serve a folder at its name: said as an example, not filled in.
  await expect(field(session)).toHaveAttribute('placeholder', 'https://hopper.test')

  await openProject(session, notes.root)
  await session.agreeOnCard()
  await expect(button(session, 'Open chat')).toBeVisible()
  await look(notes, false)
  await sleep(500)
  expect((await session.state()).devServer.status).toBe('idle')
})
