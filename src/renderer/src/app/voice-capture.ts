import { MAX_VOICE_COMMENT_MS } from '../../../shared/bounded'
import type { VoiceCaptureFailure } from '../../../shared/voice'
import { gui } from '../lib/api'
import workletUrl from './voice-worklet.ts?worker&url'

/**
 * Voice mode's microphone, in the window's page (main/voice.ts): main opens it for a comment
 * as its pick is made and closes it as the comment ends. What it hears goes to main as 16 kHz
 * mono 16-bit PCM, a tenth of a second at a time, through the worklet (voice-worklet.ts);
 * nothing is kept or played. Same permission path as Record with Voice (recording-voice.ts).
 */

/** However main's message goes, the microphone closes this long after it opened. */
const LONGEST_MS = MAX_VOICE_COMMENT_MS + 5000

/**
 * What runs the worklet, with no speakers behind it: nothing is played, and opening them
 * first loses the start of what's said. Should that be refused, one with speakers hears too.
 */
function listeningContext() {
  // TypeScript's DOM types don't have it yet.
  const options: AudioContextOptions & { sinkId: { type: 'none' } } = { sinkId: { type: 'none' } }
  try {
    return new AudioContext(options)
  } catch {
    return new AudioContext()
  }
}

class Microphone {
  stopped = false
  private stream: MediaStream | null = null
  private context: AudioContext | null = null
  private readonly timer = window.setTimeout(() => this.stop(), LONGEST_MS)

  constructor(readonly hold: number) {}

  async open() {
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: 1,
      },
      video: false,
    })
    if (this.stopped) return this.release()
    const context = listeningContext()
    this.context = context
    await context.audioWorklet.addModule(workletUrl)
    if (this.stopped) return this.release()
    // No outputs and nothing to the speakers: the context runs it all the same.
    const node = new AudioWorkletNode(context, 'gui-voice', {
      numberOfInputs: 1,
      numberOfOutputs: 0,
      channelCount: 1,
      channelCountMode: 'explicit',
      channelInterpretation: 'speakers',
    })
    node.port.onmessage = (event: MessageEvent<Int16Array>) => {
      if (this.stopped) return
      const pcm = event.data
      gui.voiceAudio(this.hold, new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength))
    }
    context.createMediaStreamSource(this.stream).connect(node)
    if (context.state === 'suspended') await context.resume()
  }

  stop() {
    if (this.stopped) return
    this.stopped = true
    window.clearTimeout(this.timer)
    this.release()
  }

  private release() {
    for (const track of this.stream?.getTracks() ?? []) track.stop()
    this.stream = null
    void this.context?.close().catch(() => undefined)
    this.context = null
  }
}

let open: Microphone | null = null

function close() {
  open?.stop()
  open = null
}

async function listen(hold: number) {
  close()
  const microphone = new Microphone(hold)
  open = microphone
  try {
    await microphone.open()
  } catch (cause) {
    if (microphone.stopped) return
    if (open === microphone) close()
    gui.voiceCaptureFailed({ hold, reason: failure(cause) })
  }
}

function failure(cause: unknown): VoiceCaptureFailure['reason'] {
  const name = cause instanceof Error ? cause.name : ''
  if (name === 'NotAllowedError' || name === 'SecurityError') return 'denied'
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'missing'
  return 'failed'
}

/** Opens and closes the microphone as main says, until the returned function is called. */
export function captureVoice() {
  const stop = gui.onVoiceCapture((capture) => {
    if (capture.listen) void listen(capture.hold)
    else if (open?.hold === capture.hold) close()
  })
  return () => {
    stop()
    close()
  }
}
