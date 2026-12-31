import { afterAll, beforeEach, expect, test } from 'bun:test'

// What a narrated recording hears (src/renderer/src/app/recording-voice.ts), with stand-ins for
// what the browser gives it: no microphone, no sound. The stand-in microphone hears one number
// after another, and a recorder keeps those its track lets through: none once it's stopped, and
// silence (0) while it's muted.

class Track {
  enabled = true
  readyState: 'live' | 'ended' = 'live'
  stop() {
    this.readyState = 'ended'
  }
}

let track: Track
let recorders: Recorder[] = []
const say = (sound: number) => {
  for (const recorder of recorders) recorder.hear(sound)
}

class Recorder {
  static isTypeSupported = () => true
  state = 'inactive'
  ondataavailable: ((event: { data: Blob }) => void) | null = null
  onstop: (() => void) | null = null
  private heard: number[] = []
  constructor() {
    recorders.push(this)
  }
  hear(sound: number) {
    if (this.state === 'recording' && track.readyState === 'live')
      this.heard.push(track.enabled ? sound : 0)
  }
  start() {
    this.state = 'recording'
  }
  // As in the browser: it hears nothing more, and hands over what it has a little later.
  stop() {
    this.state = 'inactive'
    setTimeout(() => {
      this.ondataavailable?.({ data: new Blob([Uint8Array.from(this.heard)]) })
      this.onstop?.()
    })
  }
}

class Context {
  createAnalyser = () => ({ fftSize: 0, getFloatTimeDomainData: () => {} })
  createMediaStreamSource = () => ({ connect: () => {} })
  close = async () => {}
}

/** Gives each sound that was kept as one sample, so the WAV says which there are. */
class Offline {
  destination = {}
  private samples: Float32Array<ArrayBuffer> = new Float32Array()
  async decodeAudioData(bytes: ArrayBuffer) {
    const samples = Float32Array.from(new Uint8Array(bytes), (sound) => sound / 100)
    return { duration: samples.length / 16_000, samples }
  }
  createBufferSource() {
    const context = this
    return {
      set buffer(decoded: { samples: Float32Array<ArrayBuffer> }) {
        context.samples = decoded.samples
      },
      connect: () => {},
      start: () => {},
    }
  }
  startRendering = async () => ({ getChannelData: () => this.samples })
}

const stand = {
  AudioContext: Context,
  OfflineAudioContext: Offline,
  MediaRecorder: Recorder,
  navigator: {
    mediaDevices: {
      getUserMedia: async () => ({ getTracks: () => [track], getAudioTracks: () => [track] }),
    },
  },
}
const before = Object.keys(stand).map(
  (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
)
for (const [name, value] of Object.entries(stand))
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })
afterAll(() => {
  for (const [name, descriptor] of before) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor)
    else Reflect.deleteProperty(globalThis, name)
  }
})
const { captureVoice } = await import('../src/renderer/src/app/recording-voice')

beforeEach(() => {
  track = new Track()
  recorders = []
})

/** The sounds in the WAV that's written down */
function sounds(wav: Uint8Array | null) {
  if (!wav) return null
  const view = new DataView(wav.buffer)
  return Array.from({ length: (wav.length - 44) / 2 }, (_, at) =>
    Math.round((view.getInt16(44 + at * 2, true) / 0x7fff) * 100),
  )
}

test('nothing said after Stop is kept, and all that was said before is', async () => {
  const voice = await captureVoice()
  say(1)
  voice.start()
  say(2)
  say(3)
  voice.stop()
  say(4)
  // The clip's own recorder may still need the track: it's there, and silent.
  expect(track).toMatchObject({ enabled: false, readyState: 'live' })
  await new Promise((done) => setTimeout(done, 5))
  say(5)
  voice.dispose()
  expect(track.readyState).toBe('ended')
  expect(sounds(await voice.finish())).toEqual([2, 3])
})

test('stopped as it begins, or never started, there is nothing to write down', async () => {
  const short = await captureVoice()
  short.start()
  short.stop()
  say(1)
  expect(sounds(await short.finish())).toBeNull()

  const never = await captureVoice()
  say(1)
  expect(await never.finish()).toBeNull()
  expect(track.readyState).toBe('ended')
})

test('a microphone that goes away keeps what was said until then', async () => {
  const voice = await captureVoice()
  voice.start()
  say(1)
  // The browser stops a recorder whose track has ended.
  track.stop()
  recorders[0]?.stop()
  expect(sounds(await voice.finish())).toEqual([1])
})
