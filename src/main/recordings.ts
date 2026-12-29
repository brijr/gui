import { createHash, randomUUID } from 'node:crypto'
import {
  type FileHandle,
  mkdir,
  open as openFile,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { join } from 'node:path'
import { app, protocol } from 'electron'
import {
  MAX_NARRATED_RECORDING_MS,
  MAX_RECORDING_AUDIO_BYTES,
  MAX_RECORDING_FRAMES,
  MAX_RECORDING_MS,
  MAX_RECORDING_VIDEO_BYTES,
} from '../shared/bounded'
import type { RecordingAttachment, RecordingNarration } from '../shared/types'
import { writeFileAtomic } from './atomic-file'
import { fileResponse } from './byte-range'
import { imageSize } from './image-size'
import type { CursorLog } from './recording-cursor'
import { captionsVtt, transcriptText } from './recording-narration'
import { recordedAddress, type TraceEntry } from './recording-trace'
import { type EarlySpeech, prepareSpeech, transcribeSpeech } from './speech'
import { speechModel } from './speech-model'
import { thumbnail } from './thumbnail'
import { type Transcript, transcribe } from './transcribe'
import { durationBytes, type ReservedDuration, reserveDuration } from './webm-duration'

/** The stills of one clip. Its video goes on without more of them (`stillsRoom`). */
const MAX_BYTES = 128 * 1024 * 1024
/** A kept clip whose transcript was being made as its project closed */
const STOPPED = 'Transcription stopped because the project closed.'
/** Kept with the clip (and in chat history); the full transcript is in transcript.json. */
const MAX_NARRATION_TEXT = 4000
/** What a WebM starts with */
const WEBM = [0x1a, 0x45, 0xdf, 0xa3]
/** A clip's header, with room to spare: what `reserveDuration` reads is in its first 100 or so. */
const HEAD_BYTES = 1024
/** A clip may run this much past its limit: the recorder stops on a timer. */
const SLACK_MS = 1000
const limitMs = (narrated: boolean) =>
  (narrated ? MAX_NARRATED_RECORDING_MS : MAX_RECORDING_MS) + SLACK_MS
/**
 * What a clip's stills may take up to `timestampMs`: half of MAX_BYTES from the start, the
 * rest as it goes on, so a clip whose stills are large still has some to its very end.
 */
const stillsRoom = (timestampMs: number, narrated: boolean) =>
  (MAX_BYTES / 2) * (1 + timestampMs / limitMs(narrated))
const ID = /^[a-f0-9-]{36}$/
/** A clip folder this new is left by the sweep: it may be one being made right now. */
const SWEEP_GRACE_MS = 60 * 60 * 1000
export const recordingProjectKey = (root: string) =>
  createHash('sha256').update(root).digest('hex').slice(0, 32)
const base = () => join(app.getPath('userData'), 'recordings')

/** Every project's open Recordings, whose clips in hand the sweep leaves alone. */
const open = new Set<Recordings>()
/** Projects swept since launch. */
const swept = new Set<string>()

/** All of `bytes` at `position`: one `write` may take fewer on a nearly full disk, without an error. */
async function writeAt(handle: FileHandle, bytes: Uint8Array, position: number) {
  for (let done = 0; done < bytes.byteLength; ) {
    const left = bytes.byteLength - done
    const { bytesWritten } = await handle.write(bytes, done, left, position + done)
    if (bytesWritten === 0) throw new Error('The disk took none of the recording.')
    done += bytesWritten
  }
}

interface Manifest extends RecordingAttachment {
  timestamps: number[]
  /** Frames left out on a website recording because a field or embedded page couldn't be covered */
  droppedFrames?: number
}

export interface FinishedRecording {
  timeline?: TraceEntry[]
  cursor?: CursorLog | null
  /** 16 kHz mono WAV of what the user said, for a narrated clip */
  audio?: Uint8Array | null
  /** Frames left out on a website recording because a field or embedded page couldn't be covered */
  droppedFrames?: number
}

/** What turns a narrated clip's sound into text */
export interface Hearing {
  /** Gets ready for a clip while it records, where that helps */
  prepare: () => EarlySpeech | null
  hear: (audio: string, signal: AbortSignal, early: EarlySpeech | null) => Promise<Transcript>
}

/** Gui's own model, or the system where it can */
export const systemHearing = (): Hearing =>
  speechModel.supported
    ? {
        prepare: prepareSpeech,
        hear: (audio, signal, early) => transcribeSpeech(audio, signal, { early }),
      }
    : { prepare: () => null, hear: (audio, signal) => transcribe(audio, signal) }

interface Draft {
  id: string
  narrated: boolean
  /** Website address when recording an opened website rather than the user's app */
  website: string | null
  /** Waits for a narrated clip's sound with the speech model loaded; ends with the draft */
  early: EarlySpeech | null
  dir: string
  timestamps: number[]
  bytes: number
  width: number
  height: number
  thumbnail: string
  writing: boolean
  /** video.webm, written as the recorder makes it */
  video: FileHandle | null
  /** What the recorder has sent, for its size limit */
  videoBytes: number
  /** The clip's first bytes, until there are HEAD_BYTES of them; null once they're written */
  head: Uint8Array | null
  /** Where the next chunk goes in video.webm (the head grows by its duration) */
  fileBytes: number
  /** Chunks being written, in order; rejects once one fails */
  videoWrites: Promise<void>
  /** Where the clip's duration goes once it's known */
  duration: ReservedDuration | null
  finishing: boolean
}

interface Job {
  done: Promise<void>
  abort: AbortController
  /** The clip was removed, so there's nothing to record how it ended in */
  discarded: boolean
}

export class Recordings {
  private draft: Draft | null = null
  private retained = new Set<string>()
  private unsent = new Set<string>()
  private disposed = false
  /** Narrated clips being transcribed, by ID */
  private jobs = new Map<string, Job>()
  constructor(
    private root: string,
    /** A clip changed after it was attached (its transcript came in) */
    private onUpdate: (clip: RecordingAttachment) => void = () => {},
    private hearing: Hearing = systemHearing(),
  ) {
    open.add(this)
  }

  /**
   * Once a launch, removes the project's clips no saved chat refers to and no tab holds:
   * unsent ones left by a crash, or by a queued message that was cleared. `referenced` is
   * null when that can't be known, which skips it.
   */
  async sweep(referenced: () => Promise<Set<string> | null>) {
    const key = recordingProjectKey(this.root)
    if (swept.has(key)) return
    swept.add(key)
    const folder = join(base(), key)
    const removable = async (id: string) => {
      const info = await stat(join(folder, id)).catch(() => null)
      if (!info || Date.now() - info.mtimeMs < SWEEP_GRACE_MS) return false
      return ![...open].some((other) => other.root === this.root && other.holds(id))
    }
    const clips: string[] = []
    for (const id of await readdir(folder).catch(() => [] as string[])) {
      if (ID.test(id) && (await removable(id))) clips.push(id)
    }
    // Finding what's referenced reads every saved chat: only for a clip that could go.
    if (!clips.length) return
    const keep = await referenced()
    if (!keep) return
    for (const id of clips) {
      // Asked again: a tab may have taken the clip while the chats were read.
      if (keep.has(id) || !(await removable(id))) continue
      await rm(join(folder, id), { recursive: true, force: true })
    }
  }

  private holds(id: string) {
    return this.retained.has(id) || this.unsent.has(id) || this.draft?.id === id
  }

  async start(narrated = false, website: string | null = null) {
    if (this.disposed || this.draft) throw new Error('A recording is already active.')
    const address = website && recordedAddress(website)
    if (address && !/^https?:/.test(address)) throw new Error('This page can’t be recorded.')
    const id = randomUUID()
    const draft: Draft = {
      id,
      narrated,
      website: address,
      early: null,
      dir: this.path(id),
      timestamps: [],
      bytes: 0,
      width: 0,
      height: 0,
      thumbnail: '',
      writing: false,
      video: null,
      videoBytes: 0,
      head: new Uint8Array(),
      fileBytes: 0,
      videoWrites: Promise.resolve(),
      duration: null,
      finishing: false,
    }
    this.draft = draft
    try {
      await mkdir(draft.dir, { recursive: true })
      draft.video = await openFile(join(draft.dir, 'video.webm'), 'w')
      if (this.disposed || this.draft !== draft) throw new Error('Project closed.')
      if (narrated) draft.early = this.hearing.prepare()
      return id
    } catch (error) {
      // Closing deletes the clip's folder, so its file may not have opened.
      const closed = this.disposed
      await closeVideo(draft)
      // Closing may be deleting the folder too; what's left goes with a later sweep.
      await this.discard(id).catch(console.error)
      throw closed ? new Error('Project closed.') : error
    }
  }

  /**
   * The next piece of the clip's video, as the recorder makes it: saved now, so stopping a
   * long clip doesn't hold and copy all of it at once.
   */
  async video(id: string, chunk: Uint8Array) {
    const draft = this.draft
    if (!draft || draft.id !== id || draft.finishing || this.disposed) return false
    if (!(chunk instanceof Uint8Array) || !chunk.byteLength)
      throw new Error('Invalid recording video.')
    if (draft.videoBytes + chunk.byteLength > MAX_RECORDING_VIDEO_BYTES)
      throw new Error('Recording reached its size limit. Please record a shorter clip.')
    const at = draft.videoBytes
    if (WEBM.some((byte, index) => index >= at && (chunk[index - at] ?? byte) !== byte))
      throw new Error('Invalid recording video.')
    draft.videoBytes += chunk.byteLength
    if (draft.head) {
      // When the first frame takes over a second to encode, the recorder's first piece is a
      // single byte: the header has to be whole for its duration to be reserved.
      draft.head = draft.head.length ? Buffer.concat([draft.head, chunk]) : chunk
      if (draft.head.length >= HEAD_BYTES) this.writeHead(draft)
    } else this.write(draft, () => chunk)
    await draft.videoWrites
    return true
  }

  /** Writes the clip's first bytes, with room in them for its duration. */
  private writeHead(draft: Draft) {
    const { head } = draft
    if (!head?.length) return
    draft.head = null
    this.write(draft, () => {
      draft.duration = reserveDuration(head)
      return draft.duration?.bytes ?? head
    })
  }

  /** Adds to the end of video.webm, after what's being written now. */
  private write(draft: Draft, next: () => Uint8Array) {
    draft.videoWrites = draft.videoWrites.then(async () => {
      const handle = draft.video
      if (!handle || this.draft !== draft) throw new Error('Recording is no longer active.')
      const bytes = next()
      await writeAt(handle, bytes, draft.fileBytes)
      draft.fileBytes += bytes.byteLength
    })
  }

  /**
   * Keeps a still for the agent, or passes over one there's no room for: that's no reason to
   * lose the clip.
   */
  async frame(id: string, timestampMs: number, jpeg: Uint8Array) {
    const draft = this.draft
    if (!draft || draft.id !== id || draft.writing || this.disposed) return false
    if (
      !Number.isFinite(timestampMs) ||
      timestampMs < 0 ||
      timestampMs > limitMs(draft.narrated) ||
      timestampMs <= (draft.timestamps.at(-1) ?? -1)
    )
      throw new Error('Invalid frame timestamp.')
    if (!(jpeg instanceof Uint8Array) || jpeg.byteLength > 3 * 1024 * 1024)
      throw new Error('Recording reached its storage limit.')
    // From the header: decoding each frame just for its size took ~8 MB a frame.
    const size = imageSize(jpeg)
    if (!size || size.width > 1920 || size.height > 1920)
      throw new Error('Invalid recording frame.')
    if (
      draft.bytes + jpeg.byteLength > stillsRoom(timestampMs, draft.narrated) ||
      draft.timestamps.length >= MAX_RECORDING_FRAMES
    )
      return true
    const { width, height } = size
    if (!draft.timestamps.length) {
      draft.width = width
      draft.height = height
      draft.thumbnail =
        thumbnail(`data:image/jpeg;base64,${Buffer.from(jpeg).toString('base64')}`) ?? ''
    }
    draft.writing = true
    try {
      await writeFile(join(draft.dir, `${draft.timestamps.length}.jpg`), jpeg)
      draft.timestamps.push(timestampMs)
      draft.bytes += jpeg.byteLength
      return true
    } finally {
      draft.writing = false
    }
  }

  async finish(
    id: string,
    durationMs: number,
    { timeline = [], cursor = null, audio = null, droppedFrames = 0 }: FinishedRecording = {},
  ): Promise<RecordingAttachment> {
    const draft = this.draft
    if (!draft || draft.id !== id || this.disposed || draft.writing || draft.finishing)
      throw new Error('Recording is no longer active.')
    if (
      !Number.isFinite(durationMs) ||
      durationMs < (draft.timestamps.at(-1) ?? 0) ||
      durationMs > limitMs(draft.narrated) ||
      !draft.timestamps.length
    )
      throw new Error('No usable recording frames.')
    draft.finishing = true
    // A very short clip may be all head.
    this.writeHead(draft)
    await draft.videoWrites
    const handle = draft.video
    if (this.draft !== draft || this.disposed || !handle)
      throw new Error('Recording is no longer active.')
    if (draft.fileBytes < 4) throw new Error('Invalid or oversized recording video.')
    if (draft.duration) {
      const bytes = durationBytes(durationMs, draft.duration)
      await writeAt(handle, bytes, draft.duration.offset)
    }
    await closeVideo(draft)
    const sound = draft.narrated && audio && isWav(audio) ? audio : null
    if (audio && !sound) throw new Error('Invalid or oversized recording audio.')
    const name = draft.website
      ? draft.narrated
        ? 'Narrated website recording'
        : 'Website recording'
      : draft.narrated
        ? 'Narrated recording'
        : 'Preview recording'
    const manifest: Manifest = {
      id,
      name,
      url: `gui-recording://${recordingProjectKey(this.root)}/${id}/video.webm`,
      thumbnail: draft.thumbnail,
      durationMs,
      width: draft.width,
      height: draft.height,
      frameCount: draft.timestamps.length,
      timestamps: draft.timestamps,
      ...(draft.website ? { website: draft.website } : {}),
      ...(droppedFrames > 0 ? { droppedFrames } : {}),
      ...(draft.narrated
        ? {
            narration: sound
              ? { status: 'transcribing' as const }
              : { status: 'failed' as const, error: 'No sound was recorded.' },
          }
        : {}),
    }
    await writeFileAtomic(join(draft.dir, 'timeline.json'), JSON.stringify(timeline))
    if (cursor) await writeFileAtomic(join(draft.dir, 'cursor.json'), JSON.stringify(cursor))
    if (sound) await writeFile(join(draft.dir, 'audio.wav'), sound)
    await writeFileAtomic(join(draft.dir, 'manifest.json'), JSON.stringify(manifest))
    this.draft = null
    this.unsent.add(id)
    if (sound) this.transcribe(id, draft.early)
    else draft.early?.end()
    return this.attachment(manifest)
  }

  /**
   * Transcribes a narrated clip in the background; its narration says how that went once
   * it's done, and `onUpdate` passes the clip on. The audio is deleted either way, and a clip
   * that's kept never stays "Transcribing…": stopped with its project, it says so.
   */
  private transcribe(id: string, early: EarlySpeech | null) {
    const dir = this.path(id)
    const audio = join(dir, 'audio.wav')
    const job: Job = { done: Promise.resolve(), abort: new AbortController(), discarded: false }
    const { signal } = job.abort
    job.done = (async () => {
      let narration: RecordingNarration = { status: 'failed', error: STOPPED }
      try {
        const transcript = await this.hearing.hear(audio, signal, early)
        const text = transcriptText(transcript)
        if (signal.aborted) return
        if (text) {
          await writeFileAtomic(join(dir, 'transcript.json'), JSON.stringify(transcript))
          await writeFile(join(dir, 'captions.vtt'), captionsVtt(transcript))
          narration = {
            status: 'done',
            text:
              text.length > MAX_NARRATION_TEXT ? `${text.slice(0, MAX_NARRATION_TEXT - 1)}…` : text,
            captions: `gui-recording://${recordingProjectKey(this.root)}/${id}/captions.vtt`,
          }
        } else narration = { status: 'failed', error: 'Couldn’t hear any speech.' }
      } catch (error) {
        if (signal.aborted) return
        console.error('[gui] transcription failed', error)
        narration = {
          status: 'failed',
          error: error instanceof Error ? error.message : 'Couldn’t transcribe the recording.',
        }
      } finally {
        // Stopped or not, a kept clip records how it ended. A removed one is going as a
        // whole: deleting its audio too would race that.
        if (!job.discarded) {
          await rm(audio, { force: true }).catch(() => undefined)
          const manifest = await this.info(id).catch(() => null)
          if (manifest && !job.discarded) {
            const next: Manifest = { ...manifest, narration }
            await writeFileAtomic(join(dir, 'manifest.json'), JSON.stringify(next))
            this.onUpdate(this.attachment(next))
          }
        }
      }
    })()
      .catch((error: unknown) => console.error('[gui] failed to save a transcript', error))
      .finally(() => {
        if (this.jobs.get(id) === job) this.jobs.delete(id)
      })
    this.jobs.set(id, job)
  }

  /** The clips as they are once any transcripts still being made are done (or `timeoutMs` passes). */
  async settled(ids: string[], timeoutMs: number) {
    const running = ids.flatMap((id) => {
      const job = this.jobs.get(id)
      return job ? [job.done] : []
    })
    if (running.length) {
      let timer: NodeJS.Timeout | undefined
      await Promise.race([
        Promise.all(running),
        new Promise((resolve) => {
          timer = setTimeout(resolve, timeoutMs)
        }),
      ])
      clearTimeout(timer)
    }
    return this.attachments(ids)
  }

  /** A narrated clip's transcript with word times; null when it has none. */
  async transcript(id: string): Promise<Transcript | null> {
    await this.info(id)
    const data: unknown = JSON.parse(
      await readFile(join(this.path(id), 'transcript.json'), 'utf8').catch(() => 'null'),
    )
    const transcript = data as Transcript | null
    return transcript && Array.isArray(transcript.segments) ? transcript : null
  }

  /** Where the pointer was while it was recorded; null for clips from before it was tracked. */
  async cursor(id: string): Promise<CursorLog | null> {
    await this.info(id)
    const data: unknown = JSON.parse(
      await readFile(join(this.path(id), 'cursor.json'), 'utf8').catch(() => 'null'),
    )
    const cursor = data as CursorLog | null
    return cursor && Array.isArray(cursor.samples) && Array.isArray(cursor.dwells) ? cursor : null
  }

  async info(id: string): Promise<Manifest> {
    const manifest: Manifest = JSON.parse(
      await readFile(join(this.path(id), 'manifest.json'), 'utf8'),
    )
    if (manifest.id !== id || !Array.isArray(manifest.timestamps))
      throw new Error('Recording is unavailable.')
    return manifest
  }

  /** What happened in the page while it was recorded (recording-trace.ts); empty for older clips. */
  async timeline(id: string): Promise<TraceEntry[]> {
    await this.info(id)
    const entries: unknown = JSON.parse(
      await readFile(join(this.path(id), 'timeline.json'), 'utf8').catch(() => '[]'),
    )
    return Array.isArray(entries) ? entries : []
  }

  async attachments(ids: string[]) {
    const manifests = await Promise.all(ids.map((id) => this.info(id)))
    return manifests.map((manifest) => this.attachment(manifest))
  }

  retain(ids: string[]) {
    for (const id of ids) {
      this.retained.add(id)
      this.unsent.delete(id)
    }
  }

  async frameAt(id: string, index: number) {
    const manifest = await this.info(id)
    if (!Number.isInteger(index) || index < 0 || index >= manifest.frameCount)
      throw new Error('Frame index is outside this recording.')
    const data = await readFile(join(this.path(id), `${index}.jpg`))
    return { index, timestampMs: manifest.timestamps[index], data: data.toString('base64') }
  }

  async overview(id: string) {
    const { frameCount } = await this.info(id)
    const indexes = [...new Set([0, Math.floor((frameCount - 1) / 2), frameCount - 1])]
    return Promise.all(indexes.map((index) => this.frameAt(id, index)))
  }

  async frames(id: string, startMs: number, endMs: number, fps: number) {
    const { timestamps } = await this.info(id)
    if (endMs < startMs) throw new Error('endMs must be at least startMs.')
    const indexes: number[] = []
    let next = startMs
    for (let index = 0; index < timestamps.length; index++) {
      const at = timestamps[index]
      if (at < next || at > endMs) continue
      indexes.push(index)
      next = at + 1000 / fps - 1
    }
    if (indexes.length > 12)
      throw new Error(
        'At most 12 frames per response. Request a shorter range or lower fps; pass `indexes` for exact frames.',
      )
    return Promise.all(indexes.map((index) => this.frameAt(id, index)))
  }

  async discard(id: string) {
    if (this.retained.has(id)) return
    this.unsent.delete(id)
    if (this.draft?.id === id) this.draft.early?.end()
    const job = this.jobs.get(id)
    if (job) {
      job.discarded = true
      job.abort.abort()
      await job.done
    }
    const draft = this.draft?.id === id ? this.draft : null
    if (draft) {
      this.draft = null
      await closeVideo(draft)
    }
    await rm(this.path(id), { recursive: true, force: true, maxRetries: 2 })
  }

  dispose() {
    this.disposed = true
    open.delete(this)
    for (const job of this.jobs.values()) job.abort.abort()
    for (const id of this.unsent) void this.discard(id).catch(console.error)
    if (this.draft) void this.discard(this.draft.id).catch(console.error)
  }

  private path(id: string) {
    if (!ID.test(id)) throw new Error('Invalid recording ID.')
    return join(base(), recordingProjectKey(this.root), id)
  }

  private attachment({
    timestamps: _timestamps,
    droppedFrames: _droppedFrames,
    ...attachment
  }: Manifest) {
    return attachment
  }
}

async function closeVideo(draft: Draft) {
  const handle = draft.video
  draft.video = null
  await handle?.close().catch(() => undefined)
}

/** A 16-bit PCM WAV small enough to be a narrated clip's audio. */
function isWav(audio: Uint8Array) {
  return (
    audio instanceof Uint8Array &&
    audio.byteLength > 44 &&
    audio.byteLength <= MAX_RECORDING_AUDIO_BYTES &&
    Buffer.from(audio.subarray(0, 4)).toString('latin1') === 'RIFF' &&
    Buffer.from(audio.subarray(8, 12)).toString('latin1') === 'WAVE'
  )
}

// Every privileged scheme in one call: a second call would replace this one's.
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'gui-recording',
    // corsEnabled: a narrated clip's player loads its captions, and so its video, with CORS.
    privileges: {
      standard: true,
      secure: true,
      stream: true,
      supportFetchAPI: true,
      corsEnabled: true,
    },
  },
  // A canvas's frame thumbnails, for its board (main/board.ts). supportFetchAPI and
  // corsEnabled: the board can fetch one and use its pixels (a WebGL texture needs them read
  // with CORS), not only show it in an <img>.
  {
    scheme: 'gui-thumb',
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
  },
])

/**
 * A narrated clip's player loads its captions with a <track>, which needs CORS, and so does
 * its video then. Only Gui's own pages are in this session.
 */
const SHARED = { 'Access-Control-Allow-Origin': '*' }

/** Only Gui's UI session has this protocol; preview pages cannot read stored clips. */
export function registerRecordingProtocol() {
  protocol.handle('gui-recording', async (request) => {
    try {
      const url = new URL(request.url)
      const match = /^\/([a-f0-9-]{36})\/(video\.webm|captions\.vtt)$/.exec(url.pathname)
      if (
        !/^[a-f0-9]{32}$/.test(url.hostname) ||
        !match ||
        !['GET', 'HEAD'].includes(request.method)
      )
        return new Response(null, { status: 404 })
      const dir = join(base(), url.hostname, match[1])
      await readFile(join(dir, 'manifest.json'))
      if (match[2] === 'captions.vtt') {
        const captions = await readFile(join(dir, 'captions.vtt'))
        return new Response(request.method === 'HEAD' ? null : captions, {
          headers: { 'Content-Type': 'text/vtt; charset=utf-8', ...SHARED },
        })
      }
      return await fileResponse(join(dir, 'video.webm'), request, {
        ...SHARED,
        'Content-Type': 'video/webm',
      })
    } catch {
      return new Response(null, { status: 404 })
    }
  })
}
