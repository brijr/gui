import { afterAll, beforeEach, expect, mock, test } from 'bun:test'
import type { VoiceCapture, VoiceCaptureFailure } from '../src/shared/voice'

// Voice mode's microphone in the window's page (src/renderer/src/app/voice-capture.ts), with
// stand-ins for what the browser gives it: no microphone, no sound.

const NO_SPEAKERS = { sinkId: { type: 'none' } }

let capture: (capture: VoiceCapture) => void = () => {}
const heard: { hold: number; bytes: number }[] = []
const failures: VoiceCaptureFailure[] = []
const tracks: Track[] = []
const contexts: Context[] = []
const nodes: Node[] = []
/** What `new AudioContext` does with the options it's given, before there's one */
let refuse: (options: unknown) => void = () => {}
/** Holds the worklet's module back until it's called */
let load: Promise<void> = Promise.resolve()

class Track {
  stopped = false
  constructor() {
    tracks.push(this)
  }
  stop() {
    this.stopped = true
  }
}

class Context {
  state = 'suspended'
  readonly audioWorklet = { addModule: () => load }
  constructor(readonly options?: unknown) {
    refuse(options)
    contexts.push(this)
  }
  createMediaStreamSource() {
    return { connect: () => {} }
  }
  async resume() {
    this.state = 'running'
  }
  async close() {
    this.state = 'closed'
  }
}

class Node {
  readonly port: { onmessage: ((event: { data: Int16Array }) => void) | null } = { onmessage: null }
  constructor() {
    nodes.push(this)
  }
}

const stream = () => {
  const track = new Track()
  return { getTracks: () => [track] }
}

const names = ['window', 'AudioContext', 'AudioWorkletNode', 'navigator'] as const
const before = names.map(
  (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
)
const give = (name: (typeof names)[number], value: unknown) =>
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })

const gui = {
  onVoiceCapture: (listener: typeof capture) => {
    capture = listener
    return () => {}
  },
  voiceAudio: (hold: number, pcm: Uint8Array) => heard.push({ hold, bytes: pcm.byteLength }),
  voiceCaptureFailed: (failure: VoiceCaptureFailure) => failures.push(failure),
}
give('window', { gui, setTimeout, clearTimeout })
give('AudioContext', Context)
give('AudioWorkletNode', Node)
give('navigator', { mediaDevices: { getUserMedia: async () => stream() } })
mock.module('../src/renderer/src/app/voice-worklet.ts?worker&url', () => ({
  default: 'worklet.js',
}))
// Another test file may have loaded Gui's API first, with a stand-in of its own.
const api = { ...(await import('../src/renderer/src/lib/api')) }
mock.module('../src/renderer/src/lib/api', () => ({ gui }))
const { captureVoice } = await import('../src/renderer/src/app/voice-capture')
const stop = captureVoice()

const settled = () => new Promise((done) => setTimeout(done, 0))

beforeEach(async () => {
  capture({ hold: 0, listen: true })
  capture({ hold: 0, listen: false })
  await settled()
  for (const list of [heard, failures, tracks, contexts, nodes]) list.length = 0
  refuse = () => {}
  load = Promise.resolve()
})

afterAll(() => {
  stop()
  mock.module('../src/renderer/src/lib/api', () => api)
  for (const [name, descriptor] of before) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor)
    else Reflect.deleteProperty(globalThis, name)
  }
})

test('a comment is heard without opening the speakers', async () => {
  capture({ hold: 1, listen: true })
  await settled()
  expect(contexts.map((context) => context.options)).toEqual([NO_SPEAKERS])
  expect(contexts[0]?.state).toBe('running')
  nodes[0]?.port.onmessage?.({ data: new Int16Array(1600) })
  expect(heard).toEqual([{ hold: 1, bytes: 3200 }])
  capture({ hold: 1, listen: false })
  expect(contexts[0]?.state).toBe('closed')
  expect(tracks.map((track) => track.stopped)).toEqual([true])
})

test('a comment is still heard when going without the speakers is refused', async () => {
  refuse = (options) => {
    if (options) throw new TypeError('sinkId')
  }
  capture({ hold: 2, listen: true })
  await settled()
  expect(contexts.map((context) => context.options)).toEqual([undefined])
  expect(contexts[0]?.state).toBe('running')
  nodes[0]?.port.onmessage?.({ data: new Int16Array(1600) })
  expect(heard).toEqual([{ hold: 2, bytes: 3200 }])
  expect(failures).toEqual([])
})

test('with no audio at all, the comment says so and the microphone closes', async () => {
  refuse = () => {
    throw new Error('no audio')
  }
  capture({ hold: 3, listen: true })
  await settled()
  expect(failures).toEqual([{ hold: 3, reason: 'failed' }])
  expect(tracks.map((track) => track.stopped)).toEqual([true])
})

test('a comment that ends while its microphone opens leaves nothing open', async () => {
  let loaded = () => {}
  load = new Promise((done) => {
    loaded = done
  })
  capture({ hold: 4, listen: true })
  await settled()
  expect(contexts).toHaveLength(1)
  // The next click: the first one's microphone and context close, and only the second hears.
  capture({ hold: 5, listen: true })
  await settled()
  loaded()
  await settled()
  expect(contexts.map((context) => context.state)).toEqual(['closed', 'running'])
  expect(tracks.map((track) => track.stopped)).toEqual([true, false])
  expect(nodes).toHaveLength(1)
})
