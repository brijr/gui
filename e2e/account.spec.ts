import { existsSync, readFileSync } from 'node:fs'
import { createServer, type IncomingMessage } from 'node:http'
import { join } from 'node:path'
import type { Locator } from '@playwright/test'
import { NO_KEYRING } from '../src/main/secure-storage'
import type { AccountState } from '../src/shared/account'
import { waitFor } from './helpers/env'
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
    /** Every path Gui has asked for, in order */
    asked: [] as string[],
    /** Said instead of starting a sign-in */
    refusal: null as string | null,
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
    service.asked.push(pathname)
    void readBody(request).then((body) => {
      if (pathname === '/auth/start') {
        if (service.refusal) return reply({ error: service.refusal }, 503)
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

/** Settings → Account, in its own window. */
async function accountSettings(session: GuiSession) {
  await session.chrome.evaluate(() => window.gui.openSettings('account'))
  return waitFor(
    () =>
      session.app
        .context()
        .pages()
        .find((page) => page.url().endsWith('/settings.html')),
    'the Settings window',
  )
}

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
    const settings = await accountSettings(session)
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

test('continuing without signing in opens the project, and Gui doesn’t ask again', async ({
  launch,
}) => {
  const fake = accountService()
  const url = await fake.listen()
  const env = { GUI_ACCOUNTS_URL: url, GUI_ACCOUNT_REQUIRED: '1' }
  try {
    const first = await launch({ fixture: 'vite', env })
    await first.chrome.getByRole('button', { name: 'Continue without signing in' }).click()
    await first.waitForPreview()
    expect(fake.service.asked).toEqual([])
    const { userData } = first.fixture
    expect(existsSync(join(userData, 'github-session'))).toBe(false)
    const prefs = JSON.parse(readFileSync(join(userData, 'prefs.json'), 'utf8'))
    expect(prefs.withoutAccount).toBe(true)
    await first.close()

    // The next launch, from what the first one saved.
    const session = await launch({ fixture: 'vite', open: 'recent', env, prefs })
    await standIns(session)
    await expect(session.chrome.getByRole('button', { name: 'Open project…' })).toBeVisible()
    await expect(session.chrome.getByRole('heading', { name: 'Sign in to Gui' })).toHaveCount(0)

    const settings = await accountSettings(session)
    await settings.getByRole('button', { name: 'Sign in', exact: true }).click()
    await expect.poll(() => opened(session)).toEqual([`${url}/signin/workos?a=public`])
    await fetch(`http://127.0.0.1:${fake.service.loopback}/callback?code=one-time`)
    await expect(settings.getByText('designer@example.com', { exact: true })).toBeVisible()
  } finally {
    await fake.close()
  }
})

test('the sign-in page keeps still, and continuing without ends a sign-in under way', async ({
  launch,
}) => {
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
    const top = async (part: Locator) => {
      // Just clicked, the button is still easing back from the press: where it comes to rest.
      await part.evaluate((el) => {
        for (const animation of el.getAnimations()) animation.finish()
      })
      const box = await part.boundingBox()
      if (!box) throw new Error('It isn’t on the page')
      return box.y
    }
    const signIn = chrome.getByRole('button', { name: /^(Sign in|Open browser again)$/ })
    const tops = async () => ({
      heading: await top(chrome.getByRole('heading', { name: 'Sign in to Gui' })),
      signIn: await top(signIn),
    })
    const atRest = await tops()

    // At its tallest: an error of two lines, and what Linux says without a keyring.
    fake.service.refusal =
      'Couldn’t reach Gui accounts securely. A VPN or security app may be in the way, or this computer’s date may be wrong.'
    await signIn.click()
    await expect(chrome.getByRole('alert')).toHaveText(fake.service.refusal)
    const state: AccountState = {
      configured: true,
      required: true,
      signedIn: false,
      note: NO_KEYRING,
    }
    await session.app.evaluate(({ BrowserWindow }, state) => {
      for (const win of BrowserWindow.getAllWindows()) win.webContents.send('account', state)
    }, state)
    await expect(chrome.getByText('without a keyring')).toBeVisible()
    expect(await tops()).toEqual(atRest)

    fake.service.refusal = null
    await signIn.click()
    await expect(chrome.getByText('Continue in your browser to sign in…')).toBeVisible()
    expect(await tops()).toEqual(atRest)
    await expect.poll(() => opened(session)).toEqual([`${url}/signin/workos?a=public`])

    await chrome.getByRole('button', { name: 'Continue without signing in' }).click()
    await expect(chrome.getByRole('button', { name: 'Open project…' })).toBeVisible()
    // The service hears of it, and a browser that comes back late signs nothing in.
    await expect.poll(() => fake.service.asked.at(-1)).toBe('/auth/cancel')
    const late = fetch(`http://127.0.0.1:${fake.service.loopback}/callback?code=one-time`)
    await expect(late).rejects.toThrow()
    expect(existsSync(join(session.fixture.userData, 'github-session'))).toBe(false)
  } finally {
    await fake.close()
  }
})
