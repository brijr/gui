import type { DeviceFrame } from '../../shared/device'

/** Four-byte Annex B start code expected by WebCodecs H.264 decoders. */
const START_CODE = new Uint8Array([0, 0, 0, 1])

/** Cap on buffered bytes between start codes so a broken stream can't grow without bound. */
const MAX_BUFFER_BYTES = 4 * 1024 * 1024
/**
 * A picture's end is only known once the next one starts, and on a still screen none does: after
 * this long without more, what's there goes out as it is. A stream that turns out to pause within
 * a picture is given twice as long each time, up to MAX_FLUSH_MS.
 */
const DEFAULT_FLUSH_MS = 40
const MAX_FLUSH_MS = 640

const DELTA_SLICE = 1
const KEY_SLICE = 5

const hex = (byte: number) => byte.toString(16).padStart(2, '0')

interface StartCode {
  index: number
  length: 3 | 4
}

/** Finds the next Annex B start code (`00 00 01` or `00 00 00 01`) at or after `from`. */
export function findStartCode(data: Uint8Array, from = 0): StartCode | null {
  const limit = data.length - 3
  for (let i = from; i <= limit; i++) {
    if (data[i] !== 0 || data[i + 1] !== 0) continue
    if (data[i + 2] === 1) return { index: i, length: 3 }
    if (i <= data.length - 4 && data[i + 2] === 0 && data[i + 3] === 1) {
      return { index: i, length: 4 }
    }
  }
  return null
}

/** Concatenates multiple byte slices into a single tightly sized Uint8Array. */
function concat(...parts: readonly Uint8Array[]): Uint8Array {
  let total = 0
  for (const part of parts) total += part.length
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

/** Reads the WebCodecs codec string (`avc1.PPCCLL`) from a raw SPS NAL body (starting at 0x67). */
export function codecFromSps(spsBody: Uint8Array): string | null {
  if (spsBody.length < 4 || (spsBody[0] & 0x1f) !== 7) return null
  return `avc1.${hex(spsBody[1])}${hex(spsBody[2])}${hex(spsBody[3])}`
}

/**
 * Splits a continuous Annex B H.264 stream (from `adb exec-out screenrecord --output-format=h264 -`)
 * into WebCodecs-ready `DeviceFrame` packets. Every key frame is prefixed with the latest SPS and
 * PPS parameter sets so `VideoDecoder` can configure or recover cleanly on any key frame.
 */
export class H264StreamParser {
  private buffer: Uint8Array = new Uint8Array(0)
  private sps: Uint8Array | null = null
  private pps: Uint8Array | null = null
  private codec: string | null = null
  private hasKey = false
  private flushTimer: NodeJS.Timeout | null = null
  private flushing: NodeJS.Immediate | null = null
  /** How much of the buffer went out before its end was known. */
  private early = 0
  private closed = false

  /**
   * `onCut` hears that a delta went out cut short, which breaks what follows it: nothing more
   * comes before the next key frame. A key frame that was cut short comes again, whole.
   */
  constructor(
    private readonly screen: { width: number; height: number },
    private readonly onFrame: (frame: DeviceFrame) => void,
    private readonly onCut: () => void = () => {},
    private flushMs = DEFAULT_FLUSH_MS,
  ) {}

  /** Feeds a raw stdout chunk from `screenrecord`. */
  push(chunk: Uint8Array) {
    if (this.closed || chunk.length === 0) return
    this.clearFlushTimer()
    this.buffer = this.buffer.length === 0 ? new Uint8Array(chunk) : concat(this.buffer, chunk)
    if (this.buffer.length > MAX_BUFFER_BYTES) {
      // Drop oversized unframed garbage and wait for the next key frame.
      this.reset()
      return
    }
    if (this.early > 0 && !this.checkEarly()) return
    this.drainComplete()
    this.scheduleTailFlush()
  }

  /** Resets buffering between stream restarts. */
  reset() {
    this.clearFlushTimer()
    this.buffer = new Uint8Array(0)
    this.early = 0
    this.hasKey = false
  }

  dispose() {
    this.closed = true
    this.reset()
  }

  /** Whether what went out early was whole, now more came. False while that can't be told yet. */
  private checkEarly() {
    const rest = this.buffer.subarray(this.early)
    if (rest.length < 4 && rest.every((byte) => byte === 0)) return false
    if (findStartCode(rest)?.index === 0) {
      this.buffer = this.buffer.slice(this.early)
    } else {
      this.flushMs = Math.min(this.flushMs * 2, MAX_FLUSH_MS)
      if (this.tailType() === DELTA_SLICE) {
        this.hasKey = false
        this.onCut()
      }
    }
    this.early = 0
    return true
  }

  private drainComplete() {
    let first = findStartCode(this.buffer, 0)
    if (!first) {
      // Keep up to the last 3 bytes in case a start code is split across chunks.
      if (this.buffer.length > 3) this.buffer = this.buffer.slice(-3)
      return
    }

    let consumed = first.index
    while (first) {
      const next = findStartCode(this.buffer, first.index + first.length)
      if (!next) break
      const body = this.buffer.subarray(first.index + first.length, next.index)
      if (body.length > 0) this.handleNal(body)
      consumed = next.index
      first = next
    }

    if (consumed > 0) this.buffer = this.buffer.slice(consumed)
  }

  private scheduleTailFlush() {
    const type = this.tailType()
    if (type !== DELTA_SLICE && type !== KEY_SLICE) return
    this.flushTimer = setTimeout(() => {
      // Timers run before what has come in is read: after a busy moment, the rest may be there.
      this.flushing = setImmediate(() => this.flush())
    }, this.flushMs)
  }

  /** Sends the last picture while nothing follows it, keeping its bytes in case more do. */
  private flush() {
    const first = findStartCode(this.buffer)
    if (!first) return
    this.early = this.buffer.length
    this.handleNal(this.buffer.subarray(first.index + first.length))
  }

  /** The type of the NAL the buffer ends in: whole ones are out of it by now. */
  private tailType() {
    const first = findStartCode(this.buffer)
    const header = first && this.buffer[first.index + first.length]
    return header == null ? null : header & 0x1f
  }

  private handleNal(body: Uint8Array) {
    const nalType = body[0] & 0x1f
    if (nalType === 7) {
      const codec = codecFromSps(body)
      if (codec) {
        this.sps = concat(START_CODE, body)
        this.codec = codec
      }
      return
    }
    if (nalType === 8) {
      this.pps = concat(START_CODE, body)
      return
    }
    if (nalType === KEY_SLICE) {
      if (!this.sps || !this.pps || !this.codec) return
      const data = concat(this.sps, this.pps, START_CODE, body)
      this.hasKey = true
      this.onFrame({
        kind: 'h264',
        key: true,
        config: {
          codec: this.codec,
          width: this.screen.width,
          height: this.screen.height,
        },
        data,
      })
      return
    }
    if (nalType === DELTA_SLICE && this.hasKey) {
      this.onFrame({
        kind: 'h264',
        key: false,
        data: concat(START_CODE, body),
      })
    }
  }

  private clearFlushTimer() {
    if (this.flushTimer) clearTimeout(this.flushTimer)
    if (this.flushing) clearImmediate(this.flushing)
    this.flushTimer = null
    this.flushing = null
  }
}
