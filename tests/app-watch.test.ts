import { afterAll, expect, mock, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { AppChange } from '../src/main/app-watch'
import { IS_WINDOWS } from '../src/shared/platform'
import type { WindowState, WorkspaceApp } from '../src/shared/types'
import { ELECTRON_EXPORTS } from './electron-stand-in'

// The whole of it: another file's own stand-in may leave out what the tab's modules use.
mock.module('electron', () => ELECTRON_EXPORTS)
const { ProjectTab } = await import('../src/main/tab')
const { AppWatch } = await import('../src/main/app-watch')

const VITE = '{ "scripts": { "dev": "vite" }, "devDependencies": { "vite": "7" } }'
/** What an install puts into `.bin` for it */
const VITE_BIN = IS_WINDOWS ? 'vite.cmd' : 'vite'
const roots: string[] = []
const watches: { close(): void }[] = []
afterAll(() => {
  for (const watch of watches.splice(0)) watch.close()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function folder() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gui-watch-'))
  roots.push(root)
  return root
}

/** A tab on a project with nothing running, watching for an app: looks again on `look`. */
function waitingTab() {
  const root = folder()
  let watching = true
  let starts = 0
  let later = 0
  const chat = { turnRunning: false }
  const tab = Object.assign(Object.create(ProjectTab.prototype), {
    state: { project: { root, devCommand: null }, setup: null } as unknown as WindowState,
    apps: [] as WorkspaceApp[],
    resources: { chat, devServer: { cwd: '', setCwd: (cwd: string) => cwd } },
    appWatcher: {
      close: () => {
        watching = false
      },
      waitForPackages: () => later++,
    },
    patch(patch: object) {
      Object.assign(tab.state, patch)
    },
    showSavedTarget() {},
    async setUpAndStart() {
      if (!tab.state.setup?.apps) starts++
    },
  })
  return {
    chat,
    root,
    look: (change: AppChange | null = null) => tab.checkForApp(change) as Promise<void>,
    later: () => later,
    add(folder: string) {
      mkdirSync(join(root, folder), { recursive: true })
      writeFileSync(join(root, folder, 'package.json'), VITE)
    },
    remove: (folder: string) => rmSync(join(root, folder), { recursive: true }),
    now: () => ({
      runs: tab.state.project.devCommand ? (tab.state.project.appDir ?? '.') : null,
      asks: tab.state.setup?.apps?.map((app: WorkspaceApp) => app.dir) ?? null,
      watching,
      starts,
    }),
  }
}

test('an app the agent makes in a folder starts once its turn is over', async () => {
  const { chat, look, add, now } = waitingTab()
  chat.turnRunning = true
  add('my-app')
  await look()
  expect(now()).toEqual({ runs: null, asks: null, watching: true, starts: 0 })
  chat.turnRunning = false
  await look()
  expect(now()).toMatchObject({ runs: 'my-app', asks: null, watching: false, starts: 1 })
})

test('while Gui only offers an app, one that needs no asking still starts', async () => {
  const { look, add, now } = waitingTab()
  add('docs')
  await look()
  expect(now()).toMatchObject({ runs: null, asks: ['docs'], watching: true, starts: 0 })
  await look()
  expect(now()).toMatchObject({ asks: ['docs'], watching: true, starts: 0 })
  add('')
  await look()
  expect(now()).toMatchObject({ runs: '.', asks: null, watching: false, starts: 1 })
})

test('an app that was offered and is gone is offered no more', async () => {
  const { look, add, remove, now } = waitingTab()
  add('docs')
  await look()
  remove('docs')
  await look()
  expect(now()).toMatchObject({ runs: null, asks: null, watching: true })
})

test('an app from a terminal is only offered until its packages are there', async () => {
  const { root, look, later, add, now } = waitingTab()
  add('my-app')
  for (const changed of ['folder', 'own'] as const) {
    await look(changed)
    expect(now()).toEqual({ runs: null, asks: ['my-app'], watching: true, starts: 0 })
  }
  // Nothing installs it: there's nothing to wait for but a click.
  expect(later()).toBe(0)
  mkdirSync(join(root, 'my-app/node_modules/vite'), { recursive: true })
  await look('folder')
  expect(now()).toMatchObject({ runs: null, asks: ['my-app'], starts: 0 })
  expect(later()).toBe(1)
  writeFileSync(join(root, 'my-app/node_modules/vite/package.json'), '{ "bin": "vite.js" }')
  mkdirSync(join(root, 'my-app/node_modules/.bin'))
  writeFileSync(join(root, `my-app/node_modules/.bin/${VITE_BIN}`), '')
  // The install writes its lockfile last: a start before it would soon be followed by another.
  await look('folder')
  expect(now()).toMatchObject({ runs: null, asks: ['my-app'], starts: 0 })
  expect(later()).toBe(2)
  writeFileSync(join(root, 'my-app/package-lock.json'), '{}')
  await look('folder')
  expect(now()).toMatchObject({ runs: 'my-app', asks: null, watching: false, starts: 1 })
})

test('an app installed without a lockfile starts once nothing changes any more', async () => {
  const { root, look, later, add, now } = waitingTab()
  add('my-app')
  mkdirSync(join(root, 'my-app/node_modules/.bin'), { recursive: true })
  mkdirSync(join(root, 'my-app/node_modules/vite'))
  writeFileSync(join(root, 'my-app/node_modules/vite/package.json'), '{ "bin": "vite.js" }')
  writeFileSync(join(root, `my-app/node_modules/.bin/${VITE_BIN}`), '')
  await look('folder')
  expect(now()).toMatchObject({ asks: ['my-app'], starts: 0 })
  expect(later()).toBe(1)
  await look('none')
  expect(now()).toMatchObject({ runs: 'my-app', starts: 1 })
})

test('an app from a terminal with nothing to install starts at once', async () => {
  const { root, look, add, now } = waitingTab()
  add('my-app')
  writeFileSync(join(root, 'my-app/package.json'), '{ "scripts": { "dev": "npx vite" } }')
  await look('folder')
  expect(now()).toMatchObject({ runs: 'my-app', starts: 1 })
})

test('an app of the agent, or of the project itself, is installed as ever', async () => {
  const agent = waitingTab()
  agent.add('my-app')
  await agent.look()
  expect(agent.now()).toMatchObject({ runs: 'my-app', starts: 1 })
  const own = waitingTab()
  own.add('')
  await own.look('own')
  expect(own.now()).toMatchObject({ runs: '.', starts: 1 })
  // One of its workspaces is installed with it.
  const mono = waitingTab()
  writeFileSync(join(mono.root, 'package.json'), '{ "workspaces": ["apps/*"] }')
  mono.add('apps/web')
  await mono.look('own')
  expect(mono.now()).toMatchObject({ runs: 'apps/web', starts: 1 })
})

/** Longer than changes take to be heard of and to settle */
const HEARD_MS = 1000

/** The real watcher on a new folder, counting its looks; `write` puts a file in the project. */
async function watched() {
  const root = folder()
  const seen = { looks: 0, change: null as AppChange | null }
  const watch = new AppWatch(root, (change) => {
    seen.looks++
    seen.change = change
  })
  watches.push(watch)
  await sleep(HEARD_MS)
  seen.looks = 0
  return {
    root,
    watch,
    seen,
    write(file: string, text = VITE) {
      mkdirSync(join(root, file, '..'), { recursive: true })
      writeFileSync(join(root, file), text)
    },
    async looks(atLeast = 1) {
      const end = Date.now() + 8000
      while (seen.looks < atLeast && Date.now() < end) await sleep(20)
      await sleep(HEARD_MS)
      return seen.looks
    },
  }
}

test.concurrent('an app made in a new folder from a terminal is looked at once', async () => {
  const { write, looks, seen } = await watched()
  write('my-app/index.html', '')
  write('my-app/package.json')
  for (let i = 0; i < 300; i++) write(`my-app/src/${i}.js`, '')
  for (let i = 0; i < 300; i++) write(`my-app/node_modules/p${i}/package.json`, '{}')
  expect(await looks()).toBe(1)
  expect(seen.change).toBe('folder')
  write('package.json')
  expect(await looks(2)).toBe(2)
  expect(seen.change).toBe('own')
  write('my-app/package.json', '{}')
  expect(await looks(3)).toBe(3)
  expect(seen.change).toBe('folder')
}, 20_000)

test.concurrent('while an install goes on it looks every now and then', async () => {
  const { watch, write, looks, seen } = await watched()
  write('my-app/package.json')
  expect(await looks()).toBe(1)
  write('my-app/node_modules/vite/package.json', '{}')
  expect(await looks(2)).toBe(2)
  write('my-app/node_modules/other/package.json', '{}')
  await sleep(3 * HEARD_MS)
  expect(seen.looks).toBe(2)
  watch.waitForPackages()
  expect(await looks(3)).toBe(3)
  expect(seen.change).toBe('none')
  await sleep(3 * HEARD_MS)
  expect(seen.looks).toBe(3)
}, 20_000)

test.concurrent('it stops looking for more once nothing new came for a while', async () => {
  const { watch, write, looks, seen } = await watched()
  const inside = watch as unknown as { until: number; timer: unknown }
  write('my-app/README.md', '')
  // A busy Windows can take seconds to say that something changed.
  for (let tries = 0; !inside.until && tries < 100; tries++) await sleep(100)
  await sleep(HEARD_MS)
  const { until } = inside
  expect(until - Date.now()).toBeGreaterThan(9 * 60_000)
  await sleep(3 * HEARD_MS)
  expect(inside.until).toBe(until)
  inside.until = 0
  await sleep(3 * HEARD_MS)
  expect(inside.timer).toBeNull()
  // Until something does.
  expect(seen.looks).toBe(0)
  write('other/package.json')
  expect(await looks()).toBe(1)
}, 20_000)

test.concurrent('a package.json written in several goes is one look, and an app that was here none', async () => {
  const root = folder()
  mkdirSync(join(root, 'docs'))
  writeFileSync(join(root, 'docs', 'package.json'), VITE)
  let looks = 0
  const watch = new AppWatch(root, () => looks++)
  watches.push(watch)
  await sleep(HEARD_MS)
  looks = 0
  mkdirSync(join(root, 'src'))
  await sleep(HEARD_MS)
  expect(looks).toBe(0)
  for (let i = 0; i < 12; i++) {
    writeFileSync(join(root, 'package.json'), `{ "version": "${i}" }`)
    await sleep(100)
  }
  await sleep(HEARD_MS)
  expect(looks).toBe(1)
}, 20_000)

test.concurrent('a folder whose package.json comes later is looked at then, and when it changes', async () => {
  const { write, looks, seen } = await watched()
  write('my-app/README.md', '')
  await sleep(HEARD_MS)
  expect(seen.looks).toBe(0)
  write('my-app/package.json', '{ "name": "my-app" }')
  expect(await looks()).toBe(1)
  write('my-app/package.json')
  expect(await looks(2)).toBe(2)
}, 20_000)

test.concurrent('a folder that was removed and made again, or renamed, is still heard of', async () => {
  const { root, write, looks } = await watched()
  write('my-app/package.json')
  expect(await looks()).toBe(1)
  rmSync(join(root, 'my-app'), { recursive: true })
  await sleep(HEARD_MS)
  write('my-app/package.json')
  expect(await looks(2)).toBe(2)
  renameSync(join(root, 'my-app'), join(root, 'site'))
  expect(await looks(3)).toBe(3)
}, 20_000)

test.concurrent('of many folders that come at once, an app in the last is still found', async () => {
  const { root, write, looks } = await watched()
  for (let i = 0; i < 60; i++) mkdirSync(join(root, `folder${i}`))
  write('web/package.json')
  expect(await looks()).toBe(1)
}, 20_000)

test.concurrent('packages, hidden folders, build output, logs and temporary files are no reason to look', async () => {
  const { root, write, seen } = await watched()
  for (let i = 0; i < 100; i++) {
    write(`node_modules/p${i}/package.json`, '{}')
    write(`.cache/${i}/package.json`, '{}')
    write(`dist/${i}.js`, '')
    write(`tmp-${i}.txt`, '')
    write('server.log', 'x'.repeat(i))
  }
  write('.next/package.json', '{}')
  write('node_modules/package.json', '{}')
  await sleep(200)
  for (let i = 0; i < 100; i++) rmSync(join(root, `tmp-${i}.txt`))
  await sleep(2 * HEARD_MS)
  // Of so many at once, Windows may only say that something changed.
  const { looks } = seen
  expect(looks).toBeLessThanOrEqual(IS_WINDOWS ? 1 : 0)
  // It still hears of one.
  write('package.json')
  await sleep(HEARD_MS)
  expect(seen.looks).toBeGreaterThan(looks)
}, 20_000)

test.concurrent('a file that comes and goes all the time puts nothing off', async () => {
  const { root, write, seen } = await watched()
  const churn = setInterval(() => {
    writeFileSync(join(root, 'now.tmp'), '')
    rmSync(join(root, 'now.tmp'))
  }, 50)
  try {
    write('my-app/package.json')
    await sleep(3 * HEARD_MS)
  } finally {
    clearInterval(churn)
  }
  expect(seen.looks).toBe(1)
}, 20_000)

test.concurrent('nothing is looked at once it stopped watching', async () => {
  const { watch, write, seen } = await watched()
  write('my-app/README.md', '')
  await sleep(HEARD_MS)
  write('my-app/package.json')
  write('package.json')
  await sleep(100)
  watch.close()
  write('other/package.json')
  await sleep(HEARD_MS)
  expect(seen.looks).toBe(0)
}, 20_000)

test.concurrent('nor by a look that was under way as it stopped', async () => {
  const { watch, write, seen } = await watched()
  write('my-app/package.json')
  // The folders are read, one after the other, from the moment the changes settled.
  const look = (watch as unknown as { look(): Promise<void> }).look()
  watch.close()
  await look
  expect(seen.looks).toBe(0)
}, 20_000)

test.concurrent('a folder that holds a hundred others is no project, and nothing to look through', async () => {
  const { root, write, seen } = await watched()
  for (let i = 0; i < 101; i++) mkdirSync(join(root, `folder${i}`))
  write('web/package.json')
  await sleep(2 * HEARD_MS)
  expect(seen.looks).toBe(0)
}, 20_000)
