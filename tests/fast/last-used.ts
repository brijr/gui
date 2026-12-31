// When projects and canvases were last used (last-used.ts), and the pictures of the projects on
// the start screen (recent-pictures.ts), in a child process: its Electron stub does not affect
// other test modules.
import { mock, setSystemTime } from 'bun:test'
import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ELECTRON_EXPORTS } from '../electron-stand-in'

const userData = realpathSync(mkdtempSync(join(tmpdir(), 'gui-last-used-')))
let serve: (request: { url: string }) => Promise<Response> = () => Promise.reject()
mock.module('electron', () => ({
  ...ELECTRON_EXPORTS,
  app: {
    ...ELECTRON_EXPORTS.app,
    getPath: () => userData,
    getAppPath: () => userData,
    addRecentDocument() {},
    clearRecentDocuments() {},
  },
  protocol: {
    ...ELECTRON_EXPORTS.protocol,
    handle: (_scheme: string, handler: typeof serve) => {
      serve = handler
    },
  },
}))
// What notes every few minutes that a project is still open, for the test to run.
let noted: (() => void) | null = null
const { setInterval: realInterval, clearInterval: realClear } = globalThis
const timer = { unref: () => timer }
globalThis.setInterval = ((run: () => void) => {
  noted = run
  return timer
}) as unknown as typeof setInterval
globalThis.clearInterval = ((of: unknown) => {
  if (of === timer) noted = null
  else realClear(of as NodeJS.Timeout)
}) as typeof clearInterval

const { addRecent, clearRecent, keepPicture, loadRecent, removeRecent, withChats } = await import(
  '../../src/main/recent'
)
const { flushLastUsedSync, inUse } = await import('../../src/main/last-used')
const { forgetCanvas, listBoards, registerThumbProtocol } = await import('../../src/main/board')

const recentFile = join(userData, 'recent-projects.json')
const timesFile = join(userData, 'last-used.json')
const pictures = join(userData, 'project-pictures')
const saved = (): Record<string, number> => JSON.parse(readFileSync(timesFile, 'utf8'))
const listed = async () => withChats(await loadRecent())
/** Waits until `there`, two seconds at most: a busy computer writes slowly. */
async function until(there: () => boolean) {
  for (let i = 0; i < 100 && !there(); i++) await new Promise((resolve) => setTimeout(resolve, 20))
}
const DAY = 24 * 3600_000
/** Time stands still, but for this */
let now = 1_800_000_000_000
const later = (ms: number) => {
  now += ms
  setSystemTime(now)
}
later(0)

try {
  // From before Gui kept these times, or damaged: the opening, then, and nothing thrown.
  const project = (name: string, openedAt: number) => ({ root: `/work/${name}`, name, openedAt })
  writeFileSync(recentFile, JSON.stringify([project('shop', 900), project('blog', 800)]))
  writeFileSync(timesFile, '{"/work/blog": 5000, "/work/shop": "soon", "x": null}')
  assert.deepEqual(
    (await listed()).map(({ name, usedAt, open }) => [name, usedAt, open]),
    [
      ['shop', 900, false],
      ['blog', 5000, false],
    ],
  )

  // Open, and left a day later: that's when it was last used, not when it was opened.
  let told = 0
  await addRecent({ root: '/work/shop', name: 'shop' })
  const leave = inUse('/work/shop', () => told++)
  const again = inUse('/work/shop', () => told++)
  const shop = async () => (await listed()).find((each) => each.name === 'shop')
  assert.equal((await shop())?.open, true)
  later(DAY)
  again()
  assert.equal((await shop())?.open, true, 'still open in the other tab')
  leave()
  assert.deepEqual([(await shop())?.open, (await shop())?.usedAt], [false, now])
  later(DAY)
  leave()
  assert.deepEqual([(await shop())?.usedAt, told], [now - DAY, 2], 'left once')
  assert.equal(noted, null, 'nothing is noted while nothing is open')

  // A crash: nothing says that it was left, but it was noted as open not long before.
  const crashed = inUse('/work/blog', () => {})
  later(2 * DAY)
  assert.ok(noted)
  ;(noted as () => void)()
  await until(() => saved()['/work/blog'] === now)
  assert.equal(saved()['/work/blog'], now)

  // Quitting: the file has it before Gui is gone, which nothing after this could see to.
  later(DAY)
  crashed()
  flushLastUsedSync()
  assert.equal(saved()['/work/blog'], now)
  assert.equal(saved()['/work/shop'], now - 4 * DAY, 'the others keep theirs')

  // Taken off the list while it's open: closing it doesn't bring it back.
  const removed = inUse('/work/blog', () => told++)
  await removeRecent('/work/blog')
  later(DAY)
  removed()
  flushLastUsedSync()
  assert.deepEqual([saved()['/work/blog'], told], [undefined, 2])

  await removeRecent('/work/shop')

  // A full list: the one not used for the longest falls off, though others were opened before it.
  const many = Array.from({ length: 12 }, (_, i) => project(`p${i}`, now - (i + 1) * DAY))
  writeFileSync(recentFile, JSON.stringify(many))
  inUse('/work/p11', () => {})()
  later(DAY)
  const full = await addRecent({ root: '/work/new', name: 'new' })
  assert.deepEqual(
    full.map((each) => each.name),
    ['new', 'p11', 'p0', 'p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8', 'p9'],
  )
  console.log('Times of leaving passed.')

  // A picture is kept for a project on the list, in the last one's place.
  const jpeg = Buffer.from('a small picture')
  registerThumbProtocol()
  const picture = async (name: string) =>
    (await listed()).find((each) => each.name === name)?.picture
  assert.equal(await picture('p0'), undefined)
  assert.equal(await keepPicture('/work/p0', jpeg), true)
  const first = (await picture('p0')) ?? ''
  assert.match(first, /^gui-thumb:\/\/project\/[0-9a-f]{32}\?v=\d+$/)
  assert.equal(first.includes('work'), false, 'its name doesn’t say which folder')
  assert.deepEqual(Buffer.from(await (await serve({ url: first })).arrayBuffer()), jpeg)
  const [name] = readdirSync(pictures)
  utimesSync(join(pictures, name), 1, 1)
  const old = await picture('p0')
  assert.equal(await keepPicture('/work/p0', Buffer.from('another')), true)
  assert.equal(readdirSync(pictures).length, 1)
  assert.notEqual(await picture('p0'), old, 'the start screen loads the new one')
  // Bigger than any should be, or empty: the last one stays.
  await keepPicture('/work/p0', Buffer.alloc(2 * 1024 * 1024))
  await keepPicture('/work/p0', Buffer.alloc(0))
  assert.equal(readFileSync(join(pictures, name), 'utf8'), 'another')
  // Damaged or gone: the tile goes without, and nothing outside that folder is ever served.
  writeFileSync(join(pictures, name), '')
  assert.equal(await picture('p0'), undefined)
  writeFileSync(join(pictures, name), 'another')
  // Only a picture's own name is looked up, so an address can't name another file.
  writeFileSync(join(pictures, 'other.jpg'), 'other')
  for (const path of ['0'.repeat(32), 'other', '..%2frecent-projects', ''])
    assert.equal((await serve({ url: `gui-thumb://project/${path}` })).status, 404, path)

  // Off the list, its picture goes: removed, pushed off by others, or the whole list cleared.
  assert.equal(await keepPicture('/work/p1', jpeg), true)
  assert.equal(await keepPicture('/work/p9', jpeg), true)
  writeFileSync(join(pictures, 'left-over.jpg.tmp'), 'half')
  await removeRecent('/work/p0')
  assert.equal(readdirSync(pictures).length, 2, 'and what a crash left behind')
  assert.equal(existsSync(join(pictures, name)), false)
  assert.equal(await keepPicture('/work/p0', jpeg), false, 'nor does one still open bring it back')
  assert.equal(readdirSync(pictures).length, 2)
  await addRecent({ root: '/work/a', name: 'a' })
  await addRecent({ root: '/work/b', name: 'b' })
  assert.equal(readdirSync(pictures).length, 1, 'p9 fell off')
  await clearRecent()
  assert.deepEqual(readdirSync(pictures), [])
  flushLastUsedSync()
  assert.deepEqual(saved(), {}, 'nothing says what was used')
  console.log('Pictures passed.')

  // Canvases: open or edited, whichever is later, with the thumbnails their first frames have.
  const canvas = (id: string, frames: string[], edited: number) => {
    const root = join(userData, 'canvases', id)
    mkdirSync(join(root, 'frames'), { recursive: true })
    mkdirSync(join(userData, 'canvas-thumbnails', id), { recursive: true })
    const layout = { x: 0, y: 0, width: 100, height: 100 }
    const manifest = {
      version: 1,
      name: id,
      frames: frames.map((id) => ({ id, name: id, ...layout })),
    }
    for (const id of frames) writeFileSync(join(root, 'frames', `${id}.html`), id)
    writeFileSync(join(root, 'canvas.json'), JSON.stringify(manifest))
    utimesSync(join(root, 'canvas.json'), edited / 1000, edited / 1000)
  }
  const [framed, recent] = ['aaaaaaaaaaaa', 'bbbbbbbbbbbb']
  const frames = Array.from({ length: 9 }, (_, i) => `f${i}`)
  canvas(framed, frames, now - 9 * DAY)
  canvas(recent, [], now - 2 * DAY)
  for (const frame of ['f0', 'f2', 'f8'])
    writeFileSync(join(userData, 'canvas-thumbnails', framed, `${frame}.jpg`), frame)
  const ids = async () => (await listBoards()).map(({ id, usedAt, open }) => [id, usedAt, open])
  assert.deepEqual(await ids(), [
    [recent, now - 2 * DAY, false],
    [framed, now - 9 * DAY, false],
  ])
  const closed = inUse(framed, () => {})
  assert.equal((await listBoards())[0].open, true)
  closed()
  later(DAY)
  assert.deepEqual(await ids(), [
    [framed, now - DAY, false],
    [recent, now - 3 * DAY, false],
  ])
  // Only frames that have a thumbnail, and of its first six.
  const shown = (await listBoards())[0].pictures
  assert.deepEqual(
    shown.map((url) => new URL(url).pathname),
    ['/f0.small', '/f2.small'],
  )
  assert.equal(await (await serve({ url: shown[1] })).text(), 'f2')
  await forgetCanvas(framed)
  flushLastUsedSync()
  assert.deepEqual(saved(), {})
  console.log('Canvases passed.')
} finally {
  setSystemTime()
  globalThis.setInterval = realInterval
  rmSync(userData, { recursive: true, force: true })
}
