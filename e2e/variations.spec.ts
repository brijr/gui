import type { Page } from '@playwright/test'
import { sleep, waitFor } from './helpers/env'
import { gitStatus } from './helpers/fixtures'
import type { GuiSession } from './helpers/session'
import { expect, test } from './helpers/test'
import { ask, installToolAgent, type Step } from './helpers/tool-agent'

// Variations (docs/variations.md): the agent writes versions of an element behind a switch
// that follows Gui's contract, and preview_variations shows the set in the chat, in a row right
// above the message box, to flip them; the page scrolls the element into view.

/** The fixture's App with a hero in three versions, behind a switch that follows the contract. */
const VARIATIONS_APP = `import { useSyncExternalStore } from 'react'

const KEY = 'gui:variation:hero'
const subscribe = (changed: () => void) => {
  addEventListener('gui:variation', changed)
  return () => removeEventListener('gui:variation', changed)
}
const read = () => localStorage.getItem(KEY) ?? 'original'
const VERSIONS: Record<string, string> = {
  original: 'Ship faster',
  bold: 'Ship faster, today',
  quiet: 'Ship, quietly',
  split: 'Ship faster — together',
}

function Hero() {
  const chosen = useSyncExternalStore(subscribe, read, () => 'original')
  const variant = chosen in VERSIONS ? chosen : 'original'
  return (
    <section data-gui-variation="hero" data-gui-variant={variant} className="hero">
      <h2>{VERSIONS[variant]}</h2>
      <p>Gui shows your app while an agent changes it.</p>
    </section>
  )
}

export default function App() {
  return (
    <main>
      <h1>Gui Vite fixture</h1>
      {/* The hero starts below the fold, so showing it scrolls to it. */}
      <div style={{ height: '150vh' }} />
      <Hero />
    </main>
  )
}
`

const VARIANTS = [
  { id: 'bold', name: 'Bolder headline' },
  { id: 'quiet', name: 'Quieter tone' },
  { id: 'split', name: 'Two-part headline' },
]

/** The agent's message: it writes the versions, then shows them. */
const SHOW: Step[] = [
  { write: { path: 'src/App.tsx', text: VARIATIONS_APP } },
  { name: 'preview_variations', args: { set: 'hero', variants: VARIANTS } },
]

async function showVariations(session: GuiSession) {
  await session.waitForPreview()
  const page = await session.previewPage()
  await installToolAgent(session)
  const [shown] = await ask(session, SHOW)
  expect(shown.isError, JSON.stringify(shown)).not.toBe(true)
  expect(shown.content[0].text).toContain('1 of 3 · Bolder headline')
  return page
}

const row = (session: GuiSession) => session.chat.locator('[data-variations]')
const label = (session: GuiSession) => row(session).locator('[data-variation-label]')
const button = (session: GuiSession, name: string) => row(session).getByRole('button', { name })
const hero = (page: Page) => page.locator('[data-gui-variation="hero"]')
const composer = (session: GuiSession) => session.chat.locator('[data-composer]')

/** Runs the chat's animations out: a hidden test window may not have drawn them yet. */
async function settle(session: GuiSession) {
  await sleep(400)
  await session.chat.evaluate(() => {
    for (const animation of document.getAnimations()) {
      // Endless ones (a spinner) can't finish; they're not what a shot is about.
      try {
        animation.finish()
      } catch {}
    }
  })
}

/** Each of the row's buttons whole, inside the row, and the row inside the chat. */
async function expectRowFits(session: GuiSession) {
  const fits = await row(session).evaluate((card) => {
    const box = card.getBoundingClientRect()
    const buttons = [...card.querySelectorAll('button')].map((el) => el.getBoundingClientRect())
    return (
      buttons.length === 4 &&
      buttons.every((b) => b.width > 0 && b.left >= box.left && b.right <= box.right + 0.5) &&
      box.left >= 0 &&
      box.right <= document.documentElement.clientWidth
    )
  })
  expect(fits).toBe(true)
}

test('the row above the message box flips the versions by click and by ← →, keeps the choice across a reload, and Use this asks the agent to keep it', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  const page = await showVariations(session)
  await expect(label(session)).toHaveText('1 of 3 · Bolder headline')
  await expect(hero(page)).toHaveAttribute('data-gui-variant', 'bold')
  // Showing the set scrolled the hero, below the fold, into view.
  await expect(hero(page)).toBeInViewport({ ratio: 1 })
  await expectRowFits(session)
  await settle(session)
  await session.shot('floating-desktop')

  // ‹ ›, and ← → once the row has the keyboard; past the last comes the original.
  await button(session, 'Next version').click()
  await expect(label(session)).toHaveText('2 of 3 · Quieter tone')
  await expect(hero(page)).toHaveAttribute('data-gui-variant', 'quiet')
  await session.chat.keyboard.press('ArrowRight')
  await expect(label(session)).toHaveText('3 of 3 · Two-part headline')
  await expect(page.locator('h2')).toHaveText('Ship faster — together')
  await session.chat.keyboard.press('ArrowRight')
  await expect(label(session)).toHaveText('Original')
  await expect(hero(page)).toHaveAttribute('data-gui-variant', 'original')
  await session.chat.keyboard.press('ArrowLeft')
  await expect(label(session)).toHaveText('3 of 3 · Two-part headline')
  await session.chat.keyboard.press('ArrowLeft')
  await button(session, 'Previous version').click()
  await expect(label(session)).toHaveText('1 of 3 · Bolder headline')
  await expect(hero(page)).toHaveAttribute('data-gui-variant', 'bold')

  // In the message box ← → move the caret, and in the page they stay the page's: no flip.
  await composer(session).focus()
  await session.chat.keyboard.press('ArrowRight')
  await page.keyboard.press('ArrowRight')
  await sleep(300)
  await expect(label(session)).toHaveText('1 of 3 · Bolder headline')
  await expect(hero(page)).toHaveAttribute('data-gui-variant', 'bold')

  // Scrolled away from the hero, a flip scrolls back to it.
  await page.evaluate(() => window.scrollTo(0, 0))
  await expect(hero(page)).not.toBeInViewport()
  await button(session, 'Next version').click()
  await expect(hero(page)).toHaveAttribute('data-gui-variant', 'quiet')
  await expect(hero(page)).toBeInViewport({ ratio: 1 })

  // The page keeps showing the choice after a reload.
  await page.reload()
  await expect(hero(page)).toHaveAttribute('data-gui-variant', 'quiet')
  await expect(label(session)).toHaveText('2 of 3 · Quieter tone')

  // Use this: a message asks the agent to keep that version, the row goes, and the keyboard
  // is back in the message box.
  await button(session, 'Use this').click()
  const { turn } = await session.waitForTurn(1)
  expect(turn.prompt).toContain(
    'Keep "Quieter tone" (`quiet`) of the "hero" variations as the real code',
  )
  await expect(row(session)).toHaveCount(0)
  expect(await composer(session).evaluate((el) => el.contains(document.activeElement))).toBe(true)
})

test('Esc or × closes the row and changes nothing; undoing the message in the chat takes the versions out', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  const page = await showVariations(session)
  // The user moved on: a later message changed files too.
  await ask(session, [{ css: 'h1 { color: rgb(255, 0, 0); }' }])
  const changed = gitStatus(session.fixture.root)
  expect(changed).not.toBe('')

  // Esc with the row holding the keyboard (a click on the version's name gives it) closes the
  // row, and that's all: the page, the files and the messages stay as they are.
  await label(session).click()
  await session.chat.keyboard.press('Escape')
  await expect(row(session)).toHaveCount(0)
  await expect(hero(page)).toHaveAttribute('data-gui-variant', 'bold')
  expect(gitStatus(session.fixture.root)).toBe(changed)

  const showAgain = async (show: string) => {
    const [shown] = await ask(session, [
      { name: 'preview_variations', args: { set: 'hero', variants: VARIANTS, show } },
    ])
    expect(shown.isError, JSON.stringify(shown)).not.toBe(true)
    await expect(row(session)).toHaveCount(1)
  }

  // × too: the page keeps the version it shows.
  await showAgain('quiet')
  await expect(label(session)).toHaveText('2 of 3 · Quieter tone')
  await button(session, 'Close versions').click()
  await expect(row(session)).toHaveCount(0)
  await expect(hero(page)).toHaveAttribute('data-gui-variant', 'quiet')
  expect(gitStatus(session.fixture.root)).toBe(changed)
  const { turns } = await session.chatSnapshot()
  expect(turns.some((turn) => turn.reverted)).toBe(false)

  // Undoing the message that wrote the versions, in the chat, takes them out and the row too.
  await showAgain('split')
  await session.chat.evaluate((id) => window.gui.restoreTurn(id), turns[0].id)
  await waitFor(() => gitStatus(session.fixture.root) === '', 'the files to be restored')
  await expect(row(session)).toHaveCount(0)
  await expect(hero(page)).toHaveCount(0)
})

test('a set coming up brings the floating chat back from its bubble; while it is up a press in the page leaves the chat out, and collapsed it is the message box with the row', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  const page = await session.previewPage()
  await installToolAgent(session)
  const showChat = session.chat.getByRole('button', { name: 'Show chat' })

  // A press in the page while the agent works hides the chat to its bubble...
  const [shown] = await ask(session, [{ wait: 3000 }, ...SHOW], async () => {
    await page.locator('h1').click()
    await expect(showChat).toBeVisible()
  })
  expect(shown.isError, JSON.stringify(shown)).not.toBe(true)
  // ...and the set coming up brings it back, to choose in its row.
  await expect(showChat).toHaveCount(0)
  await expect(label(session)).toHaveText('1 of 3 · Bolder headline')

  // With the set up, a press in the page leaves the chat out...
  await session.chat.mouse.move(1, 1)
  await hero(page).click()
  await sleep(500)
  await expect(showChat).toHaveCount(0)
  // ...and a moment later it's its message box, one row taller: the versions' row on top.
  const panel = session.chat.locator('[data-chat-panel]')
  await expect(panel).toHaveAttribute('data-collapsed', 'true', { timeout: 10_000 })
  await expect(row(session)).toBeVisible()
  await expectRowFits(session)
  await settle(session)
  const height = () => panel.evaluate((el) => Math.round(el.getBoundingClientRect().height))
  const withRow = await height()
  await session.shot('collapsed')

  // It flips from there, and × takes the row away: the box is back to its own height.
  await button(session, 'Next version').click()
  await expect(label(session)).toHaveText('2 of 3 · Quieter tone')
  await expect(hero(page)).toHaveAttribute('data-gui-variant', 'quiet')
  await button(session, 'Close versions').click()
  await expect(row(session)).toHaveCount(0)
  await expect.poll(height).toBeLessThan(withRow - 24)
  await expect(panel).toHaveAttribute('data-collapsed', 'true')
})

test('docked as the sidebar, the row is above its message box and works there; the row fits a phone-sized preview and the narrowest window', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  const page = await showVariations(session)

  // Floating over a phone-sized preview.
  await session.chrome.evaluate(() => window.gui.setViewport('mobile'))
  await waitFor(
    async () => (await session.state()).preview.viewport === 'mobile',
    'the mobile preview',
  )
  await expect(hero(page)).toBeInViewport()
  await settle(session)
  await session.shot('floating-mobile')
  await session.chrome.evaluate(() => window.gui.setViewport('desktop'))

  // Docked: the row sits above the sidebar's message box, with its buttons and keys.
  await session.chat.evaluate(() => window.gui.toggleDock())
  await waitFor(async () => (await session.chatSnapshot()).meta.docked, 'the chat docked')
  await expect(row(session)).toBeVisible()
  await button(session, 'Next version').click()
  await expect(label(session)).toHaveText('2 of 3 · Quieter tone')
  await expect(hero(page)).toHaveAttribute('data-gui-variant', 'quiet')
  await session.chat.keyboard.press('ArrowLeft')
  await expect(label(session)).toHaveText('1 of 3 · Bolder headline')
  await expect(hero(page)).toHaveAttribute('data-gui-variant', 'bold')
  await expectRowFits(session)
  // The shots show the row at rest: no keyboard ring on ›, and no pointer over it.
  await session.chat.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
  await session.chat.mouse.move(1, 1)
  await settle(session)
  await session.shot('docked')

  // The narrowest window: still whole, docked and floating.
  await session.app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]?.setContentSize(960, 640),
  )
  await sleep(500)
  await expectRowFits(session)
  await settle(session)
  await session.shot('narrow-docked')
  await session.chat.evaluate(() => window.gui.toggleDock())
  await waitFor(async () => !(await session.chatSnapshot()).meta.docked, 'the chat floating')
  await expect(row(session)).toBeVisible()
  await expectRowFits(session)
  await settle(session)
  await session.shot('narrow-floating')

  // Esc in the row closes it there too.
  await label(session).click()
  await session.chat.keyboard.press('Escape')
  await expect(row(session)).toHaveCount(0)
})

// The row names the version on the page: it waits for the page to show it, and when the page
// can't (no switch that follows the contract), it never comes up.
test('the row never shows a version the page does not', async ({ launch }) => {
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  await installToolAgent(session)
  let seen = false
  let asking = true
  const watch = (async () => {
    while (asking) {
      if ((await row(session).count()) > 0) seen = true
      await sleep(50)
    }
  })()
  // The hero has no switch: Gui flips nothing the page reads.
  const [shown] = await ask(session, [
    {
      write: {
        path: 'src/App.tsx',
        text: VARIATIONS_APP.replace('data-gui-variant={variant}', 'data-gui-variant="original"'),
      },
    },
    { name: 'preview_variations', args: { set: 'hero', variants: VARIANTS } },
  ])
  asking = false
  await watch
  expect(shown.isError).toBe(true)
  expect(shown.content[0].text).toContain('Nothing to choose from yet')
  expect(seen).toBe(false)
  await expect(row(session)).toHaveCount(0)
})
