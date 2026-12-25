import { afterAll, expect, mock, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { Events, type GuiApi } from '../src/shared/ipc'
import type { PickOverlayState } from '../src/shared/types'
import { ELECTRON_EXPORTS } from './electron-stand-in'

const main = new EventEmitter()
let gui: GuiApi | undefined
mock.module('electron', () => ({
  ...ELECTRON_EXPORTS,
  ipcRenderer: main,
  contextBridge: {
    exposeInMainWorld: (_name: string, api: GuiApi) => {
      gui = api
    },
  },
}))
afterAll(() => {
  mock.module('electron', () => ELECTRON_EXPORTS)
})
await import('../src/preload/index')

const state = (run: number): PickOverlayState => ({
  mode: 'pick',
  hover: null,
  picked: [],
  busy: false,
  scale: 1,
  run,
})

// The pick overlay loads on first use, so main may say what to draw before the page listens.
test('the pick overlay hears what main said before it listened, then what follows', () => {
  main.emit(Events.pickState, {}, state(1))
  main.emit(Events.pickState, {}, state(2))
  const heard: number[] = []
  const stop = gui?.onPickState(({ run }) => heard.push(run))
  expect(heard).toEqual([2])
  main.emit(Events.pickState, {}, state(3))
  stop?.()
  main.emit(Events.pickState, {}, state(4))
  expect(heard).toEqual([2, 3])
})
