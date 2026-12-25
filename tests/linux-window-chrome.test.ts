import { describe, expect, test } from 'bun:test'
import { chatTitleBarChrome, windowChrome } from '../src/main/os'
import { TRAFFIC_LIGHTS } from '../src/shared/layout'

describe('windowChrome', () => {
  test('uses hiddenInset and trafficLightPosition on macOS', () => {
    expect(windowChrome({ mac: true, linux: false })).toEqual({
      titleBarStyle: 'hiddenInset',
      trafficLightPosition: TRAFFIC_LIGHTS,
    })
  })

  test('uses frameless hidden title bar on Linux', () => {
    expect(windowChrome({ mac: false, linux: true })).toEqual({
      titleBarStyle: 'hidden',
    })
  })

  test('keeps autoHideMenuBar on Windows', () => {
    expect(windowChrome({ mac: false, linux: false })).toEqual({
      autoHideMenuBar: true,
    })
  })
})

describe('chatTitleBarChrome', () => {
  const mac = { mac: true, linux: false }
  const linux = { mac: false, linux: true }
  const windows = { mac: false, linux: false }

  test('macOS reserves traffic lights when popped out or docked on the left outside full screen', () => {
    expect(
      chatTitleBarChrome({
        docked: true,
        side: 'left',
        popped: false,
        fullScreen: false,
        platform: mac,
      }),
    ).toEqual({ trafficLights: true, windowControls: false })
    expect(
      chatTitleBarChrome({
        docked: true,
        side: 'left',
        popped: false,
        fullScreen: true,
        platform: mac,
      }),
    ).toEqual({ trafficLights: false, windowControls: false })
    expect(
      chatTitleBarChrome({
        docked: true,
        side: 'right',
        popped: false,
        fullScreen: false,
        platform: mac,
      }),
    ).toEqual({ trafficLights: false, windowControls: false })
    expect(
      chatTitleBarChrome({
        docked: false,
        side: 'right',
        popped: true,
        fullScreen: false,
        platform: mac,
      }),
    ).toEqual({ trafficLights: true, windowControls: false })
  })

  test('Linux shows window controls when popped out or docked on the right, never macOS traffic lights', () => {
    expect(
      chatTitleBarChrome({
        docked: true,
        side: 'right',
        popped: false,
        fullScreen: false,
        platform: linux,
      }),
    ).toEqual({ trafficLights: false, windowControls: true })
    expect(
      chatTitleBarChrome({
        docked: true,
        side: 'right',
        popped: false,
        fullScreen: true,
        platform: linux,
      }),
    ).toEqual({ trafficLights: false, windowControls: false })
    expect(
      chatTitleBarChrome({
        docked: true,
        side: 'left',
        popped: false,
        fullScreen: false,
        platform: linux,
      }),
    ).toEqual({ trafficLights: false, windowControls: false })
    expect(
      chatTitleBarChrome({
        docked: false,
        side: 'left',
        popped: false,
        fullScreen: false,
        platform: linux,
      }),
    ).toEqual({ trafficLights: false, windowControls: false })
    expect(
      chatTitleBarChrome({
        docked: false,
        side: 'left',
        popped: true,
        fullScreen: false,
        platform: linux,
      }),
    ).toEqual({ trafficLights: false, windowControls: true })
  })

  test('Windows shows neither macOS traffic lights nor Linux window controls', () => {
    for (const state of [
      { docked: true, side: 'left' as const, popped: false, fullScreen: false },
      { docked: true, side: 'right' as const, popped: false, fullScreen: false },
      { docked: false, side: 'left' as const, popped: true, fullScreen: false },
    ]) {
      expect(chatTitleBarChrome({ ...state, platform: windows })).toEqual({
        trafficLights: false,
        windowControls: false,
      })
    }
  })
})
