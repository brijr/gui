// Isolated process: Electron stubs must not replace modules used by other fast tests.
import { expect, mock } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { linkDirSync } from '../symlinks'
import { remove } from './remove'

const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'gui-canvas-folders-')))
const userData = join(scratch, 'data')
mkdirSync(join(userData, 'canvases'), { recursive: true })
mock.module('electron', () => ({
  app: { getPath: () => userData, isPackaged: false, getAppPath: () => scratch },
  protocol: { registerSchemesAsPrivileged: () => {}, handle: () => {} },
  nativeImage: { createFromDataURL: () => ({ isEmpty: () => true }) },
  dialog: {},
  net: {},
  session: {},
}))
const { boardIdOf, boardRoot, canvasAt, canvasId, canvasRoot, listBoards } = await import(
  '../../src/main/board'
)
const { openManifest } = await import('../../src/main/board-persistence')
const { pathFromArgs } = await import('../../src/main/open-args')
const { canvasFolderLabel, findCanvasFolders, projectCanvases } = await import(
  '../../src/main/project-canvases'
)

/** Each check, in order; they build on one another's folders. */
async function check(name: string, run: () => Promise<void>) {
  try {
    await run()
  } catch (error) {
    throw new Error(`${name}: ${error instanceof Error ? error.message : error}`, { cause: error })
  }
}

/** A folder holding a manifest, as New Canvas makes one or a clone brings one. */
function canvasFolder(path: string, name = 'Landing') {
  mkdirSync(join(path, 'frames'), { recursive: true })
  writeFileSync(
    join(path, 'canvas.json'),
    JSON.stringify({ version: 1, name, createdAt: 1, frames: [], sections: [] }),
  )
  return path
}

await check(
  'a folder with a canvas.json opens as a canvas wherever it is, by its real path',
  async () => {
    const repo = join(scratch, 'my-app')
    const landing = canvasFolder(join(repo, 'design', 'landing'))
    writeFileSync(join(repo, 'package.json'), '{}')
    expect(await canvasAt(landing)).toBe(landing)
    // The project around it is a project, not a canvas; nor is a folder with another canvas.json.
    expect(await canvasAt(repo)).toBe(null)
    const other = join(scratch, 'not-a-canvas')
    mkdirSync(other)
    writeFileSync(join(other, 'canvas.json'), JSON.stringify({ width: 10 }))
    expect(await canvasAt(other)).toBe(null)
    // Through a link, it's the folder the link points at.
    linkDirSync(landing, join(scratch, 'link'))
    expect(await canvasAt(join(scratch, 'link'))).toBe(landing)
  },
)

await check(
  "a folder's id stays its own across openings, and two clones of one repo get two",
  async () => {
    const one = canvasFolder(join(scratch, 'clone-1', 'design'))
    const two = canvasFolder(join(scratch, 'clone-2', 'design'))
    const id = await canvasId(one)
    expect(id).toMatch(/^[a-z0-9]{12}$/)
    expect(await canvasId(one)).toBe(id)
    const other = await canvasId(two)
    expect(other).not.toBe(id)
    expect(await canvasRoot(id ?? '')).toBe(one)
    expect(await canvasRoot(other ?? '')).toBe(two)
    // Nothing of Gui's goes in the folder: its manifest is as it was.
    expect(JSON.parse(readFileSync(join(one, 'canvas.json'), 'utf8'))).not.toHaveProperty('id')
    expect(await canvasId(join(scratch, 'my-app'))).toBe(null)
  },
)

await check("one in Gui's data is known by its folder's name, as it always was", async () => {
  const root = canvasFolder(boardRoot('0123456789ab'), 'Own')
  expect(boardIdOf(root)).toBe('0123456789ab')
  expect(await canvasId(root)).toBe('0123456789ab')
  expect(await canvasAt(root)).toBe(root)
  expect(await canvasRoot('0123456789ab')).toBe(root)
})

await check(
  'a folder moved or deleted outside Gui stays on the list as missing, named for its folder',
  async () => {
    const gone = canvasFolder(join(scratch, 'gone', 'sketches'), 'Sketches')
    const id = await canvasId(gone)
    rmSync(join(scratch, 'gone'), { recursive: true })
    const listed = (await listBoards()).find((board) => board.id === id)
    expect(listed).toMatchObject({ name: 'sketches', missing: true, folder: gone })
    const own = (await listBoards()).find((board) => board.id === '0123456789ab')
    expect(own).toMatchObject({ name: 'Own', folder: null, missing: false })
  },
)

await check('the list looks at a canvas’s own pages, not at all its folder holds', async () => {
  const folder = canvasFolder(join(scratch, 'crowded'), 'Crowded')
  const at = (path: string, seconds: number) => utimesSync(join(folder, path), seconds, seconds)
  const home = { id: 'home', name: 'Home', x: 0, y: 0, width: 1440, height: 900 }
  const manifest = { version: 1, name: 'Crowded', createdAt: 1, frames: [home], sections: [] }
  writeFileSync(join(folder, 'canvas.json'), JSON.stringify(manifest))
  for (const page of ['home.html', 'export-1.png']) writeFileSync(join(folder, 'frames', page), 'a')
  at('canvas.json', 1000)
  at('frames/home.html', 3000)
  at('frames/export-1.png', 4000)
  at('frames', 2000)
  const id = await canvasId(folder)
  const usedAt = async () => (await listBoards()).find((board) => board.id === id)?.usedAt
  expect(await usedAt()).toBe(3_000_000)
  at('frames', 5000)
  expect(await usedAt()).toBe(5_000_000)
})

await check('a tile shows no frame whose page is missing', async () => {
  const folder = canvasFolder(join(scratch, 'missing pages'), 'Missing')
  const ids = ['one', 'two', 'three']
  const place = { x: 0, y: 0, width: 1440, height: 900 }
  const frames = ids.map((id) => ({ id, name: id, ...place }))
  const manifest = { version: 1, name: 'Missing', createdAt: 1, frames, sections: [] }
  writeFileSync(join(folder, 'canvas.json'), JSON.stringify(manifest))
  for (const id of ['one', 'three']) writeFileSync(join(folder, 'frames', `${id}.html`), id)
  const id = await canvasId(folder)
  const thumbs = join(userData, 'canvas-thumbnails', id ?? '')
  mkdirSync(thumbs, { recursive: true })
  for (const id of ids) writeFileSync(join(thumbs, `${id}.jpg`), 'a')
  const listed = (await listBoards()).find((board) => board.id === id)
  const pictures = listed?.pictures.map((url) => new URL(url).pathname)
  expect(pictures).toEqual(['/one.small', '/three.small'])
})

await check('a git pull that leaves a conflict in canvas.json keeps the canvas', async () => {
  const at = join(scratch, 'pull')
  mkdirSync(at)
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, {
      cwd,
      stdio: 'pipe',
      env: {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      },
    })
  const frame = (id: string, x: number, width = 1440) => ({
    id,
    name: id.toUpperCase(),
    x,
    y: 0,
    width,
    height: 900,
  })
  const write = (repo: string, ...frames: ReturnType<typeof frame>[]) => {
    const folder = join(repo, 'design', 'landing')
    mkdirSync(join(folder, 'frames'), { recursive: true })
    for (const { id } of frames) writeFileSync(join(folder, 'frames', `${id}.html`), id)
    const manifest = { version: 1, name: 'Landing', createdAt: 1, frames, sections: [] }
    writeFileSync(join(folder, 'canvas.json'), `${JSON.stringify(manifest, null, 2)}\n`)
    git(repo, 'add', '.')
    git(repo, 'commit', '-q', '-m', 'canvas')
    return folder
  }
  git(at, 'init', '-q', '--bare', '-b', 'main', 'origin.git')
  const mine = join(at, 'mine')
  const theirs = join(at, 'theirs')
  git(at, 'clone', '-q', 'origin.git', 'mine')
  git(mine, 'checkout', '-q', '-B', 'main')
  const folder = write(mine, frame('home', 0))
  git(mine, 'push', '-q', 'origin', 'main')
  git(at, 'clone', '-q', 'origin.git', 'theirs')
  const id = await canvasId(folder)
  // Each adds a frame, in the same free spot on the board.
  write(theirs, frame('home', 0), frame('theirs', 1520, 390))
  git(theirs, 'push', '-q', 'origin', 'main')
  write(mine, frame('home', 0), frame('mine', 1520))
  expect(() => git(mine, 'pull', '-q', '--no-rebase', 'origin', 'main')).toThrow()
  const conflicted = readFileSync(join(folder, 'canvas.json'), 'utf8')
  expect(conflicted).toContain('<<<<<<<')

  expect(await canvasAt(folder)).toBe(folder)
  expect(await canvasId(folder)).toBe(id)
  const thumbs = join(userData, 'canvas-thumbnails', id ?? '')
  mkdirSync(thumbs, { recursive: true })
  for (const frame of ['home', 'mine', 'theirs']) writeFileSync(join(thumbs, `${frame}.jpg`), 'a')
  const listed = (await listBoards()).find((board) => board.id === id)
  expect(listed).toMatchObject({ name: 'Landing', missing: false })
  // Its tile shows the frames of both sides.
  expect(listed?.pictures.map((url) => new URL(url).pathname)).toEqual([
    '/home.small',
    '/mine.small',
    '/theirs.small',
  ])
  expect(await projectCanvases(mine, [])).toEqual([{ root: folder, name: 'Landing' }])
  const opened = await openManifest(folder)
  expect(opened.frames.map(({ id, name, x, width }) => [id, name, x, width])).toEqual([
    ['home', 'HOME', 0, 1440],
    ['mine', 'MINE', 1520, 1440],
    ['theirs', 'THEIRS', 3040, 390],
  ])
})

await check(
  'a damaged canvas.json is still a canvas beside its frames, and only there',
  async () => {
    const folder = canvasFolder(join(scratch, 'damaged'), 'Damaged')
    writeFileSync(join(folder, 'canvas.json'), '{ "version": 1, "fra')
    expect(await canvasAt(folder)).toBe(null)
    writeFileSync(join(folder, 'frames', 'home.html'), '<h1>Home</h1>')
    expect(await canvasAt(folder)).toBe(folder)
  },
)

await check(
  'a project’s canvases are the ones on disk, and those opened from its menu',
  async () => {
    const shop = join(scratch, 'shop')
    const landing = canvasFolder(join(shop, 'design', 'landing'), 'Landing')
    const nested = canvasFolder(join(shop, 'packages', 'ui', 'sketches'), 'Sketches')
    canvasFolder(join(shop, 'node_modules', 'kit', 'canvas'))
    canvasFolder(join(shop, '.cache', 'canvas'))
    mkdirSync(join(shop, 'data'))
    writeFileSync(join(shop, 'data', 'canvas.json'), '{"width":10}')
    expect(await findCanvasFolders(shop)).toEqual([landing, nested])
    // Out of time, it says what it has.
    let clock = 0
    expect(
      await findCanvasFolders(shop, () => {
        clock += 1000
        return clock
      }),
    ).toEqual([])
    const brand = canvasFolder(join(scratch, 'brand'), 'Brand')
    expect(await projectCanvases(shop, [brand, landing, join(scratch, 'nowhere')])).toEqual([
      { root: brand, name: 'Brand' },
      { root: landing, name: 'Landing' },
      { root: nested, name: 'Sketches' },
    ])
    expect(canvasFolderLabel(shop, landing)).toBe(join('design', 'landing'))
  },
)

await check('a canvas.json opened with Gui is its canvas', async () => {
  const folder = canvasFolder(join(scratch, 'opened with'), 'Opened')
  const file = join(folder, 'canvas.json')
  expect(await canvasAt(file)).toBe(folder)
  expect(await canvasAt(join(scratch, 'nowhere', 'canvas.json'))).toBe(null)
  expect(await canvasAt(join(scratch, 'not-a-canvas', 'canvas.json'))).toBe(null)
  const from = (...args: string[]) => pathFromArgs(['Gui', ...args], scratch)
  expect(from(file)).toBe(file)
  expect(from('--flag', join('opened with', 'canvas.json'), '--other')).toBe(file)
  // As a Linux desktop passes it.
  expect(from(pathToFileURL(file).href)).toBe(file)
  expect(from(folder)).toBe(folder)
  writeFileSync(join(folder, 'package.json'), '{}')
  expect(from(join(folder, 'package.json'))).toBe(null)
  expect(from(join(scratch, 'nowhere'), 'file://%')).toBe(null)
  expect(from()).toBe(null)
})

await remove(scratch)
console.log('canvas folders passed')
