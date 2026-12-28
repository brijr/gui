import { afterEach, beforeEach, expect, mock, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Projects take turns at `localhost:5173`. What a service worker of one keeps must not answer for
// the next, and a project's own must stay: it's what the app works without its server with.

let userData = ''
mock.module('electron', () => ({ app: { getPath: () => userData }, session: {} }))
const { PortOwners } = await import('../src/main/port-owners')

const SHOP = '/projects/shop'
const BLOG = '/projects/blog'
const AT = 'http://localhost:5173/'

const file = () => join(userData, 'preview-ports.json')
const kept = () => (existsSync(file()) ? JSON.parse(readFileSync(file(), 'utf8')) : null)

/** What the preview's session is asked to clear, each answered by the test. */
function storage() {
  const asked: { origin?: string; storages?: string[]; done: () => void; fail: () => void }[] = []
  const clearStorageData = (options: { origin?: string; storages?: string[] } = {}) =>
    new Promise<void>((resolve, reject) => {
      asked.push({ ...options, done: resolve, fail: () => reject(new Error('no')) })
    })
  return { asked, clearStorageData }
}

async function owners(waitMs = 60_000) {
  const cleared = storage()
  const ports = new PortOwners(() => cleared, waitMs)
  await ports.ready()
  return { ports, asked: cleared.asked }
}

async function until(ready: () => unknown, what: string) {
  for (let turn = 0; !ready(); turn++) {
    if (turn > 2000) throw new Error(`Waited for ${what} in vain`)
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
}

const settled = async (promise: Promise<void> | null) => {
  let done = false
  void promise?.then(() => {
    done = true
  })
  await new Promise((resolve) => setImmediate(resolve))
  return done
}

/** The file is written one change at a time: after this one, none asked before is still to come. */
async function written() {
  const { ports } = await owners()
  ports.take('http://localhost:1/', '/last')
  await until(() => kept()?.['http://localhost:1'], 'the last note')
}

const errors = console.error
beforeEach(() => {
  userData = mkdtempSync(join(tmpdir(), 'gui-ports-'))
})
afterEach(async () => {
  await written()
  console.error = errors
  rmSync(userData, { recursive: true, force: true })
})

test('an ordinary start waits for nothing, and clears nothing', async () => {
  const { ports, asked } = await owners()
  // Whose the address was isn't known: it may be this very project's from before.
  expect(ports.take(AT, SHOP)).toBeNull()
  expect(ports.take(AT, SHOP)).toBeNull()
  expect(ports.take('http://localhost:5174/', BLOG)).toBeNull()
  expect(asked).toEqual([])
  await until(() => kept()?.['http://localhost:5174'] === BLOG, 'the note')
  expect(kept()).toEqual({ 'http://localhost:5173': SHOP, 'http://localhost:5174': BLOG })

  // The file is left alone while nothing changes.
  await written()
  rmSync(file())
  ports.take(AT, SHOP)
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(kept()).toBeNull()
  ports.take('http://localhost:5175/', SHOP)
  await until(() => kept()?.['http://localhost:5175'], 'the note')

  // Nor after Gui was closed and opened.
  const later = await owners()
  expect(later.ports.take(AT, SHOP)).toBeNull()
  expect(later.asked).toEqual([])
})

test('another project’s app waits until the service workers there are gone, with their files alone', async () => {
  const { ports, asked } = await owners()
  ports.take(AT, SHOP)
  await until(() => kept(), 'the note')
  const wait = ports.take(`${AT}about?x=1`, BLOG)
  expect(asked).toMatchObject([
    { origin: 'http://localhost:5173', storages: ['serviceworkers', 'cachestorage'] },
  ])
  // The address it's asked for twice, as the page is fetched ahead: cleared once.
  expect(ports.take(AT, BLOG)).toBe(wait)
  expect(await settled(wait)).toBe(false)
  expect(kept()).toEqual({ 'http://localhost:5173': SHOP })

  asked[0]?.done()
  await wait
  expect(ports.take(AT, BLOG)).toBeNull()
  await until(() => kept()['http://localhost:5173'] === BLOG, 'the new note')
  expect(asked).toHaveLength(1)
})

test('only that address is cleared: a port, a scheme and a host are each their own', async () => {
  const { ports, asked } = await owners()
  ports.take(AT, SHOP)
  for (const other of ['https://localhost:5173/', 'http://127.0.0.1:5173/', 'http://localhost/'])
    expect(ports.take(other, BLOG)).toBeNull()
  expect(asked).toEqual([])
})

test('an address that isn’t this computer’s is no one’s', async () => {
  const { ports, asked } = await owners()
  for (const folder of [SHOP, BLOG])
    for (const url of ['https://shop.test/', 'http://192.168.1.4:5173/', 'exp://localhost:8081'])
      expect(ports.take(url, folder)).toBeNull()
  expect(asked).toEqual([])
  expect(kept()).toBeNull()
})

test('when clearing fails the app shows all the same, and it’s tried again the next time', async () => {
  console.error = () => undefined
  const { ports, asked } = await owners()
  ports.take(AT, SHOP)
  const wait = ports.take(AT, BLOG)
  asked[0]?.fail()
  await wait
  const again = ports.take(AT, BLOG)
  expect(asked).toHaveLength(2)
  asked[1]?.done()
  await again
  expect(ports.take(AT, BLOG)).toBeNull()
})

test('clearing that never ends doesn’t hold the app up for long', async () => {
  const { ports, asked } = await owners(5)
  ports.take(AT, SHOP)
  await ports.take(AT, BLOG)
  expect(ports.take(AT, BLOG)).not.toBeNull()
  expect(asked).toHaveLength(2)
})

test('a third project that comes while it clears waits for its own turn', async () => {
  const { ports, asked } = await owners()
  ports.take(AT, SHOP)
  const second = ports.take(AT, BLOG)
  const third = ports.take(AT, '/projects/docs')
  asked[0]?.done()
  await second
  await until(() => asked.length === 2, 'the second clearing')
  expect(await settled(third)).toBe(false)
  asked[1]?.done()
  await third
  expect(ports.take(AT, '/projects/docs')).toBeNull()
})

test('asked before the file is read, it waits for that and then does the same', async () => {
  writeFileSync(file(), JSON.stringify({ 'http://localhost:5173': SHOP }))
  const { asked, clearStorageData } = storage()
  const ports = new PortOwners(() => ({ clearStorageData }), 60_000)
  const wait = ports.take(AT, BLOG)
  expect(wait).not.toBeNull()
  await until(() => asked.length === 1, 'the clearing')
  expect(await settled(wait)).toBe(false)
  asked[0]?.done()
  await wait
  expect(ports.take(AT, BLOG)).toBeNull()
})

test('a damaged file is nobody’s, and is written anew', async () => {
  for (const text of ['{"http://localhost:5173":', '[1]', '{"http://localhost:5173":7}', '']) {
    writeFileSync(file(), text)
    const { ports, asked } = await owners()
    expect(ports.take(AT, BLOG)).toBeNull()
    expect(asked).toEqual([])
    await until(() => readFileSync(file(), 'utf8').includes(BLOG), 'the note')
  }
})

test('it keeps the addresses used last, however many a plain folder goes through', async () => {
  const { ports, asked } = await owners()
  ports.take(AT, SHOP)
  ports.take('http://localhost:3000/', SHOP)
  for (let port = 50_000; port < 50_199; port++) {
    ports.take(`http://localhost:${port}/`, SHOP)
    if (port === 50_100) ports.take(AT, SHOP)
  }
  // Of the 201, the one not used since is forgotten.
  expect(ports.take('http://localhost:3000/', BLOG)).toBeNull()
  void ports.take(AT, BLOG)
  expect(asked.map(({ origin }) => origin)).toEqual(['http://localhost:5173'])
  await until(() => Object.keys(kept() ?? {}).length === 200, 'the file at its limit')
})
