import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { BoardManifest } from '../src/shared/board'
import type { BoardState } from '../src/shared/types'
import { sleep, waitFor } from './helpers/env'
import { chooseFromButtonMenu } from './helpers/menus'
import type { GuiSession } from './helpers/session'
import { expect, test } from './helpers/test'
import { ask, installToolAgent } from './helpers/tool-agent'

// A canvas as the user goes back and forth with it: Undo and Redo with the board and the
// agent's turns, a frame open live and back, links between frames, and preview_navigate.
// The agent is a stand-in that runs real canvas and preview tool calls (tool-agent.ts).

async function board(session: GuiSession): Promise<BoardState> {
  return waitFor(async () => (await session.state()).board, 'the canvas')
}

async function openCanvas(session: GuiSession) {
  await session.chrome.getByRole('button', { name: /New canvas/ }).click()
  return board(session)
}

const frameOf = (state: BoardState, id: string) => state.frames.find((frame) => frame.id === id)

const undo = (session: GuiSession) =>
  session.app.evaluate(({ Menu }) => {
    const edit = Menu.getApplicationMenu()?.items.find((item) => item.label === 'Edit')
    edit?.submenu?.items.find((item) => item.label === 'Undo')?.click()
  })

const page = (title: string, body = '') =>
  `<!doctype html><body style="margin:0"><h1>${title}</h1>${body}</body>`

test('new frames take the next free name, however quickly they’re added', async ({ launch }) => {
  const session = await launch({ fixture: 'vite', open: 'recent' })
  await openCanvas(session)
  await session.chrome.evaluate(() => {
    for (let i = 0; i < 3; i++) window.gui.boardAddFrame('mobile', null)
  })
  const three = await waitFor(async () => {
    const state = await board(session)
    return state.frames.length === 3 ? state : null
  }, 'three frames')
  expect(three.frames.map((frame) => frame.name)).toEqual(['Mobile', 'Mobile 2', 'Mobile 3'])

  // Deleting one in the middle doesn't free its number for a name already used after it.
  await session.chrome.evaluate(() => window.gui.boardDelete(['mobile-2']))
  await waitFor(async () => (await board(session)).frames.length === 2, 'the frame deleted')
  await session.chrome.evaluate(() => window.gui.boardAddFrame('mobile', null))
  const names = await waitFor(async () => {
    const state = await board(session)
    return state.frames.length === 3 ? state.frames.map((frame) => frame.name) : null
  }, 'the new frame')
  expect(names).toEqual(['Mobile', 'Mobile 3', 'Mobile 4'])
})

test('Custom Size… in the Frame menu adds a named frame, and the size stays in the menu', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite', open: 'recent' })
  await openCanvas(session)
  const { chrome, app } = session
  const frameButton = chrome.getByRole('button', { name: 'Frame', exact: true })
  const sheet = chrome.getByRole('dialog', { name: 'Custom size' })

  expect(await chooseFromButtonMenu(app, frameButton, 'Custom Size…')).toEqual([
    'Desktop  1440 × 900',
    'Tablet  820 × 1180',
    'Mobile  390 × 844',
    'Custom Size…',
  ])
  await expect(sheet).toBeVisible()
  await sheet.getByRole('textbox', { name: 'Name' }).fill('Banner')
  await sheet.getByRole('textbox', { name: 'Width' }).fill('1200')
  await sheet.getByRole('textbox', { name: 'Height' }).fill('628')
  await sheet.getByRole('button', { name: 'Add frame' }).click()
  await expect(sheet).toHaveCount(0)

  const first = await waitFor(async () => {
    const state = await board(session)
    return state.frames.length === 1 ? state.frames[0] : null
  }, 'the new frame')
  expect(first).toMatchObject({ name: 'Banner', width: 1200, height: 628 })
  expect((await session.state()).viewportPresets).toEqual([
    { name: 'Banner', viewport: '1200x628' },
  ])

  // The size is the menu's now: another frame at it takes the next name.
  expect(await chooseFromButtonMenu(app, frameButton, 'Banner  1200 × 628')).toContain(
    'Banner  1200 × 628',
  )
  const names = await waitFor(async () => {
    const state = await board(session)
    return state.frames.length === 2 ? state.frames.map((frame) => frame.name) : null
  }, 'the second frame')
  expect(names).toEqual(['Banner', 'Banner 2'])
})

test('undo on a canvas: the user’s own change first, never the agent’s turn from a live frame, and turns undo and redo without asking', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite', open: 'recent' })
  await openCanvas(session)
  await installToolAgent(session)
  // Any native dialog is answered (and recorded) rather than shown.
  await session.acceptConsentDialogs()
  const root = (await session.state()).project?.root ?? ''

  await ask(session, [
    {
      name: 'canvas_create_frame',
      args: { name: 'One', width: 1440, height: 900, html: page('One') },
    },
    {
      name: 'canvas_create_frame',
      args: { name: 'Two', width: 1440, height: 900, html: page('Two'), after: ['one'] },
    },
  ])
  const first = await board(session)
  const one = frameOf(first, 'one')
  const two = frameOf(first, 'two')
  if (!one || !two) throw new Error('The first turn made no frames')
  await ask(session, [
    { name: 'canvas_arrange_frames', args: { frames: [{ id: 'one', x: 6000, y: 2000 }] } },
    {
      name: 'canvas_create_frame',
      args: { name: 'Three', width: 390, height: 844, html: page('Three') },
    },
  ])
  const turns = (await session.chatSnapshot()).turns.map((turn) => turn.id)
  expect(turns).toHaveLength(2)

  // The user moves a frame, then opens another live: Undo takes back the move, not the turn.
  await session.chrome.evaluate(() => window.gui.boardArrange([{ id: 'two', x: 9000, y: 3000 }]))
  await waitFor(async () => frameOf(await board(session), 'two')?.x === 9000, 'the user’s move')
  await session.chrome.evaluate(() => window.gui.boardOpenFrame('three'))
  await waitFor(async () => {
    const state = await session.state()
    return state.board?.open === 'three' && state.preview.visible
  }, 'the frame open live')
  await undo(session)
  await waitFor(async () => {
    const state = await board(session)
    return frameOf(state, 'two')?.x === two.x && state.open === 'three'
  }, 'the move undone, the frame still open')
  // Nothing of the user's left to undo: with a frame open, Undo leaves the turn alone.
  await undo(session)

  // Esc with the window's chrome holding the keyboard goes back to the board, and the frame
  // the user opened isn't left selected.
  // (Real input: main sees the key before the page, which Playwright's protocol keys skip.)
  await session.app.evaluate(({ webContents }) => {
    const chrome = webContents
      .getAllWebContents()
      .find((wc) => /\/index\.html(?:[?#]|$)/.test(wc.getURL()))
    chrome?.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
    chrome?.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' })
  })
  const back = await waitFor(async () => {
    const state = await session.state()
    return state.board?.open === null && !state.preview.visible ? state.board : null
  }, 'back on the board')
  expect(back.selection).toEqual([])
  expect(back.frames.map((frame) => frame.id).sort()).toEqual(['one', 'three', 'two'])
  const chat = await session.chatSnapshot()
  expect(chat.turns.map((turn) => turn.reverted)).toEqual([false, false])

  // Moved again and panned: the layout file now differs from how the turn left it.
  await session.chrome.evaluate((id) => {
    window.gui.boardArrange([{ id: 'two', x: 9000, y: 3000 }])
    window.gui.boardCamera({ x: -300, y: -200, zoom: 0.4 }, id)
  }, back.id)
  await waitFor(() => {
    const saved = JSON.parse(readFileSync(join(root, 'canvas.json'), 'utf8')) as BoardManifest
    return saved.frames.find((frame) => frame.id === 'two')?.x === 9000
  }, 'the move saved')

  // Undoing the second turn takes back its frame and its move, keeps the user's later move,
  // and asks nothing: Gui wrote the layout file itself.
  await session.chat.evaluate((id) => window.gui.restoreTurn(id), turns[1])
  await waitFor(async () => {
    const state = await board(session)
    return (
      !frameOf(state, 'three') &&
      frameOf(state, 'one')?.x === one.x &&
      frameOf(state, 'one')?.y === one.y &&
      frameOf(state, 'two')?.x === 9000
    )
  }, 'the second turn undone, the user’s move kept')

  // Undoing the first too leaves the canvas's frames folder in place.
  await session.chat.evaluate((id) => window.gui.restoreTurn(id), turns[0])
  await waitFor(async () => (await board(session)).frames.length === 0, 'the first turn undone')
  expect(existsSync(join(root, 'frames'))).toBe(true)

  // One Redo brings both turns back, where they left their frames (and the user's move).
  await session.chat.evaluate(() => window.gui.redo())
  await waitFor(async () => {
    const state = await board(session)
    return (
      state.frames.length === 3 &&
      frameOf(state, 'one')?.x === 6000 &&
      frameOf(state, 'two')?.x === 9000 &&
      frameOf(state, 'three')?.name === 'Three'
    )
  }, 'both turns redone')
  const redone = await session.chatSnapshot()
  expect(redone.turns.map((turn) => turn.reverted)).toEqual([false, false])
  expect(redone.meta.redoTurnIds).toEqual([])
  const asked = (await session.consentPrompts()).filter((prompt) =>
    /Overwrite/.test(prompt.message),
  )
  expect(asked).toEqual([])
})

test('⌘Z takes back pages the agent wrote and deleted before the user’s older move', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite', open: 'recent' })
  await openCanvas(session)
  await installToolAgent(session)
  await session.acceptConsentDialogs()
  const size = { width: 390, height: 844 }
  await ask(session, [
    { name: 'canvas_create_frame', args: { name: 'One', ...size, html: page('One') } },
    { name: 'canvas_create_frame', args: { name: 'Two', ...size, html: page('Two') } },
    { name: 'canvas_arrange_frames', args: { frames: [{ id: 'one', x: 6000, y: 2000 }] } },
  ])
  const before = await board(session)
  await session.chrome.evaluate(() => window.gui.boardArrange([{ id: 'two', x: 9000, y: 3000 }]))
  await waitFor(async () => frameOf(await board(session), 'two')?.x === 9000, 'the user’s move')

  // The turn ends as soon as the page is gone, before the board has looked.
  await ask(session, [
    { write: { path: 'frames/notes.html', text: page('Notes') } },
    { remove: 'frames/one.html' },
  ])
  const ids = async () => (await board(session)).frames.map((frame) => frame.id).sort()
  await waitFor(async () => (await ids()).join() === 'notes,two', 'the agent’s pages')
  await undo(session)
  await waitFor(async () => (await ids()).join() === 'one,two', 'the turn undone')
  const one = frameOf(before, 'one')
  const place = async (id: string) => {
    const { name, x, y, width, height } = frameOf(await board(session), id) ?? {}
    return { name, x, y, width, height }
  }
  await waitFor(async () => (await place('one')).x === one?.x, 'its frame where it was')
  expect(await place('one')).toEqual({ name: 'One', x: 6000, y: 2000, ...size })
  expect((await place('two')).x).toBe(9000)

  // Then the user's own move, however long after: the canvas has looked at its files by then.
  await sleep(1000)
  await undo(session)
  const two = frameOf(before, 'two')
  await waitFor(async () => (await place('two')).x === two?.x, 'the user’s older move undone')
  expect(await ids()).toEqual(['one', 'two'])
  expect((await place('one')).x).toBe(6000)
})

test('a link between frames opens the other frame, and preview_navigate opens frames only', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite', open: 'recent' })
  await openCanvas(session)
  await installToolAgent(session)
  const results = await ask(session, [
    {
      name: 'canvas_create_frame',
      args: {
        name: 'Alpha',
        width: 1440,
        height: 900,
        html: page('Alpha', '<a id="go" href="beta.html" style="font-size:48px">Beta</a>'),
      },
    },
    {
      name: 'canvas_create_frame',
      args: { name: 'Beta', width: 390, height: 844, html: page('Beta') },
    },
    { name: 'preview_navigate', args: { path: '/frames/alpha.html' } },
    { name: 'preview_navigate', args: { path: '/pricing' } },
    { name: 'preview_navigate', args: { path: 'frames/missing.html' } },
  ])
  expect(results[2].isError).toBeFalsy()
  expect(results[2].content[0].text).toContain('/frames/alpha.html')
  expect(results[3].isError).toBe(true)
  expect(results[3].content[0].text).toContain('canvas_open_frame')
  expect(results[4].isError).toBe(true)
  expect(results[4].content[0].text).toContain('canvas_open_frame')
  // The refused paths left the frame open, with nothing over it.
  const opened = await session.state()
  expect(opened.board?.open).toBe('alpha')
  expect(opened.preview.error).toBeNull()

  // Following the link opens Beta: at its own viewport, and the one the agent is told about.
  const [clicked] = await ask(session, [{ name: 'preview_click', args: { selector: '#go' } }])
  expect(clicked.isError).toBeFalsy()
  await waitFor(async () => {
    const state = await session.state()
    return state.board?.open === 'beta' && state.preview.viewport === 'mobile'
  }, 'the linked frame open')

  // The agent's own Esc is for the page: the frame stays open.
  const [pressed] = await ask(session, [{ name: 'preview_press', args: { key: 'Escape' } }])
  expect(pressed.isError).toBeFalsy()
  expect((await session.state()).board?.open).toBe('beta')
})

test('a frame of no device’s size opens live at exactly its size, and the size menu goes to a device and back', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite', open: 'recent' })
  await openCanvas(session)
  await installToolAgent(session)
  await ask(session, [
    {
      name: 'canvas_create_frame',
      // Phones lay a page out at its meta viewport's width (980px without one).
      args: {
        name: 'Post',
        width: 1080,
        height: 1080,
        html: page('Post').replace(
          '<body',
          '<meta name="viewport" content="width=device-width"><body',
        ),
      },
    },
    { name: 'canvas_open_frame', args: { id: 'post' } },
  ])
  // The live page's own size, read in the preview.
  const inner = () =>
    session.app.evaluate(({ session: sessions, webContents }) => {
      const preview = sessions.fromPartition('persist:gui-preview')
      const wc = webContents
        .getAllWebContents()
        .find((w) => w.session === preview && w.getURL().includes('/frames/post.html'))
      return wc?.executeJavaScript('innerWidth + "x" + innerHeight') ?? null
    })
  const at = (viewport: string, size: string) =>
    waitFor(async () => {
      const state = await session.state()
      const shown =
        state.board?.open === 'post' && state.preview.visible && state.preview.viewport === viewport
      return shown && (await inner()) === size ? state : null
    }, `the frame at ${viewport}`)

  const live = await at('1080x1080', '1080x1080')
  // Drawn smaller to fit the window if need be, like a device frame, and named by its size.
  expect(live.preview.frame?.viewport).toBe('1080x1080')
  expect(live.preview.frame?.scale).toBeLessThanOrEqual(1)
  await expect(session.chrome.getByRole('button', { name: 'Viewport: 1080 × 1080' })).toBeVisible()
  // The agent's own look at the page sees the same size.
  const [snapshot] = await ask(session, [{ name: 'preview_snapshot' }])
  expect(snapshot.content[0].text).toContain('"viewport":{"height":1080,"width":1080}')

  // A device from the size menu, then the frame's own size again.
  await session.chrome.evaluate(() => window.gui.setViewport('mobile'))
  await at('mobile', '390x844')
  await expect(session.chrome.getByRole('button', { name: 'Viewport: Mobile' })).toBeVisible()
  await session.chrome.evaluate(() => window.gui.setViewport('1080x1080'))
  await at('1080x1080', '1080x1080')

  // Resized while open, it's shown at its new size.
  await ask(session, [
    {
      name: 'canvas_arrange_frames',
      args: { frames: [{ id: 'post', width: 1200, height: 630 }] },
    },
  ])
  await at('1200x630', '1200x630')
})

test('a frame turned on its side stays so, and the next one opens upright', async ({ launch }) => {
  const session = await launch({ fixture: 'vite', open: 'recent' })
  await openCanvas(session)
  await session.chrome.evaluate(() => {
    for (let i = 0; i < 2; i++) window.gui.boardAddFrame('mobile', null)
  })
  await waitFor(async () => (await board(session)).frames.length === 2, 'two frames')
  const opened = async (id: string, viewport: string) => {
    await session.chrome.evaluate((frame) => window.gui.boardOpenFrame(frame), id)
    return waitFor(async () => {
      const { board: now, preview } = await session.state()
      return now?.open === id && preview.viewport === viewport && preview.visible ? preview : null
    }, `${id} at ${viewport}`)
  }
  const back = async () => {
    await session.chrome.evaluate(() => window.gui.boardOpenFrame(null))
    await waitFor(async () => !(await board(session)).open, 'the board')
  }

  await opened('mobile', 'mobile')
  await session.chrome.evaluate(() => window.gui.rotateViewport())
  await waitFor(
    async () => (await session.state()).preview.viewport === 'mobile-rotated',
    'the frame on its side',
  )
  await back()
  await opened('mobile-2', 'mobile')
  await back()
  await opened('mobile', 'mobile-rotated')

  // Its size picked from the menu is upright, and stays so too.
  await session.chrome.evaluate(() => window.gui.setViewport('mobile'))
  await back()
  await opened('mobile', 'mobile')
})

// Gui hears of a page being written a moment after the write, and loads the open frame again.
// One the agent opens just after making it can still be on its way in by then, as on a slow
// machine (here its page takes a second to arrive): it comes in all the same.
test('a frame the agent opens just after making it comes in, however slowly its page arrives', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite', open: 'recent' })
  await openCanvas(session)
  // Every request the preview makes waits a second (on the debugger session Gui's inspector
  // shares, inspector.ts `ready`).
  await session.app.evaluate(async ({ session: sessions, webContents }) => {
    const preview = sessions.fromPartition('persist:gui-preview')
    const wc = webContents.getAllWebContents().find((w) => w.session === preview)
    if (!wc) throw new Error('The preview is missing')
    if (!wc.debugger.isAttached()) wc.debugger.attach('1.3')
    await wc.debugger.sendCommand('Network.enable')
    await wc.debugger.sendCommand('Network.emulateNetworkConditions', {
      offline: false,
      latency: 1000,
      downloadThroughput: -1,
      uploadThroughput: -1,
    })
  })
  await installToolAgent(session)
  const [, opened, snapshot] = await ask(session, [
    {
      name: 'canvas_create_frame',
      args: { name: 'Late', width: 390, height: 844, html: page('Arrives late') },
    },
    { name: 'canvas_open_frame', args: { id: 'late' } },
    { name: 'preview_snapshot' },
  ])
  expect(opened.isError).toBeFalsy()
  expect(snapshot.isError).toBeFalsy()
  expect(snapshot.content[0].text).toContain('Arrives late')
  const state = await session.state()
  expect(state.board?.open).toBe('late')
  expect(state.preview.visible).toBe(true)
})

test('the agent renames frames as it arranges them, and makes, changes and deletes a section with one tool', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite', open: 'recent' })
  await openCanvas(session)
  await installToolAgent(session)
  const results = await ask(session, [
    {
      name: 'canvas_create_frame',
      args: { name: 'One', width: 400, height: 300, html: page('1') },
    },
    {
      name: 'canvas_create_frame',
      args: { name: 'Two', width: 400, height: 300, html: page('2') },
    },
    {
      name: 'canvas_arrange_frames',
      args: {
        frames: [
          { id: 'one', x: 0, y: 0, name: 'Hero — calm' },
          { id: 'two', name: 'Hero — bold' },
        ],
      },
    },
    { name: 'canvas_section', args: { action: 'create', name: 'Heroes', frames: ['one', 'two'] } },
  ])
  expect(
    results.every((result) => !result.isError),
    JSON.stringify(results),
  ).toBe(true)
  const built = await board(session)
  expect(frameOf(built, 'one')?.name).toBe('Hero — calm')
  expect(frameOf(built, 'one')?.x).toBe(0)
  expect(frameOf(built, 'two')?.name).toBe('Hero — bold')
  const [section] = built.sections
  expect(section.name).toBe('Heroes')
  expect(section.frames).toEqual(['one', 'two'])

  const [renamed, missingId, deleted] = await ask(session, [
    {
      name: 'canvas_section',
      args: { action: 'update', id: section.id, name: 'Hero options', frames: ['two'] },
    },
    { name: 'canvas_section', args: { action: 'delete' } },
    { name: 'canvas_section', args: { action: 'delete', id: section.id } },
  ])
  expect(renamed.isError).toBeFalsy()
  expect(renamed.content[0].text).toContain('Hero options')
  expect(missingId.isError).toBe(true)
  expect(missingId.content[0].text).toContain('`id`')
  expect(deleted.isError).toBeFalsy()
  const after = await board(session)
  expect(after.sections).toEqual([])
  // Deleting a section leaves its frames.
  expect(after.frames.map((frame) => frame.id).sort()).toEqual(['one', 'two'])
})
