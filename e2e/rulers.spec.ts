import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { Point, Rect, RulerGuide } from '../src/shared/types'
import { waitFor } from './helpers/env'
import { chooseFromGuideMenu } from './helpers/menus'
import type { GuiSession } from './helpers/session'
import { expect, test } from './helpers/test'
import { ask, installToolAgent, type ToolResult } from './helpers/tool-agent'

// Rulers and guides over the preview (main/guides.ts, app/rulers.tsx): ⇧R shows them, a guide
// is dragged out of a ruler, kept in page pixels (per project, in prefs), moves with the page's
// content, snaps to the element under the pointer, and goes back onto its ruler to go away.

/** What Playwright passes to `app.evaluate` callbacks. */
type ElectronModule = typeof import('electron/main')

/** A guide's strip is this thick (main/guides.ts), its line the middle pixel. */
const STRIP = 7
const LINE = 3

type InputEvent =
  | {
      type: 'mouseMove' | 'mouseDown' | 'mouseUp'
      x: number
      y: number
      held?: boolean
      right?: boolean
    }
  | { type: 'keyDown' | 'char' | 'keyUp'; keyCode: string; shift?: boolean }

interface Layout {
  preview: Rect | null
  strips: { axis: RulerGuide['axis']; bounds: Rect }[]
}

/** Runs in main: where the preview is, and the guides' strips shown over it. */
function layout({ BrowserWindow, WebContentsView }: ElectronModule, strip: number): Layout {
  const win = BrowserWindow.getAllWindows()[0]
  const views = (win?.contentView.children ?? []).filter(
    (view): view is InstanceType<typeof WebContentsView> =>
      view instanceof WebContentsView && view.getVisible(),
  )
  // The preview sits in its clipping View: its window bounds add the clip's.
  const isPreview = (view: (typeof win.contentView.children)[number]) =>
    view instanceof WebContentsView && /^http:\/\/localhost:/.test(view.webContents.getURL())
  const clip = win?.contentView.children.find(
    (child) => !(child instanceof WebContentsView) && child.children.some(isPreview),
  )
  const preview = (clip ?? win?.contentView)?.children.find(isPreview)
  const outer = clip?.getBounds() ?? { x: 0, y: 0 }
  const local = preview instanceof WebContentsView ? preview.getBounds() : null
  const strips = views
    .filter((view) => view.webContents.getURL() === 'about:blank')
    .map((view) => view.getBounds())
    .filter((bounds) => bounds.width === strip || bounds.height === strip)
    .map((bounds) => ({ axis: bounds.height === strip ? ('y' as const) : ('x' as const), bounds }))
  return {
    preview: local ? { ...local, x: local.x + outer.x, y: local.y + outer.y } : null,
    strips,
  }
}

/**
 * Runs in main: real input to the window's chrome, the preview, or the strip of the guide on
 * `axis`, as the user's pointer and keys would give it (points in that view's coordinates).
 */
function input(
  { BrowserWindow, WebContentsView }: ElectronModule,
  { to, events }: { to: 'chrome' | 'preview' | RulerGuide['axis']; events: InputEvent[] },
) {
  const win = BrowserWindow.getAllWindows()[0]
  if (!win) throw new Error('No window')
  const views = win.contentView.children.filter(
    (view): view is InstanceType<typeof WebContentsView> =>
      view instanceof WebContentsView && view.getVisible(),
  )
  // The preview sits in its clipping View (which shows it only when visible).
  const preview = win.contentView.children
    .flatMap((child) =>
      child instanceof WebContentsView ? [child] : child.getVisible() ? child.children : [],
    )
    .find(
      (view): view is InstanceType<typeof WebContentsView> =>
        view instanceof WebContentsView &&
        view.getVisible() &&
        /^http:\/\/localhost:/.test(view.webContents.getURL()),
    )
  const target =
    to === 'chrome'
      ? win.webContents
      : to === 'preview'
        ? preview?.webContents
        : views.find((view) => {
            const { width, height } = view.getBounds()
            return (
              view.webContents.getURL() === 'about:blank' &&
              (to === 'y' ? height === 7 : width === 7)
            )
          })?.webContents
  if (!target) throw new Error(`Nothing to send input to (${to})`)
  if (to === 'preview') target.focus()
  // Hidden windows let only marked moves reach Gui's overlays (window-presentation.ts).
  const marked = globalThis as { guiE2eInput?: boolean }
  marked.guiE2eInput = true
  try {
    for (const event of events) {
      if ('keyCode' in event) {
        target.sendInputEvent({
          type: event.type,
          keyCode: event.keyCode,
          modifiers: event.shift ? ['shift'] : [],
        })
        continue
      }
      const x = Math.round(event.x)
      const y = Math.round(event.y)
      const modifiers: 'leftbuttondown'[] = event.held ? ['leftbuttondown'] : []
      if (event.type === 'mouseMove') target.sendInputEvent({ type: 'mouseMove', x, y, modifiers })
      else
        target.sendInputEvent({
          type: event.type,
          x,
          y,
          button: event.right ? 'right' : 'left',
          clickCount: 1,
        })
    }
  } finally {
    marked.guiE2eInput = false
  }
}

/** Presses from `from` and moves to `to` in steps, holding the button; `release` lets go there. */
function drag(from: Point, to: Point, release = true): InputEvent[] {
  const steps = 8
  const moves = Array.from({ length: steps }, (_, i) => ({
    type: 'mouseMove' as const,
    x: from.x + ((to.x - from.x) * (i + 1)) / steps,
    y: from.y + ((to.y - from.y) * (i + 1)) / steps,
    held: true,
  }))
  return [
    { type: 'mouseMove', ...from },
    { type: 'mouseDown', ...from },
    ...moves,
    ...(release ? [{ type: 'mouseUp' as const, ...to }] : []),
  ]
}

const shiftR: InputEvent[] = [
  { type: 'keyDown', keyCode: 'R', shift: true },
  { type: 'char', keyCode: 'R', shift: true },
  { type: 'keyUp', keyCode: 'R', shift: true },
]

/** The project's guides as Gui saved them (prefs.json, never the project). */
function savedGuides(session: GuiSession): RulerGuide[] {
  const prefs = JSON.parse(readFileSync(join(session.fixture.userData, 'prefs.json'), 'utf8'))
  return Object.values((prefs.guides ?? {}) as Record<string, RulerGuide[]>)[0] ?? []
}

/** Waits for prefs.json to hold exactly `guides`: the file is written a moment after the change. */
function guidesSaved(session: GuiSession, guides: RulerGuide[], label: string) {
  return waitFor(() => isDeepStrictEqual(savedGuides(session), guides), label)
}

/** Runs in main: whether View → Rulers is checked. */
function menuChecked({ Menu }: ElectronModule) {
  return Menu.getApplicationMenu()?.getMenuItemById('rulers')?.checked ?? null
}

/** Runs in main: the axis of each guide drawn as selected (its line has an outline). */
async function selectedGuides({ BrowserWindow, WebContentsView }: ElectronModule) {
  const found: RulerGuide['axis'][] = []
  for (const view of BrowserWindow.getAllWindows()[0]?.contentView.children ?? []) {
    if (!(view instanceof WebContentsView) || !view.getVisible()) continue
    if (view.webContents.getURL() !== 'about:blank') continue
    const drawn = await view.webContents.executeJavaScript(
      "/px/.test(document.body.querySelector('div')?.style.boxShadow ?? '')",
    )
    if (drawn) found.push(view.getBounds().height === 7 ? 'y' : 'x')
  }
  return found
}

/** Where an element's edge is on the page, in its CSS pixels (scrolled or not). */
async function pageEdge(session: GuiSession, selector: string, edge: 'top' | 'left') {
  const preview = await session.previewPage()
  return preview
    .locator(selector)
    .evaluate(
      (el, side) =>
        el.getBoundingClientRect()[side] + (side === 'top' ? window.scrollY : window.scrollX),
      edge,
    )
}

test('guides come out of the rulers, keep to the page, move, snap and go back', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  const rulers = session.chrome.locator('[data-ruler]')
  const position = session.chrome.locator('[data-ruler-position]')
  const view = () => session.app.evaluate(layout, STRIP)
  const send = (to: 'chrome' | 'preview' | RulerGuide['axis'], events: InputEvent[]) =>
    session.app.evaluate(input, { to, events })

  // The toolbar's Rulers button, the View menu and ⇧R are one switch.
  const toggle = session.chrome.getByRole('button', { name: 'Rulers', exact: true })
  const expectOn = async (on: boolean) => {
    await expect(rulers).toHaveCount(on ? 2 : 0)
    await expect(toggle).toHaveAttribute('aria-pressed', String(on))
    expect(await session.app.evaluate(menuChecked)).toBe(on)
  }

  // ⇧R with the page focused shows the rulers, and the page moves over for them.
  await expectOn(false)
  await session.shot('rulers-toolbar-off')
  const before = (await view()).preview
  await send('preview', shiftR)
  await expectOn(true)
  await session.shot('rulers-toolbar-on')
  await waitFor(async () => (await view()).preview?.y === (before?.y ?? 0) + 20, 'room for rulers')

  // Out of the top ruler, onto the heading's top edge: a horizontal guide there, in page pixels.
  const top = await session.chrome.locator('[data-ruler="top"]').boundingBox()
  if (!top) throw new Error('No top ruler')
  const { preview } = await view()
  if (!preview) throw new Error('No preview')
  const heading = await session.viewBox('h1')
  const onHeading = { x: preview.x + heading.x + 40, y: preview.y + heading.y }
  await send('chrome', drag({ x: top.x + 200, y: top.y + 10 }, onHeading, false))
  const headingTop = Math.round(await pageEdge(session, 'h1', 'top'))
  await expect(position).toHaveText(`y ${headingTop}`)
  await send('chrome', [{ type: 'mouseUp', ...onHeading }])
  await guidesSaved(session, [{ axis: 'y', at: headingTop }], 'the guide to be saved')
  await expect(position).toHaveCount(0)
  const strip = async (axis: RulerGuide['axis']) => {
    const found = (await view()).strips.find((each) => each.axis === axis)
    if (!found) throw new Error(`No ${axis} guide on the page`)
    return found.bounds
  }
  /** Where a guide at `at` page pixels is drawn, `from` the page's edge in the window. */
  const lineAt = async (at: number, from: number, scroll = 0) => {
    const { frame, zoom } = (await session.state()).preview
    return from + Math.floor((at - scroll) * (frame?.scale ?? zoom))
  }
  expect((await strip('y')).y + LINE).toBe(await lineAt(headingTop, preview.y))

  // Hovering the guide shows where it is, on its ruler.
  await send('y', [{ type: 'mouseMove', x: 300, y: LINE }])
  await expect(position).toHaveText(`y ${headingTop}`)
  await session.shot('rulers-desktop-hover')
  await send('y', [{ type: 'mouseMove', x: 300, y: STRIP + 20 }])

  // Another viewport (scaled to fit): the guide is at the same page y, drawn at the new scale;
  // a vertical one out of the left ruler lands on the button's left edge, in page pixels.
  await session.chrome.evaluate(() => window.gui.setViewport('mobile'))
  await waitFor(async () => (await session.state()).preview.frame?.viewport === 'mobile', 'mobile')
  // Guides show again once the frame is at rest (mid-morph they're hidden).
  const mobile = await waitFor(async () => {
    const now = await view()
    const resting = now.strips.some((each) => each.axis === 'y')
    return resting && now.preview && now.preview.width < preview.width ? now.preview : null
  }, 'the mobile frame at rest')
  await waitFor(
    async () => (await strip('y')).y + LINE === (await lineAt(headingTop, mobile.y)),
    'the guide at the heading at the mobile scale',
  )
  const left = await session.chrome.locator('[data-ruler="left"]').boundingBox()
  if (!left) throw new Error('No left ruler')
  const button = await session.viewBox('button.counter')
  // Just inside it, where the guide snaps to its edge: at some scales the edge itself is a
  // fraction of a pixel in, and the pointer, on whole ones, would be beside the button.
  const onButton = { x: mobile.x + button.x + 2, y: mobile.y + button.y + button.height / 2 }
  await send('chrome', drag({ x: left.x + 10, y: left.y + 300 }, onButton))
  const buttonLeft = Math.round(await pageEdge(session, 'button.counter', 'left'))
  await guidesSaved(
    session,
    [
      { axis: 'y', at: headingTop },
      { axis: 'x', at: buttonLeft },
    ],
    'the second guide to be saved',
  )
  // Its strip opens a moment after (the guides overlay opens it).
  await waitFor(
    async () =>
      (await view()).strips.some(
        (each) => each.axis === 'x' && each.bounds.x + LINE === Math.floor(mobile.x + button.x),
      ),
    'the vertical guide on the button',
  )
  expect((await strip('x')).x + LINE).toBe(await lineAt(buttonLeft, mobile.x))
  await session.shot('rulers-mobile')

  // Scrolled, the horizontal guide stays on the heading; the vertical one stays put.
  const page = await session.previewPage()
  await page.evaluate(() => {
    document.body.style.minHeight = '3000px'
    window.scrollTo(0, 20)
  })
  await waitFor(
    async () => (await strip('y')).y + LINE === (await lineAt(headingTop, mobile.y, 20)),
    'the guide to scroll with the heading',
  )
  expect((await strip('x')).x + LINE).toBe(await lineAt(buttonLeft, mobile.x))
  await page.evaluate(() => window.scrollTo(0, 0))
  await waitFor(
    async () => (await strip('y')).y + LINE === (await lineAt(headingTop, mobile.y)),
    'the guide back with the heading',
  )

  // Dragged onto the button's top edge, the guide snaps to it.
  const yStrip = await strip('y')
  const buttonNow = await session.viewBox('button.counter')
  const grab = { x: mobile.x + buttonNow.x + 5 - yStrip.x, y: LINE }
  const target = { x: grab.x, y: mobile.y + buttonNow.y + 2 - yStrip.y }
  await send('y', drag(grab, target))
  const buttonTop = Math.round(await pageEdge(session, 'button.counter', 'top'))
  await waitFor(
    () => savedGuides(session).some((guide) => guide.axis === 'y' && guide.at === buttonTop),
    'the guide to snap to the button',
  )

  // Back onto the top ruler, it goes away.
  const moved = await strip('y')
  await send('y', drag({ x: 100, y: LINE }, { x: 100, y: mobile.y - moved.y - 12 }))
  await guidesSaved(session, [{ axis: 'x', at: buttonLeft }], 'the guide to be removed')
  expect((await view()).strips.filter((each) => each.axis === 'y')).toHaveLength(0)

  // ⇧R typed into a field in the page types an R; the rulers stay.
  await page.evaluate(() => {
    const field = document.createElement('input')
    field.id = 'typing'
    document.body.prepend(field)
    field.focus()
  })
  await send('preview', shiftR)
  await expect(page.locator('#typing')).toHaveValue('R')
  await expect(rulers).toHaveCount(2)

  // Outside it, ⇧R hides them, and the guides with them; they're kept for next time.
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
  await send('preview', shiftR)
  await expect(rulers).toHaveCount(0)
  await waitFor(async () => (await view()).strips.length === 0, 'the guides to hide')
  await expect(page.locator('#typing')).toHaveValue('R')
  await guidesSaved(session, [{ axis: 'x', at: buttonLeft }], 'the guide kept with the rulers off')
  await expectOn(false)

  // The toolbar's button turns them on, ⇧R (here in Gui's own window) off, and it again.
  await toggle.click()
  await expectOn(true)
  await waitFor(async () => (await view()).strips.length === 1, 'the kept guide to show')

  // Main says what the rulers show only when it changes, so rulers drawn anew ask where they
  // are: when the window's page loads again (as after a crash) with nothing else changing,
  // and back with their tab.
  await session.chrome.reload()
  await session.chrome.waitForFunction(() => 'gui' in window)
  await expectOn(true)
  const { activeTab } = await session.state()
  await session.chrome.evaluate(() => window.gui.newTab())
  await expect(rulers).toHaveCount(0)
  const added = (await session.state()).activeTab
  await session.chrome.evaluate((id) => window.gui.selectTab(id), activeTab)
  await expect(rulers).toHaveCount(2)
  await session.chrome.evaluate((id) => window.gui.closeTab(id), added)
  await expect(session.chrome.getByRole('tablist')).toHaveCount(0)
  await expect(rulers).toHaveCount(2)

  await send('chrome', shiftR)
  await expectOn(false)
  await toggle.click()
  await expectOn(true)
  await toggle.click()
  await expectOn(false)
})

test('a guide is selected with a click, and deleted with a key or from its menu', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  const position = session.chrome.locator('[data-ruler-position]')
  const send = (to: 'chrome' | 'preview' | RulerGuide['axis'], events: InputEvent[]) =>
    session.app.evaluate(input, { to, events })
  const strips = async () => (await session.app.evaluate(layout, STRIP)).strips
  const press = (keyCode: string): InputEvent[] => [
    { type: 'keyDown', keyCode },
    { type: 'keyUp', keyCode },
  ]
  // The line's own look, not the ruler's label, which a guide under the pointer has too.
  const selected = (axes: RulerGuide['axis'][]) =>
    expect.poll(() => session.app.evaluate(selectedGuides)).toEqual(axes)
  /** A click on the guide, the pointer then off it. */
  const click = async (axis: RulerGuide['axis']) => {
    const at = axis === 'x' ? { x: LINE, y: 200 } : { x: 200, y: LINE }
    await send(axis, [
      { type: 'mouseMove', ...at },
      { type: 'mouseDown', ...at },
      { type: 'mouseUp', ...at },
      { type: 'mouseMove', x: at.x + 40, y: at.y + 40 },
    ])
  }

  // The toolbar's button: a key sent to a page that has only just loaded can go unheard.
  await session.chrome.getByRole('button', { name: 'Rulers', exact: true }).click()
  await expect(session.chrome.locator('[data-ruler]')).toHaveCount(2)
  const top = await session.chrome.locator('[data-ruler="top"]').boundingBox()
  const left = await session.chrome.locator('[data-ruler="left"]').boundingBox()
  if (!top || !left) throw new Error('No rulers')
  await send('chrome', drag({ x: top.x + 200, y: top.y + 10 }, { x: top.x + 200, y: top.y + 500 }))
  await waitFor(() => savedGuides(session).length === 1, 'the horizontal guide')
  await send(
    'chrome',
    drag({ x: left.x + 10, y: left.y + 400 }, { x: left.x + 60, y: left.y + 400 }),
  )
  await waitFor(() => savedGuides(session).length === 2, 'the vertical guide')
  await waitFor(async () => (await strips()).length === 2, 'both guides over the page')
  const [y, x] = savedGuides(session)

  // A click selects a guide and moves nothing; Esc lets go of it, and Delete then does nothing.
  await click('y')
  await selected(['y'])
  await expect(position).toHaveText(`y ${y.at}`)
  await session.shot('rulers-guide-selected')
  // A Windows contrast theme would paint the line in the background's color, and drop the shadow
  // that makes the selected one thicker.
  for (const page of session.app.context().pages()) {
    if (page.url() !== 'about:blank') continue
    await page.emulateMedia({ forcedColors: 'active' })
    const [drawn, asked] = await page.evaluate(() => {
      const line = document.body.querySelector('div')
      if (!line) throw new Error('No line')
      return [getComputedStyle(line), line.style].map(({ backgroundColor, boxShadow }) => ({
        color: backgroundColor,
        outlined: boxShadow !== 'none',
      }))
    })
    expect(drawn).toEqual(asked)
    await page.emulateMedia({ forcedColors: null })
  }
  await send('y', press('Escape'))
  await selected([])
  await send('y', press('Delete'))
  expect(await strips()).toHaveLength(2)

  // One selected lets go of the other; Delete deletes only the selected one.
  await click('y')
  await selected(['y'])
  await click('x')
  await selected(['x'])
  await expect(position).toHaveText(`x ${x.at}`)
  await send('x', press('Delete'))
  await guidesSaved(session, [y], 'the selected guide to be deleted')
  await waitFor(async () => (await strips()).length === 1, 'its line to go')

  // A right-click offers to delete the other.
  const at = { x: 200, y: LINE }
  const offered = await chooseFromGuideMenu(session.app, 'Delete Guide', () =>
    send('y', [
      { type: 'mouseMove', ...at },
      { type: 'mouseDown', ...at, right: true },
      { type: 'mouseUp', ...at, right: true },
    ]),
  )
  expect(offered).toEqual(['Delete Guide'])
  await guidesSaved(session, [], 'the guide to be deleted from its menu')
  await waitFor(async () => (await strips()).length === 0, 'no guides over the page')
})

test('the agent reads the guides with what nearly lines up, and places its own', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  await session.waitForPreview()
  await installToolAgent(session)
  const rulers = session.chrome.locator('[data-ruler]')
  const view = () => session.app.evaluate(layout, STRIP)
  const said = (result: ToolResult) => result.content.map((item) => item.text ?? '').join('\n')

  // The rulers are off and there are no guides: the message names none.
  await expect(rulers).toHaveCount(0)
  const [none] = await ask(session, [{ context: 'Guides' }])
  expect(none.content).toEqual([])

  // The agent places a horizontal guide 3px above the button and a vertical one: the rulers
  // come on, the guides show over the page and are saved like the user's.
  const buttonTop = await pageEdge(session, 'button.counter', 'top')
  const above = Math.round(buttonTop) - 3
  const [placed] = await ask(session, [
    {
      name: 'preview_guides',
      args: {
        add: [
          { direction: 'horizontal', at: above },
          { direction: 'vertical', at: 30 },
        ],
      },
    },
  ])
  const text = said(placed)
  expect(placed.isError).toBeFalsy()
  expect(text).toContain('Guides added 2.')
  expect(text).toContain('they are on now')
  expect(text).toContain(`- horizontal at ${above}`)
  // The button's top edge, just below the guide, with a selector to act on.
  const miss = new RegExp(
    `button\\.counter "count is 0" top edge at ([\\d.]+), ([\\d.]+)px below the horizontal guide at ${above}\\. Selector: #root > main > button`,
  ).exec(text)
  expect(miss, text).not.toBeNull()
  expect(Number(miss?.[2])).toBeCloseTo(buttonTop - above, 1)
  await expect(rulers).toHaveCount(2)
  await guidesSaved(
    session,
    [
      { axis: 'y', at: above },
      { axis: 'x', at: 30 },
    ],
    "the agent's guides to be saved",
  )
  await waitFor(async () => (await view()).strips.length === 2, 'the guides over the page')

  // The next message names them, in page pixels at the viewport's width.
  const [context] = await ask(session, [{ context: 'Guides' }])
  expect(said(context)).toMatch(
    new RegExp(
      `^Guides \\(page pixels, at \\d+px wide\\): vertical at 30; horizontal at ${above}\\.$`,
    ),
  )

  // Taken away by position, they're gone from the page and from prefs.
  const [removed] = await ask(session, [
    {
      name: 'preview_guides',
      args: {
        remove: [
          { direction: 'horizontal', at: above },
          { direction: 'vertical', at: 30 },
        ],
      },
    },
  ])
  expect(said(removed)).toContain('Guides removed 2.')
  expect(said(removed)).toContain('The project has no guides.')
  await guidesSaved(session, [], 'the guides to be removed')
  await waitFor(async () => (await view()).strips.length === 0, 'the guides off the page')
})
