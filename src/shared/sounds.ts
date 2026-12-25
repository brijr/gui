/**
 * Gui's UI chimes: one softly struck bar instrument in a shared room, synthesized straight into
 * PCM. Pure TypeScript, so they work the same on macOS, Windows and Linux with no bundled audio.
 */
export const GUI_SOUNDS = ['done', 'waiting', 'error'] as const
export type GuiSound = (typeof GUI_SOUNDS)[number]

export function isGuiSound(value: unknown): value is GuiSound {
  return typeof value === 'string' && (GUI_SOUNDS as readonly string[]).includes(value)
}

/** Peak of the loudest chime (~-8 dBFS); each chime's `level` sets how it sits next to the others. */
export const SOUND_PEAK = 0.4

interface Hit {
  at: number
  freq: number
  decay: number
  duration: number
  gain: number
}

interface Chime {
  hits: readonly Hit[]
  tailSec: number
  attack: number
  brightness: number
  room: number
  level: number
}

// The score is in seconds and Hz. Both voices of the second error strike start together.
const CHIMES: Record<GuiSound, Chime> = {
  done: {
    hits: [
      { at: 0, freq: 392, decay: 0.62, duration: 1.25, gain: 0.88 },
      { at: 0.29, freq: 523.25, decay: 0.65, duration: 1.28, gain: 0.92 },
      { at: 0.58, freq: 659.25, decay: 0.68, duration: 1.32, gain: 0.95 },
      { at: 0.87, freq: 783.99, decay: 0.92, duration: 1.45, gain: 1 },
    ],
    tailSec: 0.65,
    attack: 0.011,
    brightness: 1,
    room: 0.31,
    level: 0.82,
  },
  waiting: {
    hits: [
      { at: 0, freq: 783.99, decay: 0.2, duration: 0.6, gain: 0.8 },
      { at: 0.1276, freq: 783.99, decay: 0.36, duration: 1, gain: 0.95 },
    ],
    tailSec: 0.45,
    attack: 0.014,
    brightness: 0.68,
    room: 0.17,
    level: 0.55,
  },
  error: {
    hits: [
      { at: 0, freq: 466.16, decay: 0.3, duration: 0.8, gain: 0.9 },
      { at: 0.18, freq: 329.63, decay: 0.42, duration: 1, gain: 1 },
      { at: 0.18, freq: 392, decay: 0.3, duration: 0.8, gain: 0.5 },
    ],
    tailSec: 1,
    attack: 0.012,
    brightness: 0.82,
    room: 0.28,
    level: 1,
  },
}

const TAU = 2 * Math.PI

// Half-cosine with zero slope at both ends.
function ramp(t: number): number {
  return t >= 1 ? 1 : 0.5 - 0.5 * Math.cos(Math.PI * t)
}

function strike(out: Float32Array, rate: number, hit: Hit, spec: Chime): void {
  const start = Math.round(hit.at * rate)
  const count = Math.min(out.length - start, Math.ceil(hit.duration * rate))
  const omega = TAU * hit.freq
  const attack = spec.attack
  const decay = hit.decay
  const brightness = spec.brightness * Math.sqrt(500 / hit.freq)

  for (let i = 0; i < count; i++) {
    const t = i / rate
    const phase = omega * t
    const release = ramp((count - 1 - i) / (rate * 0.12))

    // A stable centre pitch, with symmetric neighbours that bloom as the bar rings.
    // The two sidebands are expressed as amplitude modulation, with no pitch glide.
    const shimmer = 0.5 + 0.5 * Math.cos(TAU * hit.freq * 0.00125 * t)
    const body = Math.sin(phase) * (0.85 + 0.15 * shimmer) * ramp(t / attack) * Math.exp(-t / decay)

    // Two closely spaced modes at the octave give the body a softer trailing edge.
    const octave =
      (0.115 * Math.sin(2 * phase + 0.35) + 0.046 * Math.sin(2.004 * phase - 0.3)) *
      ramp(t / (attack * 1.22)) *
      Math.exp(-t / (decay * 0.38))

    // Short, slightly inharmonic flexural modes define the contact of a padded mallet.
    const contact =
      ramp(t / (attack * 0.62)) *
      (0.095 * Math.sin(2.708 * phase + 0.5) * Math.exp(-t / 0.043) +
        0.052 * Math.sin(4.073 * phase - 0.7) * Math.exp(-t / 0.019))
    const sample = body + brightness * (octave + contact)
    out[start + i] = (out[start + i] ?? 0) + sample * hit.gain * release
  }
}

// Irregular paths from the nearby walls and ceiling, followed by a diffuse room.
const REFLECTIONS = [
  [0.0167, 0.34],
  [0.0293, -0.23],
  [0.0471, 0.19],
  [0.0647, 0.12],
] as const
const PATHS = [0.0311, 0.0377, 0.0433, 0.0499, 0.0563, 0.0629, 0.0713, 0.0797] as const

function roomResponse(dry: Float32Array, rate: number): Float32Array {
  const wet = new Float32Array(dry.length)
  for (const [seconds, amount] of REFLECTIONS) {
    const lag = Math.round(seconds * rate)
    for (let i = lag; i < wet.length; i++) {
      wet[i] = (wet[i] ?? 0) + (dry[i - lag] ?? 0) * amount
    }
  }

  // A Householder reflection redistributes each return across all eight paths.
  // Set each loop gain by its length for a common 1.65 s decay to -60 dB.
  const paths = PATHS.map((seconds, j) => ({
    delay: new Float32Array(Math.max(1, Math.round(seconds * rate))),
    index: 0,
    gain: 0.001 ** (seconds / 1.65),
    send: (j & 1 ? -1 : 1) / Math.sqrt(PATHS.length),
    pickup: (j & 2 ? -1 : 1) / Math.sqrt(PATHS.length),
    filtered: 0,
  }))
  const damping = 1 - Math.exp((-TAU * 2100) / rate)
  const predelay = Math.round(rate * 0.019)
  for (let i = predelay; i < dry.length; i++) {
    let sum = 0
    let field = 0
    for (const path of paths) {
      const tap = path.delay[path.index] ?? 0
      path.filtered += damping * (tap - path.filtered)
      sum += path.filtered
      field += path.filtered * path.pickup
    }
    const twiceMean = (2 * sum) / paths.length
    const input = dry[i - predelay] ?? 0
    for (const path of paths) {
      path.delay[path.index] = input * path.send + path.gain * (path.filtered - twiceMean)
      if (++path.index === path.delay.length) path.index = 0
    }
    wet[i] = (wet[i] ?? 0) + field
  }
  return wet
}

/** Render a fresh mono PCM buffer. The room and the direct sound share one linear gain. */
export function renderSoundPcm(kind: GuiSound, sampleRate = 48_000): Float32Array<ArrayBuffer> {
  const spec = CHIMES[kind]
  const end = Math.max(...spec.hits.map((hit) => hit.at + hit.duration)) + spec.tailSec
  const samples = new Float32Array(Math.max(1, Math.ceil(end * sampleRate)))
  for (const hit of spec.hits) strike(samples, sampleRate, hit, spec)

  const wet = roomResponse(samples, sampleRate)
  const fade = Math.max(1, 0.14 * sampleRate)
  let peak = 0
  for (let i = 0; i < samples.length; i++) {
    samples[i] =
      ((samples[i] ?? 0) + spec.room * (wet[i] ?? 0)) * ramp((samples.length - 1 - i) / fade)
    peak = Math.max(peak, Math.abs(samples[i] ?? 0))
  }
  // Leave one float rounding margin so even the stored peak stays within the limit.
  const scale = peak > 0 ? (SOUND_PEAK * spec.level * (1 - 1e-7)) / peak : 0
  for (let i = 0; i < samples.length; i++) samples[i] = (samples[i] ?? 0) * scale
  return samples
}

/** A chime as a 16-bit mono WAV, for an `<audio>` element. */
export function renderSoundWav(kind: GuiSound): ArrayBuffer {
  const rate = 48_000
  const pcm = renderSoundPcm(kind, rate)
  const bytes = pcm.length * 2
  const wav = new DataView(new ArrayBuffer(44 + bytes))
  const text = (at: number, chars: string) => {
    for (let i = 0; i < chars.length; i++) wav.setUint8(at + i, chars.charCodeAt(i))
  }
  text(0, 'RIFF')
  wav.setUint32(4, 36 + bytes, true)
  text(8, 'WAVEfmt ')
  wav.setUint32(16, 16, true)
  wav.setUint16(20, 1, true) // PCM
  wav.setUint16(22, 1, true) // Channels
  wav.setUint32(24, rate, true)
  wav.setUint32(28, rate * 2, true) // Bytes a second
  wav.setUint16(32, 2, true) // Bytes a sample
  wav.setUint16(34, 16, true) // Bits a sample
  text(36, 'data')
  wav.setUint32(40, bytes, true)
  // Never clipped: SOUND_PEAK is well under full scale.
  pcm.forEach((sample, i) => {
    wav.setInt16(44 + i * 2, Math.round(sample * 0x7fff), true)
  })
  return wav.buffer
}
