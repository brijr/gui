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

test('beside a long label, Reload stays in the address field and takes its click', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite', prefs: { chatSidebar: true } })
  await session.waitForPreview()
  const { app, chrome } = session
  // Each newer than the last, and older than main's own next state.
  let sent = 0
  /** The toolbar as main would have it while the agent opens a website, looked at as it's drawn. */
  const field = async (label: string) => {
    const state = await session.state()
    const preview = {
      ...state.preview,
      agent: { label, outside: false },
      website: 'https://www.example.com/pricing',
    }
    await app.evaluate(
      ({ webContents }, next) =>
        webContents
          .getAllWebContents()
          .find((contents) => contents.getURL().endsWith('/index.html'))
          ?.send('state', next),
      { ...state, seq: state.seq + ++sent / 1000, preview },
    )
    return chrome.evaluate(() => {
      const pill = document.querySelector<HTMLElement>('form [data-preview-agent]')
      const form = pill?.closest('form')
      const buttons = [...(form?.querySelectorAll('button') ?? [])]
      const app = buttons.find((button) => button.textContent === 'Back to your app')
      const reload = buttons.find((button) => button.ariaLabel === 'Reload preview')
      if (!pill || !form || !app || !reload) return null
      const takesClick = (button: HTMLElement) => {
        const { left, top, width, height } = button.getBoundingClientRect()
        return button.contains(document.elementFromPoint(left + width / 2, top + height / 2))
      }
      const words = document.createRange()
      words.selectNodeContents(app)
      return {
        // Cut on screen, whole for a screen reader and in the tooltip.
        says: pill.textContent,
        tooltip: pill.title.split('\n')[0],
        spills: pill.scrollWidth > pill.clientWidth,
        past: Math.max(
          0,
          reload.getBoundingClientRect().right - form.getBoundingClientRect().right,
        ),
        reload: takesClick(reload),
        app: takesClick(app) && words.getBoundingClientRect().width <= app.clientWidth,
      }
    })
  }
  for (const width of [960, 1040, 1080, 1280]) {
    await app.evaluate(({ BrowserWindow }, width) => {
      const win = BrowserWindow.getAllWindows().find((one) =>
        one.webContents.getURL().endsWith('/index.html'),
      )
      win?.setSize(width, 700)
    }, width)
    await waitFor(
      () => chrome.evaluate((width) => Math.abs(innerWidth - width) < 24, width),
      `a window ${width}px wide`,
    )
    for (const label of ['Opening website', 'Checking A frame with quite a long name']) {
      await expect
        .poll(() => field(label), { message: `${label} at ${width}px` })
        .toEqual({
          says: label,
          tooltip: label,
          spills: false,
          past: 0,
          reload: true,
          app: true,
        })
    }
  }
})
