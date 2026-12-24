import type { DeviceFrame } from '../../shared/device'

/** Four-byte Annex B start code expected by WebCodecs H.264 decoders. */
const START_CODE = new Uint8Array([0, 0, 0, 1])

/** Cap on buffered bytes between start codes so a broken stream can't grow without bound. */
const MAX_BUFFER_BYTES = 4 * 1024 * 1024
/**
 * How long to wait before emitting the final trailing NAL when the screen goes still.
 * During motion, the next start code flushes immediately with zero delay. 40 ms avoids
 * splitting large (~130 KB) frames across pipe chunks while staying imperceptible at rest.
 */
const DEFAULT_FLUSH_MS = 40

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
  private closed = false

  constructor(
    private readonly screen: { width: number; height: number },
    private readonly onFrame: (frame: DeviceFrame) => void,
    private readonly flushMs = DEFAULT_FLUSH_MS,
  ) {}

  /** Feeds a raw stdout chunk from `screenrecord`. */
  push(chunk: Uint8Array) {
    if (this.closed || chunk.length === 0) return
    this.clearFlushTimer()
    this.buffer = this.buffer.length === 0 ? new Uint8Array(chunk) : concat(this.buffer, chunk)
    if (this.buffer.length > MAX_BUFFER_BYTES) {
      // Drop oversized unframed garbage and wait for the next key frame.
      this.buffer = new Uint8Array(0)
      this.hasKey = false
      return
    }
    this.drainComplete()
    this.scheduleTailFlush()
  }

  /** Flushes any complete trailing NAL sitting in the buffer (at EOF or after idle timeout). */
  flush() {
    this.clearFlushTimer()
    if (this.closed || this.buffer.length === 0) return
    const first = findStartCode(this.buffer, 0)
    if (!first) {
      this.buffer = new Uint8Array(0)
      return
    }
    const body = this.buffer.subarray(first.index + first.length)
    this.buffer = new Uint8Array(0)
    if (body.length > 0) this.handleNal(body)
  }

  /** Resets buffering between stream restarts while keeping the parser usable if desired. */
  reset() {
    this.clearFlushTimer()
    this.buffer = new Uint8Array(0)
    this.hasKey = false
  }

  dispose() {
    this.closed = true
    this.clearFlushTimer()
    this.buffer = new Uint8Array(0)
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
    if (this.closed || this.flushMs <= 0 || this.buffer.length === 0) return
    const first = findStartCode(this.buffer, 0)
    if (!first || first.index + first.length >= this.buffer.length) return
    const nalType = this.buffer[first.index + first.length] & 0x1f
    if (nalType !== 1 && nalType !== 5) return
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null
      this.flush()
    }, this.flushMs)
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
    if (nalType === 5) {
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
    if (nalType === 1 && this.hasKey) {
      this.onFrame({
        kind: 'h264',
        key: false,
        data: concat(START_CODE, body),
      })
    }
  }

  private clearFlushTimer() {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
  }
}
