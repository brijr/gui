import { createHash } from 'node:crypto'
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Locator } from '@playwright/test'
import type { Turn } from '../src/shared/types'
import { expect, test } from './helpers/test'

/** A picked element's image, as a data URL: a colored box with its name on it. */
function shot(name: string, color: string) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="240"><rect width="640" height="240" fill="#fff"/><rect x="40" y="40" width="560" height="160" rx="16" fill="${color}"/><text x="320" y="135" font-size="48" text-anchor="middle" fill="#fff" font-family="sans-serif">${name}</text></svg>`
  return `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`
}

/** Writes a project's own chat, as Gui saves it, with one finished turn that changed a file. */
function seed(userData: string, root: string) {
  const name = createHash('sha1').update(realpathSync(root)).digest('hex').slice(0, 16)
  const chats = join(userData, 'chats')
  mkdirSync(chats, { recursive: true })
  const now = Date.now()
  const turn: Turn = {
    id: 'compare',
    index: 0,
    prompt: 'Make the button red',
    context: [],
    items: [{ kind: 'text', id: 'compare-text', text: 'The button is red now.' }],
    status: 'done',
    error: null,
    startedAt: now - 60_000,
    endedAt: now - 50_000,
    reverted: false,
    changes: [{ path: 'src/App.tsx', status: 'modified', additions: 1, deletions: 1 }],
    preview: {
      before: shot('Before', '#2563eb'),
      after: shot('After', '#dc2626'),
      size: { width: 640, height: 240 },
      frame: null,
      fill: '#ffffff',
    },
  }
  writeFileSync(
    join(chats, `${name}.json`),
    JSON.stringify({
      version: 1,
      agentId: 'claude',
      sessionId: null,
      turns: [turn],
      checkpoints: {},
      redo: null,
    }),
  )
}

/** Where `locator` is once it stops moving (a dialog grows in). */
async function settled(locator: Locator) {
  let last = ''
  await expect
    .poll(
      async () => {
        const box = JSON.stringify(await locator.boundingBox())
        const same = box === last
        last = box
        return same
      },
      { intervals: [100] },
    )
    .toBe(true)
  return locator.boundingBox()
}

// The before and after images in a turn's result are small; either opens both over the
// window, larger, where they flip in the same place.
test('a change’s before and after open larger over the window, to flip between', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite', open: 'recent' })
  seed(session.fixture.userData, session.fixture.root)
  await session.chrome.evaluate((root) => window.gui.openRecent(root), session.fixture.root)
  await session.waitForPreview()
  await session.chat.evaluate(() => window.gui.expandChat())

  const result = session.chat.getByRole('region', { name: 'Result' })
  const after = result.getByRole('button', { name: 'View After larger' })
  await expect(result.getByRole('button', { name: 'View Before larger' })).toBeVisible()
  await expect(after).toBeVisible()
  const small = await after.boundingBox()
  await session.shot('result')

  // It opens in the window's own page, over the preview and the chat, which main hides.
  await after.click()
  const chrome = session.chrome
  const dialog = chrome.getByRole('dialog', { name: 'Before and after' })
  await expect(dialog).toBeVisible()
  await expect.poll(async () => (await session.state()).comparison?.show).toBe('after')
  const image = (label: string) => dialog.getByRole('img', { name: label })
  const segment = (label: string) => dialog.getByRole('button', { name: label, exact: true })
  await expect(image('After')).toBeVisible()
  await expect(segment('After')).toHaveAttribute('aria-pressed', 'true')
  // Once it has grown in: much larger than in the chat.
  const large = await settled(image('After'))
  expect(large?.width ?? 0).toBeGreaterThan((small?.width ?? 0) * 3)
  await session.shot('after')

  // The arrow keys flip, as do the switch and a click on the image.
  await chrome.keyboard.press('ArrowLeft')
  await expect(image('Before')).toBeVisible()
  await expect(image('After')).toHaveCount(0)
  await expect(segment('Before')).toHaveAttribute('aria-pressed', 'true')
  // Both are drawn in the same place, so flipping shows only what changed.
  expect(await image('Before').boundingBox()).toEqual(large)
  await session.shot('before')

  await chrome.keyboard.press('ArrowRight')
  await expect(image('After')).toBeVisible()
  await segment('Before').click()
  await expect(image('Before')).toBeVisible()
  await dialog.getByRole('button', { name: 'Show After' }).click()
  await expect(image('After')).toBeVisible()

  // Esc closes it, and the chat has the keyboard back, on the image that opened it.
  await chrome.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await expect.poll(async () => (await session.state()).comparison).toBeNull()
  await expect(after).toBeFocused()
})
