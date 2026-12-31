// A picture that can't be deleted as its project leaves the start screen's list (recent-pictures.ts),
// in a child process: its stand-ins do not affect other test modules.
import { mock } from 'bun:test'
import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ELECTRON_EXPORTS } from '../electron-stand-in'

const real = { ...fs }
const userData = realpathSync(mkdtempSync(join(tmpdir(), 'gui-recent-pictures-')))

/** What another program holds: how many more times each file can't be deleted, or read. */
const undeletable = new Map<string, number>()
const unreadable = new Set<string>()
const refuse = (path: unknown) => {
  throw Object.assign(new Error(`EBUSY: held, '${path}'`), { code: 'EBUSY' })
}
mock.module('node:fs/promises', () => ({
  ...real,
  rm: (async (...args: Parameters<typeof fs.rm>) => {
    const left = undeletable.get(String(args[0])) ?? 0
    undeletable.set(String(args[0]), left - 1)
    if (left > 0) refuse(args[0])
    return real.rm(...args)
  }) as typeof fs.rm,
  readFile: (async (...args: Parameters<typeof fs.readFile>) => {
    if (unreadable.has(String(args[0]))) refuse(args[0])
    return real.readFile(...args)
  }) as typeof fs.readFile,
}))
mock.module('electron', () => ({
  ...ELECTRON_EXPORTS,
  app: {
    ...ELECTRON_EXPORTS.app,
    getPath: () => userData,
    addRecentDocument() {},
    clearRecentDocuments() {},
  },
}))
const said: string[] = []
console.error = (...args: unknown[]) => said.push(args.map(String).join(' '))

const { addRecent, keepPicture, loadRecent, removeRecent, tidyPictures } = await import(
  '../../src/main/recent'
)

const listFile = join(userData, 'recent-projects.json')
const folder = join(userData, 'project-pictures')
const pictures = () => readdirSync(folder).sort()
const listed = async () => (await loadRecent()).map((project) => project.name)

/** Opened and pictured; gives its picture's path. */
async function pictured(name: string) {
  const before = existsSync(folder) ? pictures() : []
  await addRecent({ root: `/work/${name}`, name })
  assert.equal(await keepPicture(`/work/${name}`, Buffer.from(name)), true)
  const added = pictures().find((file) => !before.includes(file))
  assert.ok(added)
  return join(folder, added)
}

try {
  const shop = await pictured('shop')
  const blog = await pictured('blog')
  const notes = await pictured('notes')

  // Held for a moment, by a virus scanner or a backup: it's tried again, and gone right away.
  undeletable.set(blog, 2)
  await removeRecent('/work/blog')
  assert.equal(existsSync(blog), false, 'tried again')
  assert.deepEqual(said, [])

  // Held for longer: the project is off the list all the same, and its picture waits.
  undeletable.set(notes, Number.POSITIVE_INFINITY)
  await removeRecent('/work/notes')
  assert.deepEqual(await listed(), ['shop'])
  assert.equal(existsSync(notes), true)
  assert.equal(said.length, 1)

  // While nobody can say what's on the list, no picture goes, and the list stays as it is.
  undeletable.clear()
  said.length = 0
  const both = pictures()
  assert.equal(both.length, 2)
  const list = readFileSync(listFile, 'utf8')
  const entry = JSON.stringify({ root: '/work/shop', name: 'shop', openedAt: 1 })
  for (const text of [
    '',
    '[{"root": "/work/sh',
    '{}',
    'null',
    '[null]',
    `[${entry}, {"root": 5}]`,
  ]) {
    writeFileSync(listFile, text)
    await tidyPictures()
    assert.deepEqual(pictures(), both, `a damaged list: ${text}`)
    assert.equal(readFileSync(listFile, 'utf8'), text)
  }
  rmSync(listFile)
  await tidyPictures()
  assert.deepEqual(pictures(), both, 'no list')
  assert.equal(existsSync(listFile), false)
  writeFileSync(listFile, list)
  unreadable.add(listFile)
  await tidyPictures()
  assert.deepEqual(pictures(), both, 'a list another program holds')
  unreadable.clear()

  // The next start: it goes, and nothing else does, in that folder or beside it.
  writeFileSync(join(userData, 'prefs.json'), '{}')
  mkdirSync(join(folder, 'a folder'))
  await tidyPictures()
  assert.equal(existsSync(notes), false, 'gone at the next start')
  assert.equal(readFileSync(shop, 'utf8'), 'shop')
  assert.equal(existsSync(join(folder, 'a folder')), true)
  assert.equal(existsSync(join(userData, 'prefs.json')), true)
  assert.equal(readFileSync(listFile, 'utf8'), list)

  // An empty list is a whole one.
  undeletable.set(shop, Number.POSITIVE_INFINITY)
  await removeRecent('/work/shop')
  assert.equal(existsSync(shop), true)
  undeletable.clear()
  await tidyPictures()
  assert.deepEqual(pictures(), ['a folder'])
  console.log('Pictures that couldn’t be deleted passed.')
} finally {
  rmSync(userData, { recursive: true, force: true })
}
