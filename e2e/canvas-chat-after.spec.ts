import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { waitFor } from './helpers/env'
import { FIXTURES } from './helpers/fixtures'
import { launchGui } from './helpers/session'
import { ask, installToolAgent } from './helpers/tool-agent'

test('chat After keeps the original Area coordinates when they fit the variant', () =>
  compareVariant(1800))

test('chat After shows the visible variant when the Area is below the page', () =>
  compareVariant(0))

async function compareVariant(variantTop: number) {
  const base = await mkdtemp(join(tmpdir(), 'gui-chat-after-'))
  try {
    const root = join(base, 'project')
    const userData = join(base, 'profile')
    await Promise.all([mkdir(root), mkdir(userData)])
    const session = await launchGui(
      { base, root, userData, spec: FIXTURES[0] },
      {
        fixture: 'vite',
        open: 'recent',
        reducedMotion: 'reduce',
        // At 1× a frame this narrow has no more pixels than the chat's small picture.
        args: ['--force-device-scale-factor=2'],
      },
      test.info(),
    )
    try {
      await session.chrome.getByRole('button', { name: /New canvas/ }).click()
      await waitFor(async () => (await session.state()).board, 'the canvas')
      await installToolAgent(session)
      const createFrame = (name: string, color: string, top = 0, tag = 'main') => ({
        name: 'canvas_create_frame',
        args: {
          name,
          width: 390,
          height: 844,
          html: `<!doctype html><meta name="viewport" content="width=device-width"><body style="margin:0">
            <${tag} style="margin:${top}px 20px 0;padding:24px;font:18px sans-serif">
              <strong>Gold Coast Directory</strong><p>Open menu</p>
              <nav style="padding:8px;background:${color}">Find lawyers<br>Contact us</nav>
            </${tag}>`,
        },
      })
      await ask(session, [
        createFrame('Source', '#daeaff', 1800),
        { name: 'canvas_open_frame', args: { id: 'source' } },
      ])
      await waitFor(async () => (await session.state()).preview.visible, 'the source preview')
      const live = await session.previewPage()
      await live.locator('main').scrollIntoViewIfNeeded()
      const box = await session.viewBox('main')
      const area = await session.pickArea(
        { x: box.x + 8, y: box.y + 8 },
        { x: box.x + box.width - 8, y: box.y + box.height - 8 },
      )
      expect(area.crop?.area.y).toBeGreaterThan(844)
      const results = await ask(session, [
        createFrame('Variant A', '#0044dd', variantTop, variantTop ? 'article' : 'main'),
        createFrame('Variant B', '#99dd44'),
        { name: 'canvas_open_frame', args: { id: 'variant-a' } },
      ])
      expect(results.every((result) => !result.isError)).toBe(true)
      const comparison = await waitFor(
        async () => {
          const preview = (await session.chatSnapshot()).turns[1]?.preview
          return preview?.before && preview.after
            ? { before: preview.before, after: preview.after, frame: preview.frame }
            : null
        },
        'the chat comparison',
        { timeout: 8_000 },
      )
      expect(comparison.frame).toBeNull()
      const images = await session.app.evaluate(({ nativeImage }, { before, after }) => {
        const image = nativeImage.createFromDataURL(after)
        const pixels = image.toBitmap()
        return {
          before: nativeImage.createFromDataURL(before).getSize(),
          after: image.getSize(),
          blueMenu: pixels.some((blue, i) => i % 4 === 0 && blue > 180 && pixels[i + 2] < 80),
        }
      }, comparison)
      expect(images.blueMenu).toBe(true)
      const ratio = variantTop ? images.before.width / images.before.height : 390 / 844
      expect(images.after.width / images.after.height).toBeCloseTo(ratio, 1)
      // Opened over the window, both have the pixels to be drawn larger. They're made once the
      // chat shows the small ones.
      const { id } = (await session.chatSnapshot()).turns[1]
      const large = await waitFor(
        async () => {
          await session.chat.evaluate((turn) => window.gui.openComparison(turn, 'after'), id)
          const shown = (await session.state()).comparison
          return shown?.before && shown.after !== comparison.after ? shown : null
        },
        'the before and after in full',
        { timeout: 8_000 },
      )
      const sizes = await session.app.evaluate(
        ({ nativeImage }, urls) => urls.map((url) => nativeImage.createFromDataURL(url).getSize()),
        [large.before ?? '', large.after],
      )
      expect(sizes[0].width).toBeGreaterThan(images.before.width * 1.5)
      expect(sizes[1].width).toBeGreaterThan(images.after.width * 1.5)
      expect(sizes[1]).toEqual(large.size)
      // The chat keeps the small ones.
      expect((await session.chatSnapshot()).turns[1].preview?.after).toBe(comparison.after)
    } finally {
      await session.close()
    }
  } finally {
    await rm(base, { recursive: true, force: true })
  }
}
