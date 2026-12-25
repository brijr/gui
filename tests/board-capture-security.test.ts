import { describe, expect, test } from 'bun:test'
import {
  isAllowedCaptureNavigation,
  sanitizeScrollOffset,
} from '../src/main/board-capture-renderer'

describe('sanitizeScrollOffset', () => {
  test('clamps valid scroll coordinates and rejects non-finite or malformed values', () => {
    expect(sanitizeScrollOffset([120, 450])).toEqual([120, 450])
    expect(sanitizeScrollOffset([-50, 9_999_999])).toEqual([0, 1_000_000])
    expect(sanitizeScrollOffset([Number.POSITIVE_INFINITY, Number.NaN])).toEqual([0, 0])
    expect(sanitizeScrollOffset(['10', null])).toEqual([0, 0])
    expect(sanitizeScrollOffset(null)).toEqual([0, 0])
  })
})

describe('isAllowedCaptureNavigation', () => {
  const origin = 'http://abc123.localhost:41234'

  test('keeps main-frame navigations strictly on about:blank or the active board origin', () => {
    expect(isAllowedCaptureNavigation('about:blank', origin, true)).toBe(true)
    expect(isAllowedCaptureNavigation(`${origin}/tok/frames/a.html`, origin, true)).toBe(true)
    expect(isAllowedCaptureNavigation('http://other.localhost:41234/x', origin, true)).toBe(false)
    expect(isAllowedCaptureNavigation('https://example.com/', origin, true)).toBe(false)
    expect(isAllowedCaptureNavigation('file:///etc/passwd', origin, true)).toBe(false)
  })

  test('blocks non-web protocols and other loopback services in subframes', () => {
    expect(isAllowedCaptureNavigation(`${origin}/tok/frames/b.html`, origin, false)).toBe(true)
    expect(isAllowedCaptureNavigation('https://cdn.example.com/embed', origin, false)).toBe(true)
    expect(isAllowedCaptureNavigation('about:srcdoc', origin, false)).toBe(true)
    expect(isAllowedCaptureNavigation('http://127.0.0.1:29417/mcp', origin, false)).toBe(false)
    expect(isAllowedCaptureNavigation('http://localhost:3000/', origin, false)).toBe(false)
    expect(isAllowedCaptureNavigation('file:///etc/passwd', origin, false)).toBe(false)
    expect(isAllowedCaptureNavigation('vscode://open', origin, false)).toBe(false)
  })
})
