// Isolated process: the Electron stub must not replace modules used by other fast tests.
import { mock } from 'bun:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deferred } from '../deferred'
import { ELECTRON_EXPORTS } from '../electron-stand-in'

const folder = await realpath(await mkdtemp(join(tmpdir(), 'gui-static-reload-')))
const noop = () => undefined
mock.module('electron', () => ({
  ...ELECTRON_EXPORTS,
  app: Object.assign(new EventEmitter(), {
    isPackaged: false,
    getPath: () => folder,
    getAppPath: () => folder,
    getVersion: () => '0.0.0',
    whenReady: () => new Promise(noop),
  }),
}))
const { ProjectTab } = await import('../../src/main/tab')

/** A plain HTML project's page, scrolled to `at`: what was asked of it, in order. */
function openPage(at: [number, number], read: () => Promise<unknown> = async () => at) {
  const did: string[] = []
  // As Electron's: only once the page has stopped loading, which it never does here.
  const waits = () => new Promise(noop)
  const wc = Object.assign(new EventEmitter(), {
    destroyed: false,
    isDestroyed: () => wc.destroyed,
    executeJavaScript: waits,
    executeJavaScriptInIsolatedWorld: waits,
    mainFrame: {
      executeJavaScript: (code: string) => {
        if (!code.includes('scrollTo')) return read()
        did.push(code)
        return Promise.resolve()
      },
    },
    reloadIgnoringCache: () => did.push('reload'),
  })
  let generation = 1
  const tab = Object.assign(Object.create(ProjectTab.prototype), {
    disposed: false,
    staticReload: null,
    staticReloadQueued: false,
    preview: { webContents: wc },
    standIn: { used: noop },
    resources: { generation, stillCurrent: (asked: number) => asked === generation },
    state: { project: { staticSite: true } },
    appPageShown: () => true,
  })
  return {
    wc,
    did,
    edit: () => tab.onStaticFilesChanged(),
    settled: (): Promise<void> | null => tab.staticReload,
    closeProject: () => generation++,
  }
}
const turns = () => new Promise((resolve) => setImmediate(resolve))

try {
  {
    const page = openPage([0, 900])
    page.edit()
    await turns()
    assert.deepEqual(page.did, ['reload'])
    // Reloading a page that's still loading ends its old load: the next edit isn't held up.
    page.wc.emit('did-fail-load', {}, -3)
    await page.settled()
    page.edit()
    await turns()
    assert.deepEqual(page.did, ['reload', 'reload'])

    // Its project closed, or its page gone, while it's asked where it's scrolled.
    for (const leave of ['project', 'page'] as const) {
      const scroll = deferred<[number, number]>()
      const left = openPage([0, 0], () => scroll.promise)
      left.edit()
      if (leave === 'project') left.closeProject()
      else left.wc.destroyed = true
      scroll.resolve([0, 900])
      await left.settled()
      assert.deepEqual(left.did, [])
    }
    console.log('Reloading a page that never finishes loading passed.')
  }

  {
    const page = openPage([12, 34567])
    page.edit()
    await turns()
    // Not before the page is whole: a shorter one can't be scrolled as far.
    page.wc.emit('dom-ready')
    await turns()
    assert.deepEqual(page.did, ['reload'])
    page.wc.emit('did-finish-load')
    await page.settled()
    assert.deepEqual(page.did, ['reload', 'window.scrollTo(12, 34567)'])

    const top = openPage([0, 0])
    top.edit()
    await turns()
    top.wc.emit('did-finish-load')
    await top.settled()
    assert.deepEqual(top.did, ['reload'])
    console.log('Keeping the scroll position passed.')
  }
} finally {
  await rm(folder, { recursive: true, force: true })
}
// Importing the tab starts timers and listeners of the app's own.
process.exit(process.exitCode ?? 0)
