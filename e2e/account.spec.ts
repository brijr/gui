import { existsSync } from 'node:fs'
import { createServer, type IncomingMessage } from 'node:http'
import { join } from 'node:path'
import type { GuiSession } from './helpers/session'
import { expect, test } from './helpers/test'

const SESSION = 's'.repeat(72)

/** The account service as Gui sees it: sign-in attempts and an account. */
function accountService() {
  const service = {
    port: 0,
    loopback: 0,
    starts: 0,
    updates: false,
    signedOut: false,
  }
  const readBody = (request: IncomingMessage) =>
    new Promise<Record<string, unknown>>((resolve) => {
      let body = ''
      request.on('data', (part) => {
        body += part
      })
      request.on('end', () => resolve(body ? JSON.parse(body) : {}))
    })
  const server = createServer((request, response) => {
    const reply = (body: unknown, status = 200) => {
      response.statusCode = status
      response.setHeader('Content-Type', 'application/json')
      response.end(JSON.stringify(body))
    }
    // A proxy is asked for the whole address, the service itself for the path alone.
    const { pathname } = new URL(request.url ?? '/', 'http://service')
    void readBody(request).then((body) => {
      if (pathname === '/auth/start') {
        service.starts++
        service.loopback = Number(body.port)
        return reply({ attempt: 'a'.repeat(72), id: 'public', expiresAt: Date.now() + 60_000 })
      }
      if (pathname === '/auth/token')
        return body.code === 'one-time'
          ? reply({ session: SESSION })
          : reply({ error: 'Sign-in did not finish. Try again.' }, 401)
      if (pathname === '/auth/cancel') return reply({ ok: true })
      if (pathname === '/account/updates') {
        service.updates = body.updates === true
        return reply({ ok: true })
      }
      if (pathname === '/logout') {
        service.signedOut = true
        return reply({ ok: true })
      }
      if (pathname === '/account')
        return reply({
          account: {
            email: 'designer@example.com',
            name: 'Designer',
            updates: service.updates,
          },
          profile: null,
        })
      reply({ error: 'Not found' }, 404)
    })
  })
  return {
    service,
    listen: () =>
      new Promise<string>((resolve) =>
        server.listen(0, '127.0.0.1', () => {
          const address = server.address()
          service.port = address && typeof address === 'object' ? address.port : 0
          resolve(`http://127.0.0.1:${service.port}`)
        }),
      ),
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      }),
  }
}

/** No browser opens, and the Keychain isn't asked. */
const standIns = (session: GuiSession) =>
  session.app.evaluate(({ shell, safeStorage }) => {
    const opened: string[] = []
    ;(globalThis as unknown as { opened: string[] }).opened = opened
    shell.openExternal = async (target) => void opened.push(target)
    safeStorage.isEncryptionAvailable = () => true
    safeStorage.encryptString = (value) => Buffer.from(`test-encrypted:${value}`)
    safeStorage.decryptString = (value) => value.toString().replace(/^test-encrypted:/, '')
  })

/** Where the browser was sent, which is only once the service has answered. */
const opened = (session: GuiSession) =>
  session.app.evaluate(() => (globalThis as unknown as { opened: string[] }).opened)

test('a new user signs in before Gui opens a project, then the project opens', async ({
  launch,
}) => {
  const fake = accountService()
  const url = await fake.listen()
  try {
    // GUI_OPEN asks for the project at launch, as the `gui` command or the Dock would.
    const session = await launch({
      fixture: 'vite',
      env: { GUI_ACCOUNTS_URL: url, GUI_ACCOUNT_REQUIRED: '1' },
    })
    await standIns(session)
    const chrome = session.chrome
    await expect(chrome.getByRole('heading', { name: 'Sign in to Gui' })).toBeVisible()
    await expect(chrome.getByRole('button', { name: 'Open project…' })).toHaveCount(0)
    await chrome.screenshot({ path: test.info().outputPath('sign-in.png') })

    // Signing up agrees to product emails, so there's nothing to tick.
    await expect(chrome.getByRole('checkbox')).toHaveCount(0)
    await chrome.getByRole('button', { name: 'Sign in', exact: true }).click()
    await expect(chrome.getByText('Continue in your browser to sign in…')).toBeVisible()
    await expect.poll(() => opened(session)).toEqual([`${url}/signin/workos?a=public`])

    // The browser comes back to Gui's loopback with a one-time code.
    const landing = await fetch(`http://127.0.0.1:${fake.service.loopback}/callback?code=one-time`)
    expect(await landing.text()).toContain('You’re signed in to Gui')
    await session.waitForPreview()
    const userData = await session.app.evaluate(({ app }) => app.getPath('userData'))
    expect(existsSync(join(userData, 'github-session'))).toBe(true)
  } finally {
    await fake.close()
  }
})

test('a sign-in that fails says so; cancelling and signing out ask again', async ({ launch }) => {
  const fake = accountService()
  const url = await fake.listen()
  try {
    const session = await launch({
      fixture: 'vite',
      open: 'recent',
      env: { GUI_ACCOUNTS_URL: url, GUI_ACCOUNT_REQUIRED: '1' },
    })
    await standIns(session)
    const chrome = session.chrome
    const signIn = chrome.getByRole('button', { name: 'Sign in', exact: true })

    // Cancelling goes back without an error.
    await signIn.click()
    await chrome.getByRole('button', { name: 'Cancel' }).click()
    await expect(signIn).toBeVisible()
    await expect(chrome.getByRole('alert')).toHaveCount(0)

    // A code the service refuses ends the attempt with its message.
    await signIn.click()
    await expect(chrome.getByText('Continue in your browser to sign in…')).toBeVisible()
    const refused = await fetch(`http://127.0.0.1:${fake.service.loopback}/callback?code=stale`)
    expect(await refused.text()).toContain('Sign-in didn’t finish')
    await expect(chrome.getByRole('alert')).toContainText('Sign-in did not finish')

    await signIn.click()
    await fetch(`http://127.0.0.1:${fake.service.loopback}/callback?code=one-time`)
    await expect(chrome.getByRole('button', { name: 'Open project…' })).toBeVisible()
    // The app leaves product updates to the account service.
    expect(fake.service.updates).toBe(false)

    // Settings → Account signs out, and the start screen asks again.
    await chrome.evaluate(() => window.gui.openSettings('account'))
    await expect
      .poll(() =>
        session.app
          .context()
          .pages()
          .some((page) => page.url().endsWith('/settings.html')),
      )
      .toBe(true)
    const settings = session.app
      .context()
      .pages()
      .find((page) => page.url().endsWith('/settings.html'))
    if (!settings) throw new Error('Settings did not open')
    await expect(settings.getByText('designer@example.com', { exact: true })).toBeVisible()
    await settings.getByRole('button', { name: 'Sign out' }).click()
    await expect.poll(() => fake.service.signedOut).toBe(true)
    await expect(chrome.getByRole('heading', { name: 'Sign in to Gui' })).toBeVisible()
  } finally {
    await fake.close()
  }
})

test('sign-in goes through the network’s proxy, and says so when the proxy is gone', async ({
  launch,
}) => {
  const proxy = accountService()
  const { host } = new URL(await proxy.listen())
  // Nothing listens at the service's own address any more: only the proxy can answer for it.
  const service = accountService()
  const url = await service.listen()
  await service.close()
  try {
    const session = await launch({
      fixture: 'vite',
      open: 'recent',
      env: { GUI_ACCOUNTS_URL: url, GUI_ACCOUNT_REQUIRED: '1' },
      // As the system's settings would set it, but for this computer's own addresses too.
      args: [`--proxy-server=${host}`, '--proxy-bypass-list=<-loopback>'],
    })
    await standIns(session)
    const chrome = session.chrome
    const signIn = chrome.getByRole('button', { name: 'Sign in', exact: true })

    await signIn.click()
    await expect.poll(() => opened(session)).toEqual([`${url}/signin/workos?a=public`])
    await fetch(`http://127.0.0.1:${proxy.service.loopback}/callback?code=one-time`)
    await expect(chrome.getByRole('button', { name: 'Open project…' })).toBeVisible()
    await chrome.evaluate(() => window.gui.signOutAccount())
    expect(proxy.service.signedOut).toBe(true)

    await proxy.close()
    await signIn.click()
    await expect(chrome.getByRole('alert')).toHaveText(
      'Couldn’t reach Gui accounts through your proxy. Check your proxy settings, then try again.',
    )
  } finally {
    await proxy.close()
  }
})
