import { expect, type Page, test } from '@playwright/test'

test.use({ reducedMotion: 'reduce' })

/** Opens the demo and waits out the example, which always plays first (there is no skip). */
async function tryYourself(page: Page) {
  await page.getByRole('button', { name: 'Try it now', exact: true }).click()
  await expect(page.locator('[data-demo]')).toHaveAttribute('data-state', 'intro')
  await expect(page.locator('[data-demo-status]')).toHaveText(
    'Example playing. This browser demo has no live AI agent.',
  )
  await expect(page.locator('[data-demo]')).toHaveAttribute('data-state', 'idle', {
    timeout: 40_000,
  })
}

test.beforeEach(async ({ page }) => {
  await page.goto('/')
})

test('launch demo plays the example, and accepts ordinary bold wording', async ({ page }) => {
  await tryYourself(page)
  await expect(page.locator('[data-demo-status]')).toHaveText(
    'Your turn. Select text and try bold or blue.',
  )
  // The example's own message
  await expect(page.locator('[data-transcript] .you')).toHaveCount(1)
  await page.locator('[data-demo-target]').click()
  const words = page.locator('[data-demo-target]')
  const before = await words.evaluate((el) => getComputedStyle(el).fontWeight)
  await page.getByRole('textbox', { name: 'Message', exact: true }).fill('Make this bold.')
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(page.locator('[data-demo]')).toHaveAttribute('data-state', 'idle')
  await expect(page.locator('[data-transcript] .you')).toHaveCount(2)
  await expect.poll(() => words.evaluate((el) => getComputedStyle(el).fontWeight)).not.toBe(before)
  // The newest card's Undo; the example's card has one too.
  const undo = page.getByRole('button', { name: 'Undo', exact: true })
  await expect(undo).toHaveCount(2)
  await undo.last().click()
  await expect.poll(() => words.evaluate((el) => getComputedStyle(el).fontWeight)).toBe(before)
})

test('launch demo Back returns to the same landing page', async ({ page }) => {
  await tryYourself(page)
  await page.goBack()
  await expect(page.locator('[data-demo]')).toBeHidden()
  await expect(page).toHaveURL('http://127.0.0.1:4329/')
  await page.goForward()
  await expect(page.getByRole('dialog', { name: 'Gui demo' })).toBeVisible()
})

test('launch mobile preview keeps text readable and actions fit a finger', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 })
  await tryYourself(page)
  const scale = await page
    .locator('[data-page]')
    .evaluate((el) => new DOMMatrix(getComputedStyle(el).transform).a)
  expect(scale).toBeGreaterThan(0.85)
  await page.locator('[data-demo-target]').click()
  for (const button of await page.locator('[data-suggestion]').all()) {
    const hit = await button.evaluate((el) => {
      const style = getComputedStyle(el, '::before')
      return { height: parseFloat(style.height), width: parseFloat(style.width) }
    })
    expect(hit.height).toBeGreaterThanOrEqual(44)
    expect(hit.width).toBeGreaterThanOrEqual(44)
  }
  await page.locator('[data-desk]').dispatchEvent('click')
  await expect(page.locator('[data-demo]')).toHaveAttribute('data-state', 'idle')
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(375)
})

test('launch reduced motion keeps the hero, spinner, and working timer still', async ({ page }) => {
  await expect(page.locator('[data-hero-panel]').first()).toHaveCSS('transition-duration', '0s')
  await expect(page.locator('.spinner').first()).toHaveCSS('animation-name', 'none')
  const timer = page.locator('[data-timer]').first()
  await timer.scrollIntoViewIfNeeded()
  const seconds = await timer.innerText()
  await page.waitForTimeout(1100)
  await expect(timer).toHaveText(seconds)
})
