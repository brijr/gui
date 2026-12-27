import { afterEach, expect, mock, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { WindowState, WorkspaceApp } from '../src/shared/types'
import { ELECTRON_EXPORTS } from './electron-stand-in'

// The whole of it: another file's own stand-in may leave out what the tab's modules use.
mock.module('electron', () => ELECTRON_EXPORTS)
const { ProjectTab } = await import('../src/main/tab')

const VITE = '{ "scripts": { "dev": "vite" }, "devDependencies": { "vite": "7" } }'
const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** A tab on a project with nothing running, watching for an app: looks again on `look`. */
function waitingTab() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gui-watch-'))
  roots.push(root)
  let watching = true
  let starts = 0
  const chat = { turnRunning: false }
  const tab = Object.assign(Object.create(ProjectTab.prototype), {
    state: { project: { root, devCommand: null }, setup: null } as unknown as WindowState,
    apps: [] as WorkspaceApp[],
    resources: { chat, devServer: { cwd: '', setCwd: (cwd: string) => cwd } },
    appWatcher: {
      close: () => {
        watching = false
      },
    },
    appCheckTimer: null,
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
    look: () => tab.checkForApp() as Promise<void>,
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
