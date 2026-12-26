import { describe, expect, test } from 'bun:test'
import { playGuiSound } from '../src/renderer/src/lib/sounds'
import {
  GUI_SOUNDS,
  type GuiSound,
  isGuiSound,
  renderSoundPcm,
  renderSoundWav,
  SOUND_PEAK,
} from '../src/shared/sounds'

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

  test('writes every chime as a 16-bit mono WAV', () => {
    for (const kind of GUI_SOUNDS) {
      const pcm = renderSoundPcm(kind, 48_000)
      const wav = new DataView(renderSoundWav(kind))
      const text = (at: number) => String.fromCharCode(...new Uint8Array(wav.buffer, at, 4))
      expect([0, 8, 12, 36].map(text)).toEqual(['RIFF', 'WAVE', 'fmt ', 'data'])
      expect(wav.byteLength).toBe(44 + pcm.length * 2)
      expect(wav.getUint32(4, true)).toBe(wav.byteLength - 8)
      expect(wav.getUint32(16, true)).toBe(16)
      // PCM, channels, bytes a sample, bits a sample
      expect([20, 22, 32, 34].map((at) => wav.getUint16(at, true))).toEqual([1, 1, 2, 16])
      // Samples and bytes a second
      expect([24, 28].map((at) => wav.getUint32(at, true))).toEqual([48_000, 96_000])
      expect(wav.getUint32(40, true)).toBe(pcm.length * 2)
      // Every sample as rendered, but for rounding to 16 bits
      let off = 0
      pcm.forEach((sample, i) => {
        off = Math.max(off, Math.abs(wav.getInt16(44 + i * 2, true) - sample * 0x7fff))
      })
      expect(off).toBeLessThanOrEqual(0.5)
    }
  })

  test('keeps every chime under 5 seconds', () => {
    // Chromium takes a longer <audio> for something the user plays: the media keys and Now
    // Playing would control it.
    for (const kind of GUI_SOUNDS) {
      const wav = new DataView(renderSoundWav(kind))
      const seconds = wav.getUint32(40, true) / wav.getUint32(28, true)
      expect(seconds).toBeGreaterThan(0.5)
      expect(seconds).toBeLessThan(5)
    }
  })

  test('a finished agent is a short, soft ping', () => {
    const rate = 48_000
    // Seconds until it stays 40 dB under its peak, and the energy of its loudest 0.4 s
    const heard = (kind: GuiSound) => {
      const pcm = renderSoundPcm(kind, rate)
      const peak = pcm.reduce((most, sample) => Math.max(most, Math.abs(sample)), 0)
      let energy = 0
      let loudest = 0
      pcm.forEach((sample, i) => {
        energy += sample ** 2 - (pcm[i - 0.4 * rate] ?? 0) ** 2
        loudest = Math.max(loudest, energy)
      })
      return {
        seconds: pcm.findLastIndex((sample) => Math.abs(sample) > peak / 100) / rate,
        loudest,
      }
    }
    const done = heard('done')
    expect(done.seconds).toBeGreaterThan(0.4)
    expect(done.seconds).toBeLessThan(0.8)
    // The two that ask for the person stand out more.
    for (const kind of ['waiting', 'error'] as const) {
      expect(heard(kind).seconds).toBeGreaterThan(done.seconds)
      expect(heard(kind).loudest).toBeGreaterThan(done.loudest * 1.5)
    }
  })
})

test('chimes overlap but never stack, and stay silent where there is no sound', async () => {
  const realAudio = globalThis.Audio
  const played: { url: string; start: () => void; fail: () => void }[] = []
  globalThis.Audio = class {
    constructor(private readonly url: string) {}
    play() {
      return new Promise<void>((start, fail) => played.push({ url: this.url, start, fail }))
    }
  } as unknown as typeof Audio
  const settled = () => new Promise((done) => setTimeout(done))
  try {
    // The system's sound is stuck: of each kind, one waits for it, whatever else is asked for.
    playGuiSound('done')
    playGuiSound('done', { force: true })
    playGuiSound('error')
    expect(played).toHaveLength(2)
    for (const { start } of played) start()
    await settled()
    // The same chime again so soon is skipped, unless it's forced: then it overlaps.
    playGuiSound('done')
    expect(played).toHaveLength(2)
    playGuiSound('done', { force: true })
    expect(played).toHaveLength(3)
    expect(played[2]?.url).toBe(played[0]?.url)
    // No sound output isn't an error, and the next chime is tried again.
    played[2]?.fail()
    await settled()
    playGuiSound('done', { force: true })
    expect(played).toHaveLength(4)
  } finally {
    globalThis.Audio = realAudio
  }
})
