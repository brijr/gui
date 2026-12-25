import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MAX_VIEWPORT_PRESETS } from '../src/shared/types'

let userData = ''
mock.module('electron', () => ({ app: { getPath: () => userData } }))

const {
  addViewportPreset,
  deleteViewportPreset,
  flushPrefsSync,
  getPrefs,
  sanitizeProjectViewportPresets,
  setPrefs,
} = await import('../src/main/prefs')

const dirs: string[] = []
function scratch() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'gui-vp-prefs-')))
  dirs.push(dir)
  return dir
}

beforeEach(() => {
  userData = scratch()
  setPrefs({ viewportPresets: [], projectViewportPresets: {} })
})

afterEach(() => {
  flushPrefsSync()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('scoped viewport preset persistence', () => {
  test('adds, updates in place, evicts oldest at cap, and prunes empty project roots on delete', () => {
    const project = '/tmp/my-app'
    const first = addViewportPreset({ name: 'Wide', viewport: '1600x900' }, project)
    expect(first).toEqual({ added: true, updated: false, evicted: null })
    expect(getPrefs().projectViewportPresets[project]).toEqual([
      { name: 'Wide', viewport: '1600x900' },
    ])

    const renamed = addViewportPreset({ name: 'Wider', viewport: '1600x900' }, project)
    expect(renamed).toEqual({ added: false, updated: true, evicted: null })
    expect(getPrefs().projectViewportPresets[project]).toEqual([
      { name: 'Wider', viewport: '1600x900' },
    ])

    // Fill to MAX_VIEWPORT_PRESETS and verify eviction.
    for (let i = 1; i < MAX_VIEWPORT_PRESETS; i++) {
      addViewportPreset({ name: `P${i}`, viewport: `${1000 + i}x700` }, project)
    }
    const overflow = addViewportPreset({ name: 'Overflow', viewport: '2500x900' }, project)
    expect(overflow.added).toBe(true)
    expect(overflow.evicted).toEqual({ name: 'Wider', viewport: '1600x900' })
    expect(getPrefs().projectViewportPresets[project]).toHaveLength(MAX_VIEWPORT_PRESETS)

    // Delete all entries for a second project and confirm empty key is pruned.
    const other = '/tmp/other-app'
    addViewportPreset({ name: 'Temp', viewport: '800x600' }, other)
    expect(deleteViewportPreset('800x600', other)).toBe(true)
    expect(deleteViewportPreset('800x600', other)).toBe(false)
    expect(Object.hasOwn(getPrefs().projectViewportPresets, other)).toBe(false)
  })

  test('supports global presets independently of project presets', () => {
    const project = '/tmp/my-app'
    addViewportPreset({ name: 'Global', viewport: '1280x720' }, null)
    addViewportPreset({ name: 'Local', viewport: '1280x720' }, project)
    expect(getPrefs().viewportPresets).toEqual([{ name: 'Global', viewport: '1280x720' }])
    expect(getPrefs().projectViewportPresets[project]).toEqual([
      { name: 'Local', viewport: '1280x720' },
    ])
    expect(deleteViewportPreset('1280x720')).toBe(true)
    expect(getPrefs().viewportPresets).toEqual([])
    expect(getPrefs().projectViewportPresets[project]).toEqual([
      { name: 'Local', viewport: '1280x720' },
    ])
  })

  test('sanitizes projectViewportPresets and rejects prototype/empty/relative keys', () => {
    const raw: Record<string, unknown> = {
      'relative/path': [{ name: 'Bad', viewport: '800x600' }],
      constructor: [{ name: 'Ctor', viewport: '800x600' }],
      '/valid/app': [
        { name: '  Good\nLine  ', viewport: '800x600' },
        { name: 'Dup', viewport: '800x600' },
        { name: 'BadSize', viewport: '10x10' },
      ],
    }
    expect(sanitizeProjectViewportPresets(raw)).toEqual({
      '/valid/app': [{ name: 'Good Line', viewport: '800x600' }],
    })

    addViewportPreset({ name: 'Global', viewport: '1280x720' }, null)
    expect(() => addViewportPreset({ name: 'Bad', viewport: '800x600' }, '')).toThrow()
    expect(() => addViewportPreset({ name: 'Bad', viewport: '800x600' }, 'toString')).toThrow()
    expect(() => addViewportPreset({ name: 'Bad', viewport: '800x600' }, 'relative/path')).toThrow()
    expect(deleteViewportPreset('1280x720', '')).toBe(false)
    expect(deleteViewportPreset('1280x720', 'toString')).toBe(false)
    expect(getPrefs().viewportPresets).toEqual([{ name: 'Global', viewport: '1280x720' }])
  })
})
