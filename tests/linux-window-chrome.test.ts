import { describe, expect, test } from 'bun:test'
import { windowChrome } from '../src/main/os'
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
