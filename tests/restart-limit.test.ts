import { afterEach, beforeEach, expect, mock, setSystemTime, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RestartLimit, startSignature } from '../src/main/start-watch'
import type { ProjectInfo } from '../src/shared/types'
import { ELECTRON_EXPORTS } from './electron-stand-in'

// The whole of it: another file's own stand-in may leave out what the tab's modules use.
mock.module('electron', () => ELECTRON_EXPORTS)
const { ProjectTab } = await import('../src/main/tab')
const restartForChanges = Reflect.get(ProjectTab.prototype, 'restartForChanges') as (
  this: unknown,
) => Promise<void>

const START = 1_800_000_000_000
let root = ''

beforeEach(() => {
  root = mkdtempSync(join(realpathSync(tmpdir()), 'gui-restarts-'))
  writeFileSync(join(root, 'package.json'), '{"scripts":{"dev":"node server.js"}}')
  setSystemTime(START)
})

afterEach(() => {
  setSystemTime()
  rmSync(root, { recursive: true, force: true })
})

/**
 * A running app whose restarts are the real `restartForChanges`, on a clock the test moves.
 * `onStart` is what the app's own start does to the project.
 */
async function running(onStart: (n: number) => void = () => {}) {
  const project = { root, name: 'app', devCommand: 'npm run dev', appDir: null } as ProjectInfo
  const said: string[] = []
  const restarts: { at: number; env: string }[] = []
  let env = ''
  let now = 0
  /** The project watch's one timer. */
  let due: number | null = null
  const tab = {
    state: { project, devServer: { status: 'running' }, setup: null },
    restartLimit: new RestartLimit(),
    startedSignature: await startSignature(project),
    resources: {
      generation: 0,
      stillCurrent: () => true,
      devServer: { print: (line: string) => said.push(line) },
      startWatch: {
        schedule: (ms = 1000) => {
          due = now + ms
        },
      },
    },
    retryStartup: async () => {
      restarts.push({ at: now / 1000, env })
      tab.startedSignature = await startSignature(project)
      onStart(restarts.length)
    },
  }
  const write = (value: string) => {
    env = value
    const file = join(root, '.env')
    writeFileSync(file, `V=${value}`)
    // Written on the test's clock: files of one size and time are taken for the same file.
    const at = (START + now) / 1000
    utimesSync(file, at, at)
    due = now + 1000
  }
  /** Moves the clock, a second at a time. */
  const pass = async (seconds: number) => {
    for (let i = 0; i < seconds; i++) {
      now += 1000
      setSystemTime(START + now)
      if (due === null || due > now) continue
      due = null
      await restartForChanges.call(tab)
    }
  }
  return { said, restarts, write, pass }
}

test('after many changes in a row the app still ends up on the last one', async () => {
  const app = await running()
  for (let i = 1; i <= 5; i++) {
    app.write(`${i}`)
    await app.pass(4)
  }
  expect(app.restarts.map((each) => each.env)).toEqual(['1', '2', '3'])
  expect(app.said.at(-1)).toContain('within a minute')
  await app.pass(60)
  // One restart for both that waited, as soon as there is room for it.
  expect(app.restarts.map((each) => each.env)).toEqual(['1', '2', '3', '5'])
  expect(app.restarts[3].at).toBe(app.restarts[0].at + 60)
  await app.pass(600)
  expect(app.restarts).toHaveLength(4)

  // After a calm minute it's all as at the start.
  app.write('6')
  await app.pass(2)
  expect(app.restarts.at(-1)?.env).toBe('6')
})

test('an app whose own start changes its setup is not restarted for ever', async () => {
  const app = await running((n) => app.write(`start ${n}`))
  app.write('first')
  await app.pass(3600)
  expect(app.restarts).toHaveLength(4)
  for (const { at } of app.restarts) {
    const minute = app.restarts.filter((other) => other.at >= at && other.at < at + 60)
    expect(minute.length).toBeLessThanOrEqual(3)
  }
  // The user is told, once, that the running app is behind.
  expect(app.said.filter((line) => line.includes('has stopped restarting'))).toHaveLength(1)
  expect(app.said.at(-1)).toContain('has stopped restarting')
})

test('changes put back while they waited need no restart', async () => {
  const app = await running()
  for (const value of ['1', '2', '3', '4']) {
    app.write(value)
    await app.pass(2)
  }
  app.write('3')
  await app.pass(300)
  expect(app.restarts.map((each) => each.env)).toEqual(['1', '2', '3'])
})
