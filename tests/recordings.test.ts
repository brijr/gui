import { afterAll, describe, expect, mock, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import {
  chmod,
  type FileHandle,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { execFileSync } from '../src/main/process'

const userData = await mkdtemp(join(tmpdir(), 'gui-recordings-'))
afterAll(() => rm(userData, { recursive: true, force: true }))

// The transcriber is a stand-in that runs until it's stopped, like one on a long clip.
const appPath = join(userData, 'app')
await mkdir(join(appPath, 'native', '.build'), { recursive: true })
await writeFile(join(appPath, 'native', '.build', 'gui-transcribe'), '#!/bin/sh\nexec sleep 30\n')
await chmod(join(appPath, 'native', '.build', 'gui-transcribe'), 0o755)
mock.module('electron', () => ({
  app: { getPath: () => userData, isPackaged: false, getAppPath: () => appPath },
  protocol: { registerSchemesAsPrivileged: () => {}, handle: () => {} },
  nativeImage: { createFromDataURL: () => ({ isEmpty: () => true }) },
}))
// Electron's
const system = process as typeof process & { getSystemVersion?: () => string }
system.getSystemVersion ??= () =>
  process.platform === 'darwin'
    ? execFileSync('sw_vers', ['-productVersion'], { encoding: 'utf8' }).trim()
    : '0'
const { Recordings, recordingProjectKey } = await import('../src/main/recordings')
const { transcriptionUnavailable } = await import('../src/main/transcribe')

const hex = (text: string) =>
  Uint8Array.from(text.replace(/\s/g, '').match(/../g) ?? [], (byte) => Number.parseInt(byte, 16))
/** A frame header the recorder's JPEGs start with: 640 × 360 */
const FRAME = hex('ffd8 ffc0 0011 08 0168 0280 03 000000000000000000 ffd9')
/**
 * A recorder's first chunk: EBML header, a live segment (size unknown), Info with
 * TimecodeScale 1 ms, then a cluster.
 */
const FIRST = hex(`
  1a45dfa3 84 4282 8177
  18538067 01ffffffffffffff
  1549a966 87 2ad7b1 83 0f4240
  1f43b675 01ffffffffffffff`)
const MORE = hex('a3 81 00')
const WAV = new Uint8Array(64)
WAV.set([0x52, 0x49, 0x46, 0x46], 0)
WAV.set([0x57, 0x41, 0x56, 0x45], 8)

const root = '/projects/example'
const dirOf = (id: string) => join(userData, 'recordings', recordingProjectKey(root), id)

async function narratedClip(recordings: InstanceType<typeof Recordings>) {
  const id = await recordings.start(true)
  expect(await recordings.frame(id, 0, FRAME)).toBe(true)
  expect(await recordings.video(id, FIRST)).toBe(true)
  expect(await recordings.video(id, MORE)).toBe(true)
  const clip = await recordings.finish(id, 1500, { audio: WAV })
  return { id, clip }
}

describe('Recordings', () => {
  test('saves the video as it comes, with its duration written in at the end', async () => {
    const recordings = new Recordings(root)
    const { id, clip } = await narratedClip(recordings)
    expect(clip.width).toBe(640)
    expect(clip.height).toBe(360)
    expect(clip.narration?.status).toBe('transcribing')
    const video = await readFile(join(dirOf(id), 'video.webm'))
    expect(video.length).toBe(FIRST.length + 11 + MORE.length)
    const at = video.indexOf(Buffer.from([0x44, 0x89, 0x88])) + 3
    expect(video.readDoubleBE(at)).toBe(1500)
    expect([...video.subarray(video.length - MORE.length)]).toEqual([...MORE])
    recordings.retain([id])
    recordings.dispose()
  })

  test('a disk that takes only part of a write gets the rest of it too', async () => {
    const recordings = new Recordings(root)
    const id = await recordings.start(false)
    const { video } = (recordings as unknown as { draft: { video: FileHandle } }).draft
    const write = video.write.bind(video) as (
      bytes: Uint8Array,
      offset: number,
      length: number,
      position: number,
    ) => Promise<{ bytesWritten: number }>
    // As Linux does with little room left: fewer bytes, and no error.
    video.write = ((bytes: Uint8Array, offset: number, length: number, position: number) =>
      write(bytes, offset, Math.min(length, 1), position)) as unknown as FileHandle['write']
    await recordings.frame(id, 0, FRAME)
    await recordings.video(id, FIRST)
    await recordings.video(id, MORE)
    await recordings.finish(id, 1500)
    const saved = await readFile(join(dirOf(id), 'video.webm'))
    expect(saved.length).toBe(FIRST.length + 11 + MORE.length)
    const at = saved.indexOf(Buffer.from([0x44, 0x89, 0x88])) + 3
    expect(saved.readDoubleBE(at)).toBe(1500)
    expect([...saved.subarray(saved.length - MORE.length)]).toEqual([...MORE])
    recordings.dispose()
  })

  // Transcription runs only on macOS 26 and later.
  test.skipIf(transcriptionUnavailable() !== null)(
    'a clip kept as its project closes ends "stopped", not "Transcribing…"',
    async () => {
      const updates: string[] = []
      const recordings = new Recordings(root, (clip) => updates.push(clip.narration?.status ?? ''))
      const { id } = await narratedClip(recordings)
      // Sent with a message, then the project closes mid-transcription.
      recordings.retain([id])
      recordings.dispose()
      const [clip] = await recordings.settled([id], 5000)
      expect(clip.narration).toEqual({
        status: 'failed',
        error: 'Transcription stopped because the project closed.',
      })
      expect(updates).toEqual(['failed'])
      expect(existsSync(join(dirOf(id), 'audio.wav'))).toBe(false)
    },
  )

  test('an unsent clip goes with its project, and nothing is written back', async () => {
    const updates: string[] = []
    const recordings = new Recordings(root, (clip) => updates.push(clip.narration?.status ?? ''))
    const { id } = await narratedClip(recordings)
    recordings.dispose()
    // Removed in the background as the project closes
    for (let tries = 0; tries < 100 && existsSync(dirOf(id)); tries++) await sleep(20)
    expect(existsSync(dirOf(id))).toBe(false)
    await sleep(100)
    expect(updates).toEqual([])
  })

  test('saves a website recording with its address and fenced prompt metadata', async () => {
    const { recordingBlocks } = await import('../src/main/recording-prompt')
    const { describeClip } = await import('../src/main/mcp-preview-tools')
    const recordings = new Recordings(root)
    for (const other of ['file:///etc/passwd', 'not-a-url'])
      await expect(recordings.start(false, other)).rejects.toThrow('This page can’t be recorded.')
    const id = await recordings.start(
      false,
      'https://anna:pass-secret@example.com/demo?q=typed-secret#key-secret',
    )
    expect(await recordings.frame(id, 0, FRAME)).toBe(true)
    expect(await recordings.video(id, FIRST)).toBe(true)
    const clip = await recordings.finish(id, 1000)
    expect(clip.name).toBe('Website recording')
    expect(clip.website).toBe('https://example.com/demo')
    const info = await recordings.info(id)
    expect(JSON.stringify(info)).not.toContain('secret')
    const blocks = await recordingBlocks(recordings, clip, { tools: true, images: false })
    const prompt = blocks.map((block) => (block.type === 'text' ? block.text : '')).join('\n')
    expect(prompt).toContain("recording of a website (not the user's app)")
    expect(prompt).toMatch(/<website_url_[a-f0-9]{8}>/)
    expect(prompt).toContain('https://example.com/demo')
    expect(prompt).not.toContain('secret')
    expect(prompt).toContain('form fields are black in the frames')
    const header = describeClip(info)
    expect(header).toContain('Website recording')
    expect(header).toMatch(/<website_url_[a-f0-9]{8}>/)
    await recordings.discard(id)
    recordings.dispose()
  })

  test('a website that has no page yet is not taken for the user’s app', async () => {
    const { recordingBlocks } = await import('../src/main/recording-prompt')
    const { describeClip } = await import('../src/main/mcp-preview-tools')
    const recordings = new Recordings(root)
    const id = await recordings.start(false, '')
    expect(await recordings.frame(id, 0, FRAME)).toBe(true)
    expect(await recordings.video(id, FIRST)).toBe(true)
    const clip = await recordings.finish(id, 1000)
    expect(clip.name).toBe('Website recording')
    const blocks = await recordingBlocks(recordings, clip, { tools: true, images: false })
    expect(JSON.stringify(blocks)).toContain("recording of a website (not the user's app)")
    expect(JSON.stringify(blocks)).toContain('form fields are black in the frames')
    expect(describeClip(await recordings.info(id))).toContain("(not the user's app)")
    await recordings.discard(id)
    recordings.dispose()
  })

  test('refuses video past its size limit, and anything that is not WebM', async () => {
    const recordings = new Recordings(root)
    const id = await recordings.start(false)
    await expect(recordings.video(id, new Uint8Array([1, 2, 3, 4]))).rejects.toThrow(
      'Invalid recording video.',
    )
    await expect(recordings.video(id, new Uint8Array(64 * 1024 * 1024 + 1))).rejects.toThrow(
      'size limit',
    )
    await recordings.discard(id)
    expect(existsSync(dirOf(id))).toBe(false)
    recordings.dispose()
  })

  // On a busy machine the recorder's first piece is a single byte, and the rest comes a second
  // later: the clip is the same however its bytes were divided.
  describe('a first piece that ends inside the header', () => {
    /** Past what's kept back for the header, with every byte different from its neighbours */
    const LONG = Uint8Array.from([...FIRST, ...Array.from({ length: 1500 }, (_, at) => at % 251)])
    const INFO_END = FIRST.length - 12
    const saved = (bytes: Uint8Array, durationMs: number) => {
      const duration = Buffer.from([0x44, 0x89, 0x88, 0, 0, 0, 0, 0, 0, 0, 0])
      duration.writeDoubleBE(durationMs, 3)
      const head = Buffer.from(bytes.subarray(0, INFO_END))
      // Info's size grows by the duration's 11 bytes.
      head[INFO_END - 8] += duration.length
      return Buffer.concat([head, duration, bytes.subarray(INFO_END)])
    }
    const record = async (pieces: Uint8Array[]) => {
      const recordings = new Recordings(root)
      const id = await recordings.start(false)
      try {
        await recordings.frame(id, 0, FRAME)
        for (const piece of pieces) expect(await recordings.video(id, piece)).toBe(true)
        await recordings.finish(id, 1500)
        return await readFile(join(dirOf(id), 'video.webm'))
      } finally {
        await recordings.discard(id)
        expect(existsSync(dirOf(id))).toBe(false)
        recordings.dispose()
      }
    }
    const split = (bytes: Uint8Array, size: number) =>
      Array.from({ length: Math.ceil(bytes.length / size) }, (_, at) =>
        bytes.slice(at * size, (at + 1) * size),
      )

    test('is kept with its duration, wherever it ends', async () => {
      for (const bytes of [FIRST, LONG]) {
        const whole = saved(bytes, 1500)
        expect((await record([bytes])).equals(whole)).toBe(true)
        for (let at = 1; at < FIRST.length; at++) {
          const file = await record([bytes.slice(0, at), bytes.slice(at)])
          expect({ at, same: file.equals(whole) }).toEqual({ at, same: true })
        }
      }
    }, 30_000)

    test('is kept when it all comes in small pieces', async () => {
      for (const size of [1, 7, 1000, 1023, 1024])
        expect((await record(split(LONG, size))).equals(saved(LONG, 1500))).toBe(true)
      expect((await record(split(FIRST, 1))).equals(saved(FIRST, 1500))).toBe(true)
    }, 30_000)

    test('keeps pieces in order when they are sent without waiting', async () => {
      const recordings = new Recordings(root)
      const id = await recordings.start(false)
      await recordings.frame(id, 0, FRAME)
      const sent = split(LONG, 100).map((piece) => recordings.video(id, piece))
      const finished = recordings.finish(id, 1500)
      expect(await recordings.video(id, MORE)).toBe(false)
      expect((await Promise.all(sent)).every(Boolean)).toBe(true)
      await finished
      expect((await readFile(join(dirOf(id), 'video.webm'))).equals(saved(LONG, 1500))).toBe(true)
      await recordings.discard(id)
      recordings.dispose()
    })

    test('is still refused as soon as it is not WebM', async () => {
      for (let wrong = 0; wrong < 4; wrong++) {
        const recordings = new Recordings(root)
        const id = await recordings.start(false)
        for (let at = 0; at < wrong; at++)
          expect(await recordings.video(id, FIRST.slice(at, at + 1))).toBe(true)
        await expect(recordings.video(id, new Uint8Array([0]))).rejects.toThrow(
          'Invalid recording video.',
        )
        await recordings.discard(id)
        expect(existsSync(dirOf(id))).toBe(false)
        recordings.dispose()
      }
    })

    test('a clip that ends before there is any video is refused', async () => {
      for (const length of [0, 1, 3])
        await expect(record(length ? [FIRST.slice(0, length)] : [])).rejects.toThrow(
          'Invalid or oversized recording video.',
        )
    })

    test('counts towards the size limit', async () => {
      const recordings = new Recordings(root)
      const id = await recordings.start(false)
      expect(await recordings.video(id, FIRST.slice(0, 1))).toBe(true)
      const rest = new Uint8Array(64 * 1024 * 1024)
      rest.set(FIRST.subarray(1))
      await expect(recordings.video(id, rest)).rejects.toThrow('size limit')
      await recordings.discard(id)
      recordings.dispose()
    })

    test('goes with a clip that is discarded, or whose project closes', async () => {
      const recordings = new Recordings(root)
      const discarded = await recordings.start(false)
      expect(await recordings.video(discarded, FIRST.slice(0, 1))).toBe(true)
      await recordings.discard(discarded)
      expect(await recordings.video(discarded, FIRST.slice(1))).toBe(false)
      expect(existsSync(dirOf(discarded))).toBe(false)
      // The next clip starts afresh.
      const id = await recordings.start(false)
      expect(await recordings.video(id, FIRST.slice(0, 1))).toBe(true)
      recordings.dispose()
      expect(await recordings.video(id, FIRST.slice(1))).toBe(false)
      for (let tries = 0; tries < 100 && existsSync(dirOf(id)); tries++) await sleep(20)
      expect(existsSync(dirOf(id))).toBe(false)
    })
  })

  test.each([false, true])(
    'a clip whose stills are too large for it is kept to its end, with stills all through (narrated: %p)',
    async (narrated) => {
      const recordings = new Recordings(root)
      const id = await recordings.start(narrated)
      // As large as a still may be: a minute of these, one a second, is past the limit.
      const large = new Uint8Array(3 * 1024 * 1024)
      large.set(FRAME)
      const seconds = narrated ? 180 : 60
      for (let second = 0; second <= seconds; second++)
        expect(await recordings.frame(id, second * 1000, large)).toBe(true)
      expect(await recordings.video(id, FIRST)).toBe(true)
      const clip = await recordings.finish(id, seconds * 1000)
      expect(clip.durationMs).toBe(seconds * 1000)
      const { timestamps } = await recordings.info(id)
      expect(clip.frameCount).toBe(timestamps.length)
      expect(timestamps.length * large.length).toBeLessThanOrEqual(128 * 1024 * 1024)
      for (let index = 1; index < timestamps.length; index++)
        expect(timestamps[index] - timestamps[index - 1]).toBeLessThanOrEqual(seconds * 1000 * 0.06)
      expect(timestamps.at(-1)).toBeGreaterThan(seconds * 1000 * 0.94)
      expect((await recordings.frameAt(id, clip.frameCount - 1)).index).toBe(clip.frameCount - 1)
      await recordings.discard(id)
      recordings.dispose()
    },
    // It writes 128 MB.
    30_000,
  )

  test('more stills than a clip may have are passed over, and wrong ones still refused', async () => {
    const recordings = new Recordings(root)
    const id = await recordings.start(false)
    for (let index = 0; index < 1830; index++) await recordings.frame(id, index * 33, FRAME)
    expect(await recordings.frame(id, 60_900, FRAME)).toBe(true)
    await expect(recordings.frame(id, 60_950, new Uint8Array([1, 2, 3]))).rejects.toThrow(
      'Invalid recording frame.',
    )
    await expect(recordings.frame(id, 10, FRAME)).rejects.toThrow('Invalid frame timestamp.')
    expect(await recordings.video(id, FIRST)).toBe(true)
    const clip = await recordings.finish(id, 60_950)
    expect(clip.frameCount).toBe(1830)
    await recordings.discard(id)
    expect(await recordings.frame(id, 61_000, FRAME)).toBe(false)
    recordings.dispose()
    // It writes 1830 files.
  }, 30_000)
})

describe('Recordings.sweep', () => {
  const HOUR = 60 * 60 * 1000
  let projects = 0
  /** A project of its own: each is swept once a launch. */
  function project() {
    const root = `/projects/swept-${++projects}`
    const folder = join(userData, 'recordings', recordingProjectKey(root))
    const recordings = new Recordings(root)
    let reads = 0
    return {
      root,
      folder,
      recordings,
      reads: () => reads,
      /** Sweeps, with `referenced` standing for reading every saved chat. */
      sweep: (referenced: () => Set<string> | null | Promise<Set<string> | null>) =>
        recordings.sweep(async () => {
          reads++
          return referenced()
        }),
      async clip(ageMs: number, name: string = randomUUID()) {
        await mkdir(join(folder, name), { recursive: true })
        await writeFile(join(folder, name, 'manifest.json'), '{}')
        const at = new Date(Date.now() - ageMs)
        await utimes(join(folder, name), at, at)
        return name
      },
      has: (id: string) => existsSync(join(folder, id)),
    }
  }

  test('reads no chats for a project without a clip folder, or with an empty one', async () => {
    const none = project()
    await none.sweep(() => new Set())
    expect(none.reads()).toBe(0)
    const empty = project()
    await mkdir(empty.folder, { recursive: true })
    await empty.sweep(() => new Set())
    expect(empty.reads()).toBe(0)
  })

  test('reads no chats when every clip is recent, or is not a clip', async () => {
    const { clip, sweep, reads, has } = project()
    const recent = await clip(HOUR / 2)
    const other = await clip(2 * HOUR, 'not-a-clip')
    await sweep(() => new Set())
    expect(reads()).toBe(0)
    expect([has(recent), has(other)]).toEqual([true, true])
  })

  test('reads no chats when a tab holds every old clip', async () => {
    const { root, clip, sweep, reads, has } = project()
    const id = await clip(2 * HOUR)
    const tab = new Recordings(root)
    tab.retain([id])
    await sweep(() => new Set())
    expect(reads()).toBe(0)
    expect(has(id)).toBe(true)
    tab.dispose()
  })

  test('removes only old clips no chat refers to and no tab holds, once a launch', async () => {
    const { root, clip, sweep, reads, has } = project()
    const orphan = await clip(2 * HOUR)
    const referenced = await clip(2 * HOUR)
    const held = await clip(2 * HOUR)
    const recent = await clip(HOUR / 2)
    const tab = new Recordings(root)
    tab.retain([held])
    await sweep(() => new Set([referenced]))
    expect([orphan, referenced, held, recent].map(has)).toEqual([false, true, true, true])
    const later = await clip(2 * HOUR)
    await sweep(() => new Set())
    expect(reads()).toBe(1)
    expect(has(later)).toBe(true)
    tab.dispose()
  })

  test('keeps a clip taken, referred to or changed while the chats are read', async () => {
    const { root, folder, clip, sweep, has } = project()
    const held = await clip(2 * HOUR)
    const referenced = await clip(2 * HOUR)
    const changed = await clip(2 * HOUR)
    const orphan = await clip(2 * HOUR)
    const tab = new Recordings(root)
    let added = ''
    await sweep(async () => {
      tab.retain([held])
      await utimes(join(folder, changed), new Date(), new Date())
      added = await clip(0)
      return new Set([referenced])
    })
    expect([held, referenced, changed, added, orphan].map(has)).toEqual([
      true,
      true,
      true,
      true,
      false,
    ])
    tab.dispose()
  })

  test('removes nothing when what the chats refer to is not known', async () => {
    const { clip, sweep, reads, has } = project()
    const id = await clip(2 * HOUR)
    await sweep(() => null)
    expect(reads()).toBe(1)
    expect(has(id)).toBe(true)
  })
})
