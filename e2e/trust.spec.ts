import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { sleep } from './helpers/env'
import { devServerPids } from './helpers/processes'
import { expect, test } from './helpers/test'

// Opening a folder must never run its package.json scripts until the user has seen them. A
// project that was not trusted before shows a card, not a dialog, and stays idle until its
// button is pressed; nothing else (a stale card, the chat) agrees for the user.
test('an untrusted project runs nothing until its card agrees', async ({ launch }) => {
  const session = await launch({ fixture: 'vite', trusted: false, open: 'recent' })
  await session.declineConsentDialogs()
  const { root, userData } = session.fixture

  await session.chrome.evaluate((path) => window.gui.openRecent(path), root)
  const consent = await session.consentCard()

  // A server that was going to start anyway would be starting or running by now.
  await sleep(5_000)

  // What runs is on the card, cleaned up, with the agent named too.
  expect(consent.changed).toBe(false)
  const says = consent.details.map((line) => line.text).join('\n')
  expect(says).toContain('bun run dev')
  expect(says).toContain('.claude/settings.json')
  await expect(session.chrome.getByText(/^(Install and start|Start) gui-e2e/)).toBeVisible()
  await session.chrome.getByRole('button', { name: 'What runs' }).click()
  // The script shows as one, apart from what Gui says about it.
  const script = consent.details.find((line) => line.script)?.text ?? ''
  expect(script).toContain('vite')
  await expect(session.chrome.locator('code', { hasText: script })).toBeVisible()
  await session.shot('consent-card')

  const state = await session.state()
  expect(state.project?.devCommand).toBe('bun run dev')
  expect(state.devServer.status).toBe('idle')
  expect(state.devServer.url).toBeNull()
  expect(state.preview.visible).toBe(false)
  expect(devServerPids(root)).toEqual([])
  expect(existsSync(join(userData, 'trusted-projects.json'))).toBe(false)

  // An id the card didn't show agrees to nothing.
  await session.chrome.evaluate(() => window.gui.agreeToStart('not-the-card'))
  await sleep(1_000)
  expect((await session.state()).devServer.status).toBe('idle')
  expect(existsSync(join(userData, 'trusted-projects.json'))).toBe(false)

  // The button agrees: the project is trusted, what it runs kept, and it starts.
  await session.agreeOnCard()
  const running = await session.waitForPreview()
  expect(running.setup?.consent ?? null).toBeNull()
  const trusted: unknown = JSON.parse(readFileSync(join(userData, 'trusted-projects.json'), 'utf8'))
  expect(trusted).toEqual([root])
  const saved = JSON.parse(readFileSync(join(userData, 'trusted-scripts.json'), 'utf8'))
  expect(saved[root].starts['.']).toContain('vite')
  // No native dialog asked, at any point.
  expect(await session.consentPrompts()).toEqual([])
})

// Which Node.js a project gets is asked in its folder, and a version manager may answer with one
// that the project brings.
test('an untrusted project’s own Node.js doesn’t run before its card agrees', async ({
  launch,
}) => {
  const bin = test.info().outputPath('bin')
  const program = (path: string, lines: string[]) =>
    writeFileSync(path, `#!/bin/sh\n${lines.join('\n')}\n`, { mode: 0o755 })
  mkdirSync(bin, { recursive: true })
  program(join(bin, 'node'), [
    '[ -x tools/node ] && exec tools/node "$@"',
    `exec "${process.execPath}" "$@"`,
  ])
  const session = await launch({
    fixture: 'vite',
    trusted: false,
    open: 'recent',
    env: { GUI_PATH: [bin, process.env.PATH].join(delimiter) },
  })
  const { root } = session.fixture
  mkdirSync(join(root, 'tools'))
  program(join(root, 'tools', 'node'), ['echo "$@" >> ran', `exec "${process.execPath}" "$@"`])
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({
      name: 'shop',
      packageManager: 'npm@11.0.0',
      engines: { node: '>=20' },
      scripts: { dev: 'node server.mjs' },
    }),
  )
  writeFileSync(
    join(root, 'server.mjs'),
    `import { createServer } from 'node:http'
const page = (_req, res) => res.setHeader('content-type', 'text/html').end('<h1>Shop</h1>')
const server = createServer(page).listen(0, '127.0.0.1', () =>
  console.log('Local: http://127.0.0.1:' + server.address().port),
)
`,
  )

  await session.chrome.evaluate((path) => window.gui.openRecent(path), root)
  await session.consentCard()
  await sleep(3_000)
  expect(existsSync(join(root, 'ran'))).toBe(false)

  await session.agreeOnCard()
  await session.waitForPreview()
  expect(readFileSync(join(root, 'ran'), 'utf8')).toContain('--version')
})
