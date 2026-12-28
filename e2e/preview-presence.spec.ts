import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { waitFor } from './helpers/env'
import { expect, test } from './helpers/test'
import { ask, installToolAgent } from './helpers/tool-agent'

// Steady, non-flashy AI presence in the preview chrome, and no flash regressions when
// transitioning between Design Mode, offscreen selector screenshots, and responsive checks.

const APP = `import { useState } from 'react'
export default function App() {
  const [clicked, setClicked] = useState(false)
  return <main>
    <h1>Presence fixture</h1>
    <button id="go" onClick={() => setClicked(true)}>Go</button>
    {clicked && <p>Clicked</p>}
    <div style={{ height: 2200 }} />
    <section id="footer" style={{ padding: 24 }}>Footer target</section>
  </main>
}`

test('AI preview actions show steady chrome presence and viewport check attribution', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  writeFileSync(join(session.fixture.root, 'src', 'App.tsx'), APP)
  const page = await session.previewPage()
  await expect(page.locator('h1')).toHaveText('Presence fixture')
  await installToolAgent(session)

  // Clicking on full-bleed Desktop shows the steady pill and toolbar accent hairline, which
  // stay while the agent thinks before its next step, naming no action. Noted as they change:
  // a click can be over between two looks from here.
  const shown = await session.chrome.evaluateHandle(() => {
    const seen: string[] = []
    new MutationObserver(() => {
      const pill = document.querySelector('[data-preview-agent]')?.textContent ?? 'no pill'
      const edge = document.querySelector('header[data-agent-active]') ? 'edge' : 'no edge'
      const now = `${pill}, ${edge}`
      if (now !== seen.at(-1)) seen.push(now)
    }).observe(document.body, {
      subtree: true,
      childList: true,
      characterData: true,
      attributeFilter: ['data-agent-active'],
    })
    return seen
  })
  await ask(session, [{ name: 'preview_click', args: { selector: '#go' } }, { wait: 600 }])

  // Once the turn ends no next step is coming, so presence clears without its hold.
  await expect(session.chrome.locator('[data-preview-agent]')).toHaveCount(0, { timeout: 2000 })
  const steps = (await shown.jsonValue()).filter((now) => now !== 'no pill, no edge')
  // What follows is the pill fading out, its edge gone.
  expect(steps.slice(0, 2)).toEqual(['Clicking, edge', 'Using preview, edge'])

  // A responsive check at 390 (Mobile) shows Checking in the device frame label, accent frame border,
  // and "The agent’s check" tooltip on the Viewport button even for a standard device preset.
  await ask(
    session,
    [{ name: 'preview_screenshot', args: { width: 390 } }, { wait: 1500 }],
    async () => {
      await waitFor(
        async () => (await session.state()).preview.viewport === 'mobile',
        'Mobile viewport during check',
      )
      await expect(session.chrome.locator('[data-preview-agent]')).toContainText('Checking Mobile')
      await expect(session.chrome.locator('[data-agent-active]')).toBeVisible()
      const viewportButton = session.chrome.getByRole('button', {
        name: 'Viewport: Mobile',
        exact: true,
      })
      await expect(viewportButton).toHaveAttribute('title', /^The agent’s check · Mobile/)
      await expect(session.chrome.getByText('· Checking')).toBeVisible()
    },
  )

  await waitFor(
    async () => (await session.state()).preview.viewport === 'desktop',
    'Desktop restored after turn',
  )
  await expect(session.chrome.locator('[data-preview-agent]')).toHaveCount(0, { timeout: 5000 })
})

test('leaving Design Mode without clicking never flashes it on a later AI click', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  writeFileSync(join(session.fixture.root, 'src', 'App.tsx'), APP)
  const page = await session.previewPage()
  await expect(page.locator('#go')).toBeVisible()
  await installToolAgent(session)

  // Enter Design Mode, then exit without clicking.
  await session.startPicking()
  const overlay = await session.pickPage()
  await expect(overlay.getByRole('application', { name: 'Design mode' })).toBeVisible()
  await session.chrome.evaluate(() => window.gui.toggleSelect())
  await waitFor(async () => !(await session.state()).preview.selecting, 'Design Mode off')
  await expect(overlay.getByRole('application', { name: 'Design mode' })).toHaveCount(0)

  // Record whether Design Mode ever reappears while the AI clicks.
  await overlay.evaluate(() => {
    const tracker = { sawDesignMode: false }
    ;(window as unknown as { __flashCheck: typeof tracker }).__flashCheck = tracker
    const observer = new MutationObserver(() => {
      if (document.querySelector('[role="application"][aria-label="Design mode"]')) {
        tracker.sawDesignMode = true
      }
    })
    observer.observe(document.body, { childList: true, subtree: true })
  })

  const [clicked] = await ask(session, [{ name: 'preview_click', args: { selector: '#go' } }])
  expect(clicked.isError, JSON.stringify(clicked)).not.toBe(true)
  await expect(page.getByText('Clicked', { exact: true })).toBeVisible()
  await expect(overlay.locator('[data-guide-pointer]')).toBeVisible()

  const sawDesignMode = await overlay.evaluate(
    () =>
      (window as unknown as { __flashCheck: { sawDesignMode: boolean } }).__flashCheck
        .sawDesignMode,
  )
  expect(sawDesignMode).toBe(false)
})

test('off-screen selector screenshot captures without scrolling the live page', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  writeFileSync(join(session.fixture.root, 'src', 'App.tsx'), APP)
  const page = await session.previewPage()
  await expect(page.locator('#footer')).toBeAttached()
  await installToolAgent(session)

  await page.evaluate(() => {
    window.scrollTo({ top: 0, behavior: 'instant' })
    const tracker = { maxScrollY: 0 }
    ;(window as unknown as { __scrollCheck: typeof tracker }).__scrollCheck = tracker
    addEventListener('scroll', () => {
      tracker.maxScrollY = Math.max(tracker.maxScrollY, window.scrollY)
    })
  })

  const [shot] = await ask(session, [{ name: 'preview_screenshot', args: { selector: '#footer' } }])
  expect(shot.isError, JSON.stringify(shot)).not.toBe(true)
  expect(shot.content.some((item) => item.type === 'image')).toBe(true)

  const maxScrollY = await page.evaluate(
    () => (window as unknown as { __scrollCheck: { maxScrollY: number } }).__scrollCheck.maxScrollY,
  )
  expect(maxScrollY).toBe(0)
})
