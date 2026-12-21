import { describe, expect, test } from 'bun:test'
import { GUI_SOUNDS, isGuiSound, renderSoundPcm, SOUND_PEAK } from '../src/shared/sounds'

describe('Gui sounds', () => {
  test('recognizes only the built-in sound identifiers', () => {
    for (const kind of GUI_SOUNDS) expect(isGuiSound(kind)).toBe(true)
    expect(isGuiSound('beep')).toBe(false)
    expect(isGuiSound(null)).toBe(false)
  })

  test('renders warm, click-free, peak-normalized PCM for every chime', () => {
    const rendered = new Map<string, Float32Array>()
    const peaks = new Map<string, number>()
    for (const kind of GUI_SOUNDS) {
      const pcm = renderSoundPcm(kind, 48_000)
      rendered.set(kind, pcm)
      expect(pcm.length).toBeGreaterThan(20_000)
      expect(pcm.length).toBeLessThan(160_000)
      let peak = 0
      for (const sample of pcm) {
        expect(Number.isFinite(sample)).toBe(true)
        const abs = Math.abs(sample)
        if (abs > peak) peak = abs
      }
      expect(peak).toBeLessThanOrEqual(SOUND_PEAK)
      expect(peak).toBeGreaterThan(SOUND_PEAK / 2)
      peaks.set(kind, peak)
      expect(Math.abs(pcm[0] ?? 1)).toBeLessThan(0.001)
      expect(Math.abs(pcm[pcm.length - 1] ?? 1)).toBeLessThan(0.001)
    }
    // An error is never quieter than a chat that only waits.
    expect(peaks.get('error') ?? 0).toBeGreaterThan(peaks.get('waiting') ?? 1)
    // Done, waiting, and error have distinct musical motifs.
    expect(rendered.get('done')?.length).not.toBe(rendered.get('waiting')?.length)
    let diff = 0
    const waiting = rendered.get('waiting') ?? new Float32Array(0)
    const error = rendered.get('error') ?? new Float32Array(0)
    for (let i = 0; i < Math.min(waiting.length, error.length); i += 100) {
      diff += Math.abs((waiting[i] ?? 0) - (error[i] ?? 0))
    }
    expect(diff).toBeGreaterThan(1)
  })
})
