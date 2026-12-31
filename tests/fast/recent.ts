// Actual recent.ts in a child process: its Electron stub does not affect other test modules.
import { mock } from 'bun:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import * as fsPromises from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const userData = realpathSync(mkdtempSync(join(tmpdir(), 'gui-recent-')))

// A drive that doesn't answer: looking anything up on it never ends.
const real = { ...fsPromises }
const DEAD = '/Volumes/Dead/'
const lookups: string[] = []
let answerDead: () => void = () => {}
mock.module('node:fs/promises', () => ({
  ...real,
  realpath: (path: string) => {
    if (!path.startsWith(DEAD)) return real.realpath(path)
    lookups.push(path)
    return new Promise((resolve) => {
      answerDead = () => resolve(path)
    })
  },
}))
mock.module('electron', () => ({
  app: { getPath: () => userData, addRecentDocument() {}, clearRecentDocuments() {} },
}))
const { addRecent, loadRecent, onRecentMoved, removeRecent, withChats } = await import(
  '../../src/main/recent'
)

const file = join(userData, 'recent-projects.json')
const good = { root: '/projects/shop', name: 'shop', openedAt: 1 }

try {
  assert.deepEqual(await loadRecent(), [], 'no file')

  // What a crash, a bad disk or a hand edit leaves: only entries that are projects are kept.
  const damaged: Array<[string, unknown[]]> = [
    ['[null]', []],
    [JSON.stringify([null, good]), [good]],
    [JSON.stringify(['/projects/shop', good]), [good]],
    [JSON.stringify([{ name: 'shop', openedAt: 1 }, good]), [good]],
    [JSON.stringify([{ root: 5, name: 'shop' }, { root: '', name: 'shop' }, good]), [good]],
    [JSON.stringify([{ root: '/projects/shop', name: 7 }, good]), [good]],
    [JSON.stringify({ root: '/projects/shop', name: 'shop' }), []],
    ['"/projects/shop"', []],
    ['[{"root": "/projects/shop", "name"', []],
    ['', []],
  ]
  for (const [contents, kept] of damaged) {
    writeFileSync(file, contents)
    assert.deepEqual(await loadRecent(), kept, contents)
  }

  writeFileSync(file, JSON.stringify([null, { root: 5 }, 'x', good]))
  // What a new tab does for its start screen (tab.ts): it threw on the null entry.
  assert.deepEqual(await withChats(await loadRecent()), [
    { ...good, chat: null, picture: undefined, usedAt: 1, open: false },
  ])
  // Opening a project threw the same way; now it leaves a clean file behind.
  const next = await addRecent({ root: '/projects/blog', name: 'blog' })
  assert.deepEqual(
    next.map((project) => project.root),
    ['/projects/blog', '/projects/shop'],
  )
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), next)
  console.log('Damaged recent projects passed.')

  /** A saved chat, in the file Gui keeps for a project whose real path is `path`. */
  const saveChat = (path: string, prompt: string) => {
    const name = createHash('sha1').update(path).digest('hex').slice(0, 16)
    mkdirSync(join(userData, 'chats'), { recursive: true })
    const turns = [{ id: 't', index: 0, prompt, items: [], status: 'done', startedAt: 1 }]
    writeFileSync(
      join(userData, 'chats', `${name}.json`),
      JSON.stringify({ version: 1, agentId: 'claude', sessionId: null, turns, checkpoints: {} }),
    )
  }
  const prompts = (list: Awaited<ReturnType<typeof withChats>>) =>
    list.map((project) => project.chat?.prompt ?? null)
  const settled = () => new Promise((resolve) => setTimeout(resolve, 50))
  const project = (root: string) => ({ root, name: 'app', openedAt: 1 })

  // Projects on it are listed with their chats all the same, and only one is asked for at a time.
  const dead = [1, 2, 3, 4].map((n) => project(`${DEAD}p${n}`))
  for (const { root } of dead) saveChat(root, `On ${root}`)
  const gone = project(join(userData, 'deleted'))
  saveChat(gone.root, 'In a deleted folder')
  const saved = [...dead, gone]
  writeFileSync(file, JSON.stringify(saved))
  const expected = [...dead.map(({ root }) => `On ${root}`), 'In a deleted folder']
  for (let i = 0; i < 3; i++)
    assert.deepEqual(prompts(await withChats(await loadRecent())), expected)
  await settled()
  assert.deepEqual(lookups, [dead[0].root], 'one unanswered lookup, however many tabs ask')
  assert.deepEqual(await loadRecent(), saved, 'nothing dropped')
  // Taking one off the list, or opening a project, doesn't wait either.
  assert.equal((await withChats(await removeRecent(dead[3].root))).length, 4)
  assert.equal((await withChats(await addRecent({ root: userData, name: 'local' }))).length, 5)
  // The drive is back: the rest are looked up, still one by one.
  for (const { root } of dead.slice(0, 3)) {
    assert.equal(lookups.at(-1), root)
    answerDead()
    await settled()
  }
  assert.equal(lookups.length, 4)
  answerDead()
  await settled()

  // A folder that's a link by now has the chat of where it leads, once the disk said so.
  const folder = join(userData, 'real-folder')
  const link = project(join(userData, 'link'))
  mkdirSync(folder)
  symlinkSync(folder, link.root, 'junction')
  saveChat(folder, 'At the real folder')
  let told = 0
  onRecentMoved(() => told++)
  assert.deepEqual(prompts(await withChats([link])), [null])
  await settled()
  assert.equal(told, 1)
  assert.deepEqual(prompts(await withChats([link])), ['At the real folder'])
  await settled()
  assert.equal(told, 1, 'told once')
  console.log('Recent projects on a dead drive passed.')
} finally {
  rmSync(userData, { recursive: true, force: true })
}
