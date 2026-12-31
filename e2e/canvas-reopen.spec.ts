import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { waitFor } from './helpers/env'
import { chooseFromButtonMenu } from './helpers/menus'
import type { GuiSession } from './helpers/session'
import { expect, test } from './helpers/test'

// Canvases that are on disk already: the project's menu finds the ones in the project, whatever
// a git pull did to their canvas.json, opens one kept elsewhere, and the file itself opens Gui.

const frame = (id: string, x: number) => ({ id, name: id, x, y: 0, width: 800, height: 600 })

function writeCanvas(folder: string, name: string, manifest?: string) {
  mkdirSync(join(folder, 'frames'), { recursive: true })
  const whole = { version: 1, name, createdAt: 1, frames: [frame('home', 0)], sections: [] }
  writeFileSync(join(folder, 'canvas.json'), manifest ?? JSON.stringify(whole))
  writeFileSync(join(folder, 'frames', 'home.html'), '<!doctype html><h1>Home</h1>')
}

/** The manifest as `git pull` leaves it when both sides added a frame. */
const conflicted = (name: string) => `{
  "version": 1,
  "name": "${name}",
  "createdAt": 1,
  "frames": [
    ${JSON.stringify(frame('home', 0))},
<<<<<<< HEAD
    ${JSON.stringify(frame('mine', 880))}
=======
    ${JSON.stringify(frame('theirs', 880))}
>>>>>>> 1ef68916d217953a4194d80dff18277105d4cae6
  ],
  "sections": []
}
`

const projectMenu = (session: GuiSession) =>
  session.chrome.locator('header').first().locator('[aria-haspopup="menu"]').first()

const boardAt = (session: GuiSession, folder: string) =>
  waitFor(async () => {
    const state = await session.state()
    return state.project?.root === folder && state.board
  }, `the canvas at ${folder}`)

const showTab = async (session: GuiSession, index: number) => {
  const { tabs } = await session.state()
  const id = tabs[index]?.id ?? ''
  await session.chrome.evaluate((id) => window.gui.selectTab(id), id)
  await waitFor(async () => (await session.state()).activeTab === id, 'the tab')
}

test('the project’s menu finds its canvases on disk, a git conflict and all, and opens others', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  const { root, base } = session.fixture
  await session.waitForPreview()

  // It came with a pull, while the project was open: Gui has never seen it.
  const landing = join(root, 'design', 'landing')
  writeCanvas(landing, 'Landing', conflicted('Landing'))
  for (const id of ['mine', 'theirs'])
    writeFileSync(join(landing, 'frames', `${id}.html`), `<!doctype html><h1>${id}</h1>`)
  // Another of the same name: each goes by its name alone, with its folder on the line under it.
  writeCanvas(join(root, 'design', 'old'), 'Landing')
  const offered = await chooseFromButtonMenu(session.app, projectMenu(session), 'Landing')
  expect(offered.slice(0, 8)).toEqual([
    'Open Project…',
    'New Project…',
    'New Canvas…',
    'Open Existing Canvas…',
    'Clone…',
    'Canvases',
    'Landing',
    'Landing',
  ])
  const board = await boardAt(session, landing)
  expect(board.frames.map(({ id }) => id)).toEqual(['home', 'mine', 'theirs'])
  // Put right in the file as well, with nothing of Gui's left beside it.
  await waitFor(() => {
    const text = readFileSync(join(landing, 'canvas.json'), 'utf8')
    return !text.includes('<<<<<<<') && JSON.parse(text).frames.length === 3
  }, 'the repaired canvas.json')
  expect(readdirSync(landing).sort()).toEqual(['canvas.json', 'frames'])

  // One kept outside the project, by its canvas.json; the menu lists it from then on.
  const brand = join(base, 'brand')
  writeCanvas(brand, 'Brand')
  await showTab(session, 0)
  await session.app.evaluate(
    ({ dialog }, path) => {
      dialog.showOpenDialog = (() =>
        Promise.resolve({ canceled: false, filePaths: [path] })) as typeof dialog.showOpenDialog
    },
    join(brand, 'canvas.json'),
  )
  await chooseFromButtonMenu(session.app, projectMenu(session), 'Open Existing Canvas…')
  await boardAt(session, brand)
  await showTab(session, 0)
  const again = await chooseFromButtonMenu(session.app, projectMenu(session), 'Brand')
  expect(again.slice(5, 8)).toEqual(['Canvases', 'Brand', 'Landing'])
  // Its own tab, not a second one.
  await boardAt(session, brand)
  expect((await session.state()).tabs).toHaveLength(3)
  // Only looked at: nothing was agreed to in either.
  const trusted = join(session.fixture.userData, 'trusted-projects.json')
  expect(existsSync(trusted) ? JSON.parse(readFileSync(trusted, 'utf8')) : []).toEqual([root])
})

test('a canvas.json opened with Gui from the file manager opens its canvas', async ({ launch }) => {
  const session = await launch({ fixture: 'vite', open: 'recent' })
  const folder = join(session.fixture.base, 'landing')
  writeCanvas(folder, 'Landing')
  await session.app.evaluate(
    ({ app }, path) => {
      app.emit('open-file', { preventDefault: () => undefined }, path)
    },
    join(folder, 'canvas.json'),
  )
  expect((await boardAt(session, folder)).name).toBe('Landing')
})

test('a canvas.json opened while Gui is minimized brings its window back', async ({ launch }) => {
  const session = await launch({ fixture: 'vite', open: 'recent' })
  // By its page: once a canvas is open, Gui has windows besides this one.
  const window = await session.app.browserWindow(session.chrome)
  const minimized = () => window.evaluate((win) => win.isMinimized())
  const openMinimized = async (name: string) => {
    const folder = join(session.fixture.base, name)
    writeCanvas(folder, name)
    await window.evaluate((win) => win.minimize())
    await waitFor(minimized, 'the window to minimize')
    await session.app.evaluate(
      ({ app }, path) => {
        app.emit('open-file', { preventDefault: () => undefined }, path)
      },
      join(folder, 'canvas.json'),
    )
    await boardAt(session, folder)
    await waitFor(async () => !(await minimized()), 'the window to come back', { timeout: 10_000 })
  }
  // Two new tabs, then one that's open already.
  await openMinimized('landing')
  await openMinimized('brand')
  await openMinimized('landing')
})

test('a canvas whose id is a number has its pictures, on the start screen and open', async ({
  launch,
}) => {
  // As a browser reads them, the first is no address at all and the second is 0.0.0.1's.
  const ids = ['553878247648', '000000000001']
  const session = await launch({ fixture: 'vite', open: 'recent' })
  const { chrome } = session
  for (const id of ids) {
    writeCanvas(join(session.fixture.userData, 'canvases', id), `Number ${id}`)
    await chrome.evaluate((id) => window.gui.openBoard(id), id)
    await waitFor(async () => (await session.state()).board?.name === `Number ${id}`, 'the canvas')
    // The width of the picture the board drew the frame with, 0 for none.
    await waitFor(
      () =>
        chrome.evaluate(
          () =>
            Number(document.querySelector<HTMLElement>('[data-frame="home"]')?.dataset.thumb) > 0,
        ),
      'the frame’s picture',
    )
    await chrome.evaluate(() => window.gui.newTab())
    await waitFor(async () => !(await session.state()).board, 'the start screen')
    await waitFor(
      () =>
        chrome.evaluate(
          (id) =>
            [...document.querySelectorAll<HTMLImageElement>('img[src^="gui-thumb:"]')].some(
              (image) => image.src.includes(id) && image.naturalWidth > 0,
            ),
          id,
        ),
      'its picture on the start screen',
    )
  }
})
