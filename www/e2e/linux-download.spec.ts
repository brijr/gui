import { expect, type Page, test } from '@playwright/test'

test('/download lists Mac, Windows, and Linux download options cleanly with zero horizontal overflow', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/download')
  await expect(page).toHaveTitle('Download — Gui')
  await expect(page.getByRole('heading', { level: 1, name: 'Download Gui' })).toBeVisible()
  await expect(page.locator('link[rel=canonical]')).toHaveAttribute(
    'href',
    'https://usegui.com/download',
  )

  await expect(page.getByRole('link', { name: 'Download for Apple silicon' })).toHaveAttribute(
    'href',
    '/download/Gui-arm64.dmg',
  )
  await expect(page.getByRole('link', { name: 'Download for Intel' })).toHaveAttribute(
    'href',
    '/download/Gui-x64.dmg',
  )
  await expect(page.getByRole('link', { name: 'Download Gui-setup.exe' })).toHaveAttribute(
    'href',
    '/download/Gui-x64-setup.exe',
  )
  await expect(page.getByRole('link', { name: 'Download for ARM' })).toHaveAttribute(
    'href',
    '/download/Gui-arm64-setup.exe',
  )
  await expect(page.locator('#mac pre code')).toHaveText('brew install --cask brijr/gui/gui')
  await expect(page.locator('#linux pre code')).toHaveText(
    'curl -fsSL https://usegui.com/install.sh | sh',
  )
  await expect(page.locator('#linux')).toContainText(
    'No curl? Run wget -qO- https://usegui.com/install.sh | sh.',
  )
  for (const file of [
    'Gui-x86_64.AppImage',
    'Gui-amd64.deb',
    'Gui-arm64.AppImage',
    'Gui-arm64.deb',
  ]) {
    await expect(page.locator(`a[href="/download/${file}"]`)).toBeVisible()
  }
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
  )
  expect(overflow).toBe(false)
})

for (const [path, arch, deb, other] of [
  ['/download/linux', 'x86_64', 'amd64', '/download/linux-arm64'],
  ['/download/linux-arm64', 'arm64', 'arm64', '/download/linux'],
] as const) {
  test(`${path} offers the .deb for Ubuntu, Debian and Linux Mint, then the install command and the ${arch} AppImage`, async ({
    page,
  }) => {
    await page.goto(path)
    await expect(page).toHaveTitle('Gui for Linux — Gui')
    await expect(page.getByRole('heading', { level: 1, name: 'Gui for Linux' })).toBeVisible()
    await expect(page.locator('pre')).toHaveText('curl -fsSL https://usegui.com/install.sh | sh')
    await expect(page.getByRole('link', { name: 'AppImage', exact: true })).toHaveAttribute(
      'href',
      `/download/Gui-${arch}.AppImage`,
    )
    await expect(page.locator('p code')).toHaveText([
      'wget -qO- https://usegui.com/install.sh | sh',
      `chmod +x Gui-${arch}.AppImage && ./Gui-${arch}.AppImage`,
    ])
    await expect(page.getByRole('link', { name: '.deb package' })).toHaveAttribute(
      'href',
      `/download/Gui-${deb}.deb`,
    )
    await expect(page.getByRole('link', { name: /^Download Gui for / })).toHaveAttribute(
      'href',
      other,
    )
    await expect(page.getByRole('link', { name: 'all download options' })).toHaveAttribute(
      'href',
      '/download',
    )
  })
}

async function clickDownload(page: Page, name: string, href: string) {
  await page.goto('/')
  const download = page.getByRole('link', { name, exact: true })
  await expect(download).toHaveAttribute('href', href)
  await expect(page.getByRole('link', { name: 'All downloads', exact: true })).toHaveAttribute(
    'href',
    '/download',
  )
  await page.evaluate(() =>
    addEventListener('click', (event) => event.preventDefault(), { once: true }),
  )
  await download.click()
}

test.describe('on Linux', () => {
  test.use({
    userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/142.0 Safari/537.36',
  })

  test('the home page links to /download#linux and /download highlights Linux', async ({
    page,
  }) => {
    await clickDownload(page, 'Download for Linux', '/download#linux')
    await expect(page.getByRole('link', { name: 'Intel Mac', exact: true })).toBeHidden()
    await expect(page.locator('[data-download-help]')).toBeHidden()
    await page.goto('/download')
    await expect(page.locator('#linux')).toHaveAttribute('data-current', 'true')
    await expect(page.locator('#linux [data-detected]')).toBeVisible()
    // The .deb is no use on Fedora, nor the one for Intel on ARM: none is marked as the main one.
    await expect(page.locator('[data-primary]')).toHaveCount(0)
  })
})

test.describe('on a Mac', () => {
  test.use({
    userAgent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/142.0 Safari/537.36',
  })

  test('the home page downloads Gui.dmg, offers an Intel Mac link, and /download highlights Mac', async ({
    page,
  }) => {
    await clickDownload(page, 'Download for Mac', '/download/Gui-arm64.dmg')
    await expect(page.locator('[data-download-help]')).toBeVisible()
    await expect(page.locator('[data-download-help]')).toContainText('open Gui.dmg')
    const intel = page.getByRole('link', { name: 'Intel Mac', exact: true })
    await expect(intel).toBeVisible()
    await expect(intel).toHaveAttribute('href', '/download/Gui-x64.dmg')
    await page.evaluate(() =>
      addEventListener('click', (event) => event.preventDefault(), { once: true }),
    )
    await intel.click()
    await expect(page.locator('[data-download-help]')).toContainText('open Gui-Intel.dmg')
    await page.goto('/download')
    await expect(page.locator('#mac')).toHaveAttribute('data-current', 'true')
    await expect(page.locator('#mac [data-detected]')).toBeVisible()
    await expect(page.locator('[data-primary]')).toHaveAttribute('href', '/download/Gui-arm64.dmg')
  })
})

test.describe('on Windows', () => {
  test.use({
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/142.0 Safari/537.36',
  })

  test('the home page downloads Gui-x64-setup.exe and /download highlights Windows', async ({
    page,
  }) => {
    await clickDownload(page, 'Download for Windows', '/download/Gui-x64-setup.exe')
    await expect(page.getByRole('link', { name: 'Intel Mac', exact: true })).toBeHidden()
    await expect(page.locator('[data-download-help]')).toBeVisible()
    await expect(page.locator('[data-download-help]')).toContainText('open Gui-setup.exe')
    await page.goto('/download')
    await expect(page.locator('#windows')).toHaveAttribute('data-current', 'true')
    await expect(page.locator('#windows [data-detected]')).toBeVisible()
    await expect(page.locator('[data-primary]')).toHaveAttribute(
      'href',
      '/download/Gui-x64-setup.exe',
    )
  })
})
