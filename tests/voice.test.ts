import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { ListenEnd, ListenEvents, Listener, SpokenRoutes, VoiceDeps } from '../src/main/voice'
import {
  MAX_VOICE_COMMENT_MS,
  MAX_VOICE_OUTPUT_BYTES,
  MAX_VOICE_TEXT_CHARS,
} from '../src/shared/bounded'
import type { NoteFieldMode } from '../src/shared/types'
import {
  Heard,
  type HeardLine,
  HeardLines,
  hintWords,
  isVoiceAction,
  isVoiceCaptureFailure,
  pcm16,
  Resampler,
  readHeardLine,
  VOICE_FIRST_LONGEST_MS,
  VOICE_FIRST_MS,
  VOICE_QUIET_MS,
  VOICE_SAMPLE_RATE,
  VOICE_WAIT_MS,
  type VoiceCapture,
  type VoiceField,
  voiceLevel,
} from '../src/shared/voice'

// Voice mode (src/main/voice.ts, src/shared/voice.ts): reading the transcriber's lines, the
// audio's conversion, a comment's timings, and what the transcriber's exits come to. Stub
// helpers stand in for the transcriber: no microphone, no sound, no speech model.

const root = resolve(import.meta.dirname, '..')
const quitHooks: (() => void)[] = []
mock.module('electron', () => ({
  app: {
    isPackaged: false,
    getAppPath: () => root,
    on: (event: string, run: () => void) => {
      if (event === 'will-quit') quitHooks.push(run)
    },
    once: () => {},
    off: () => {},
    commandLine: { appendSwitch: () => {} },
  },
  systemPreferences: {
    getMediaAccessStatus: () => 'granted',
    askForMediaAccess: async () => true,
  },
}))
const system = process as typeof process & { getSystemVersion?: () => string }
system.getSystemVersion ??= () => '26.0'
const voice = await import('../src/main/voice')
const { listen, MICROPHONE_OFF, VoiceMode, voiceUnavailable } = voice
const { TRANSCRIBER_MISSING, transcriberExitMessage } = await import('../src/main/transcribe')

const encode = (text: string) => new TextEncoder().encode(text)

describe('the transcriber’s lines', () => {
  const read = (chunks: Uint8Array[], limits?: { line: number; total: number }) => {
    const lines: HeardLine[] = []
    const reader = new HeardLines((line) => lines.push(line), limits)
    const kept = chunks.map((chunk) => reader.push(chunk))
    reader.end()
    return { lines, kept }
  }

  test('one JSON object a line, in pieces of any size', () => {
    const text =
      '{"ready":true}\n{"text":"Make this","final":false}\n{"text":"Make this bigger","final":true}'
    const bytes = encode(text)
    const pieces = [bytes.subarray(0, 5), bytes.subarray(5, 30), bytes.subarray(30)]
    expect(read(pieces).lines).toEqual([
      { ready: true },
      { text: 'Make this', final: false },
      { text: 'Make this bigger', final: true },
    ])
  })

  test('a character split between pieces comes whole', () => {
    const bytes = encode('{"text":"café ☕","final":false}\n')
    const at = bytes.indexOf(0xe2) + 1
    expect(read([bytes.subarray(0, at), bytes.subarray(at)]).lines).toEqual([
      { text: 'café ☕', final: false },
    ])
  })

  test('a line that says nothing Gui reads is skipped', () => {
    const lines = read([
      encode(
        'not json\n[]\n{"text":3,"final":true}\n{"text":"ok"}\n\n{"text":"yes","final":false}\n',
      ),
    ]).lines
    expect(lines).toEqual([{ text: 'yes', final: false }])
  })

  test('a line past its cap is skipped up to its end, and the next is read', () => {
    const long = `{"text":"${'a'.repeat(200)}","final":false}\n`
    const { lines } = read(
      [encode(long.slice(0, 50)), encode(`${long.slice(50)}{"ready":true}\n`)],
      {
        line: 100,
        total: 10_000,
      },
    )
    expect(lines).toEqual([{ ready: true }])
  })

  test('past the total cap, it says to stop', () => {
    const line = encode('{"ready":true}\n')
    const { kept } = read([line, line, line], { line: 100, total: line.length * 2 })
    expect(kept).toEqual([true, true, false])
  })

  test('what’s heard is kept to its cap', () => {
    const line = readHeardLine(
      JSON.stringify({ text: 'a'.repeat(MAX_VOICE_TEXT_CHARS + 5), final: true }),
    )
    expect(line && 'text' in line ? line.text.length : 0).toBe(MAX_VOICE_TEXT_CHARS)
  })

  test('the page’s reason a capture failed is one of three', () => {
    expect(isVoiceCaptureFailure({ hold: 2, reason: 'denied' })).toBe(true)
    expect(isVoiceCaptureFailure({ hold: 2, reason: 'nope' })).toBe(false)
    expect(isVoiceCaptureFailure({ hold: 1.5, reason: 'failed' })).toBe(false)
  })
})

describe('what’s heard', () => {
  test('settled words add up, and a guess replaces the last one', () => {
    const heard = new Heard()
    heard.hear('Make', false)
    heard.hear('Make this', false)
    expect([heard.settled, heard.guess, heard.text]).toEqual(['', 'Make this', 'Make this'])
    heard.hear('Make this heading', true)
    expect([heard.settled, heard.guess]).toEqual(['Make this heading', ''])
    heard.hear('Make this heading 24 pixels', false)
    expect([heard.settled, heard.guess]).toEqual(['Make this heading', '24 pixels'])
    heard.hear('Make this heading 24 pixels and bolder.', true)
    expect(heard.text).toBe('Make this heading 24 pixels and bolder.')
  })
})

describe('the audio', () => {
  test('samples from -1 to 1 are 16-bit PCM', () => {
    expect([pcm16(0), pcm16(1), pcm16(-1), pcm16(2), pcm16(-2), pcm16(Number.NaN)]).toEqual([
      0, 32767, -32768, 32767, -32768, 0,
    ])
    expect(pcm16(0.5)).toBe(16384)
  })

  test('48 kHz becomes 16 kHz, each sample the mean of three, across pushes', () => {
    const out: number[] = []
    const resampler = new Resampler(48_000)
    resampler.push(new Float32Array([0.3, 0.3, 0.3, 0.6]), (sample) => out.push(sample))
    resampler.push(new Float32Array([0.6, 0.6, -0.9, -0.9, -0.9]), (sample) => out.push(sample))
    expect(out).toEqual([pcm16(0.3), pcm16(0.6), pcm16(-0.9)])
  })

  test('44.1 kHz gives 16,000 samples a second, carried from one push to the next', () => {
    let count = 0
    const resampler = new Resampler(44_100)
    for (let push = 0; push < 441; push++)
      resampler.push(new Float32Array(100).fill(0.25), () => count++)
    expect(Math.abs(count - VOICE_SAMPLE_RATE)).toBeLessThanOrEqual(1)
  })

  test('16 kHz stays as it is', () => {
    const out: number[] = []
    new Resampler(16_000).push(new Float32Array([0.1, -0.2, 0.3]), (sample) => out.push(sample))
    expect(out).toEqual([pcm16(0.1), pcm16(-0.2), pcm16(0.3)])
  })

  test('silence has no level, and loud speech a full one', () => {
    expect(voiceLevel(new Int16Array(1600))).toBe(0)
    expect(voiceLevel(new Int16Array(1600).fill(16_000))).toBe(1)
    const quiet = voiceLevel(new Int16Array(1600).fill(200))
    expect(quiet).toBeGreaterThan(0)
    expect(quiet).toBeLessThan(0.5)
  })
})

/** Timers that run only when the test moves the clock on */
class Clock {
  now = 0
  private timers: { at: number; run: () => void }[] = []

  later = (ms: number, run: () => void) => {
    const timer = { at: this.now + ms, run }
    this.timers.push(timer)
    return () => {
      this.timers = this.timers.filter((each) => each !== timer)
    }
  }

  advance(ms: number) {
    const end = this.now + ms
    for (;;) {
      const next = this.timers.filter((timer) => timer.at <= end).sort((a, b) => a.at - b.at)[0]
      if (!next) break
      this.timers = this.timers.filter((timer) => timer !== next)
      this.now = next.at
      next.run()
    }
    this.now = end
  }
}

class StubListener implements Listener {
  written = 0
  finished = false
  cancelled = false
  constructor(
    readonly events: ListenEvents,
    readonly hints: readonly string[],
  ) {}
  write(pcm: Uint8Array) {
    this.written += pcm.byteLength
  }
  finish() {
    this.finished = true
  }
  cancel() {
    this.cancelled = true
  }
  heard(text: string, final = false) {
    this.events.heard(text, final)
  }
  end(end: ListenEnd = { kind: 'done' }) {
    this.events.ended(end)
  }
}

/** A tab's Voice mode with stand-ins for the microphone, the transcriber and the chat */
function setUp(
  options: {
    allowed?: boolean
    unavailable?: string | null
    accepts?: boolean
    /** Where the words go, in place of taking them or not (`accepts`) */
    send?: (text: string) => boolean
  } = {},
) {
  const clock = new Clock()
  const listeners: StubListener[] = []
  const shown: (VoiceField | null)[] = []
  const captures: VoiceCapture[] = []
  const sent: string[] = []
  const state = { current: true, accepts: options.accepts ?? true, prepares: 0 }
  let prepared: (ready: boolean) => void = () => {}
  const deps: VoiceDeps = {
    listen: (events, hints) => {
      const listener = new StubListener(events, hints)
      listeners.push(listener)
      return listener
    },
    microphone: async () => options.allowed ?? true,
    prepare: () =>
      new Promise<boolean>((resolve) => {
        state.prepares++
        prepared = resolve
      }),
    unavailable: () => options.unavailable ?? null,
    later: clock.later,
  }
  const mode = new VoiceMode(
    {
      opening: () => () => state.current,
      show: (field) => shown.push(field),
      capture: (capture) => captures.push(capture),
      send: (text) => {
        sent.push(text)
        return options.send ? options.send(text) : state.accepts
      },
    },
    deps,
  )
  const last = () => {
    const listener = listeners.at(-1)
    if (!listener) throw new Error('Nothing is listening')
    return listener
  }
  /** A pick: the microphone is asked for, then the transcriber starts and is ready. */
  const pick = async (hints: string[] = []) => {
    mode.begin(hints)
    await Promise.resolve()
    await Promise.resolve()
  }
  return {
    clock,
    mode,
    listeners,
    shown,
    captures,
    sent,
    state,
    last,
    pick,
    field: () => shown.at(-1),
    prepared: (ready: boolean) => prepared(ready),
  }
}

describe('the words to expect', () => {
  test('are short runs of the words the page shows, each once, at most eight', () => {
    expect(hintWords(['Pocket Radio', '  Buy   now ', 'Pocket Radio', ''])).toEqual([
      'Pocket Radio',
      'Buy now',
    ])
    expect(hintWords(['x'.repeat(61), 'Fits'])).toEqual(['Fits'])
    expect(hintWords(Array.from({ length: 12 }, (_, i) => `Word ${i}`))).toHaveLength(8)
  })

  test('come from the page, so anything else is nothing', () => {
    expect(hintWords('Pocket Radio')).toEqual([])
    expect(hintWords(null)).toEqual([])
    expect(hintWords([1, { text: 'x' }, ['y'], 'Kept'])).toEqual(['Kept'])
  })

  test('the overlay says only send or hold', () => {
    expect(isVoiceAction('send')).toBe(true)
    expect(isVoiceAction('hold')).toBe(true)
    expect(isVoiceAction('cancel')).toBe(false)
    expect(isVoiceAction({ action: 'send' })).toBe(false)
  })
})

describe('a comment said aloud', () => {
  test('the microphone opens at the pick, and the words show as they come', async () => {
    const v = setUp()
    await v.pick(['Pocket Radio'])
    expect(v.last().hints).toEqual(['Pocket Radio'])
    expect(v.captures).toEqual([{ hold: expect.any(Number), listen: true }])
    const { hold } = v.captures[0] as VoiceCapture
    expect(v.mode.audio(hold, new Uint8Array(3200))).toBe(true)
    expect(v.mode.audio(hold + 1, new Uint8Array(3200))).toBe(false)
    expect(v.last().written).toBe(3200)
    v.last().events.ready()
    v.last().heard('Make this')
    expect(v.field()).toEqual({ state: 'listening', settled: '', guess: 'Make this', level: 0 })
  })

  test('2 s without new words closes the microphone, and it goes 1.5 s later', async () => {
    const v = setUp()
    await v.pick()
    const listener = v.last()
    listener.events.ready()
    listener.heard('Make this heading')
    v.clock.advance(VOICE_QUIET_MS - 100)
    listener.heard('Make this heading bigger')
    v.clock.advance(VOICE_QUIET_MS - 100)
    expect(listener.finished).toBe(false)
    v.clock.advance(100)
    expect(listener.finished).toBe(true)
    expect(v.captures.at(-1)?.listen).toBe(false)
    // The last words settle while it waits.
    listener.heard('Make this heading bigger.', true)
    listener.end()
    expect(v.field()).toEqual({ state: 'sending', text: 'Make this heading bigger.' })
    v.clock.advance(VOICE_WAIT_MS - 1)
    expect(v.sent).toEqual([])
    v.clock.advance(1)
    expect(v.sent).toEqual(['Make this heading bigger.'])
    expect(v.field()).toBeNull()
    expect(v.mode.busy).toBe(false)
  })

  test('words still coming when the wait is over go once they’re in', async () => {
    const v = setUp()
    await v.pick()
    v.last().events.ready()
    v.last().heard('Bolder')
    v.clock.advance(VOICE_QUIET_MS + VOICE_WAIT_MS)
    expect(v.sent).toEqual([])
    v.last().heard('Bolder, please.', true)
    v.last().end()
    expect(v.sent).toEqual(['Bolder, please.'])
  })

  test('nothing heard in the first 4 s: the field closes quietly', async () => {
    const v = setUp()
    await v.pick()
    v.last().events.ready()
    v.clock.advance(VOICE_FIRST_MS - 1)
    expect(v.last().cancelled).toBe(false)
    v.clock.advance(1)
    expect(v.last().cancelled).toBe(true)
    expect(v.captures.at(-1)?.listen).toBe(false)
    expect(v.field()).toEqual({ state: 'closed' })
    expect(v.sent).toEqual([])
  })

  test('the first 4 s count from when the transcriber hears', async () => {
    const v = setUp()
    await v.pick()
    v.clock.advance(VOICE_FIRST_MS * 2)
    expect(v.last().cancelled).toBe(false)
    v.last().events.ready()
    v.clock.advance(VOICE_FIRST_MS)
    expect(v.last().cancelled).toBe(true)
  })

  /** A tenth of a second as loud as `level` (0 to 1) */
  const sound = (level: number) => {
    const samples = new Int16Array(1600).fill(level && 32768 * 10 ** (level * 2 - 2.5))
    return new Uint8Array(samples.buffer)
  }
  /** `ms` of sound, its loudness as `level` says for each tenth of a second */
  function sounds(v: ReturnType<typeof setUp>, ms: number, level: (tenth: number) => number) {
    const hold = v.captures[0]?.hold ?? -1
    for (let tenth = 0; tenth < ms / 100; tenth++) {
      v.mode.audio(hold, sound(level(tenth)))
      v.clock.advance(100)
    }
  }
  // As `say` was measured to: a syllable, then softer.
  const talk = (tenth: number) => [0.8, 0.7, 0.55, 0.5][tenth % 4] ?? 0

  test('someone still talking is listened to until a slow computer has their first words', async () => {
    const v = setUp()
    await v.pick()
    v.last().events.ready()
    sounds(v, 7000, talk)
    expect(v.field()).toMatchObject({ state: 'listening', settled: '', guess: '' })
    v.last().heard('Make this heading bigger')
    sounds(v, 1000, talk)
    v.last().heard('Make this heading bigger and bolder')
    expect(v.last().cancelled).toBe(false)
    v.clock.advance(VOICE_QUIET_MS)
    v.last().end()
    v.clock.advance(VOICE_WAIT_MS)
    expect(v.sent).toEqual(['Make this heading bigger and bolder'])
  })

  test('one word, then quiet, is waited for 4 s more', async () => {
    const v = setUp()
    await v.pick()
    v.last().events.ready()
    sounds(v, 500, (tenth) => (tenth > 0 && tenth < 4 ? 0.7 : 0))
    v.clock.advance(2 * VOICE_FIRST_MS - 501)
    expect(v.last().cancelled).toBe(false)
    v.clock.advance(1)
    expect(v.field()).toEqual({ state: 'closed' })
  })

  test('talk without a word of it for 12 s closes the field, and nothing is sent', async () => {
    const v = setUp()
    await v.pick()
    v.last().events.ready()
    sounds(v, VOICE_FIRST_LONGEST_MS - 100, talk)
    expect(v.last().cancelled).toBe(false)
    sounds(v, 100, talk)
    expect(v.last().cancelled).toBe(true)
    expect(v.captures.at(-1)?.listen).toBe(false)
    expect(v.field()).toEqual({ state: 'closed' })
    expect(v.sent).toEqual([])
  })

  test('a steady noise isn’t talk, however loud', async () => {
    for (const loud of [0.3, 0.6, 0.95]) {
      const v = setUp()
      await v.pick()
      v.last().events.ready()
      // Its beginning is a sound like any other, so it's 8 s at most.
      sounds(v, 2 * VOICE_FIRST_MS, (tenth) => loud + (tenth % 3) * 0.05)
      expect(v.last().cancelled).toBe(true)
      expect(v.field()).toEqual({ state: 'closed' })
    }
  })

  test('once there are words, sound without new ones doesn’t hold them back', async () => {
    const v = setUp()
    await v.pick()
    v.last().events.ready()
    sounds(v, 1000, talk)
    v.last().heard('Bolder')
    sounds(v, VOICE_QUIET_MS, talk)
    expect(v.last().finished).toBe(true)
  })

  test('at 120 s it stops as if they had gone quiet', async () => {
    const v = setUp()
    await v.pick()
    const listener = v.last()
    listener.events.ready()
    for (let at = 0; at < MAX_VOICE_COMMENT_MS; at += 1000) {
      listener.heard(`word ${at}`)
      v.clock.advance(1000)
    }
    expect(listener.finished).toBe(true)
    listener.end()
    v.clock.advance(VOICE_WAIT_MS)
    expect(v.sent).toHaveLength(1)
  })

  test('Return sends at once, with what’s been heard', async () => {
    const v = setUp()
    await v.pick()
    v.last().events.ready()
    v.last().heard('Make it blue', true)
    v.last().heard('Make it blue and round')
    expect(v.mode.sendNow()).toBe(true)
    expect(v.sent).toEqual(['Make it blue and round'])
    expect(v.last().cancelled).toBe(true)
    expect(v.captures.at(-1)?.listen).toBe(false)
  })

  test('a click in the field holds the words to fix, and sends nothing', async () => {
    const v = setUp()
    await v.pick()
    v.last().events.ready()
    v.last().heard('Make it read', true)
    expect(v.mode.hold()).toBe('Make it read')
    expect(v.field()).toEqual({ state: 'held', text: 'Make it read' })
    expect(v.last().cancelled).toBe(true)
    expect(v.captures.at(-1)?.listen).toBe(false)
    v.clock.advance(60_000)
    expect(v.sent).toEqual([])
    expect(v.mode.held).toBe('Make it read')
    // Return in the field sent them, as said aloud, and the field closed with its pick.
    v.mode.cancel()
    expect(v.mode.busy).toBe(false)
    expect(v.sent).toEqual([])
  })

  test('a click in the field during the wait holds the words too', async () => {
    const v = setUp()
    await v.pick()
    v.last().events.ready()
    v.last().heard('Red', true)
    v.clock.advance(VOICE_QUIET_MS)
    v.last().end()
    expect(v.mode.hold()).toBe('Red')
    v.clock.advance(VOICE_WAIT_MS)
    expect(v.sent).toEqual([])
  })

  test('a click in the field before any words leaves it open for typing', async () => {
    const v = setUp()
    await v.pick()
    v.last().events.ready()
    expect(v.mode.hold()).toBeNull()
    expect(v.field()).toBeNull()
    expect(v.last().cancelled).toBe(true)
    expect(v.captures.at(-1)?.listen).toBe(false)
    expect(v.mode.busy).toBe(false)
  })

  test('a transcriber done with nothing heard closes the field quietly', async () => {
    const v = setUp()
    await v.pick()
    v.last().events.ready()
    v.last().end()
    expect(v.field()).toEqual({ state: 'closed' })
    expect(v.captures.at(-1)?.listen).toBe(false)
    expect(v.mode.busy).toBe(false)
  })

  test('Esc throws the words away; again, with nothing said, it’s Voice mode’s', async () => {
    const v = setUp()
    await v.pick()
    v.last().events.ready()
    v.last().heard('Never mind')
    expect(v.mode.cancel()).toBe(true)
    expect(v.field()).toEqual({ state: 'closed' })
    expect(v.last().cancelled).toBe(true)
    v.clock.advance(10_000)
    expect(v.sent).toEqual([])
    expect(v.mode.cancel()).toBe(false)
  })

  test('a click on the next thing sends the comment at once, and its pick starts another', async () => {
    const v = setUp()
    await v.pick()
    const first = v.last()
    first.events.ready()
    first.heard('Make this red')
    // The click: the overlay sends what's being said, before the next pick joins the picks.
    expect(v.mode.sendNow()).toBe(true)
    expect(v.sent).toEqual(['Make this red'])
    expect(first.cancelled).toBe(true)
    await v.pick()
    expect(v.listeners).toHaveLength(2)
    expect(v.sent).toEqual(['Make this red'])
    const holds = v.captures.filter((capture) => capture.listen).map((capture) => capture.hold)
    expect(new Set(holds).size).toBe(2)
  })

  test('a pick drops what was left of the last comment, and never sends it with itself', async () => {
    const v = setUp()
    await v.pick()
    const first = v.last()
    first.events.ready()
    first.heard('Left over')
    await v.pick()
    expect(v.sent).toEqual([])
    expect(first.cancelled).toBe(true)
    expect(v.mode.busy).toBe(true)
  })

  test('Voice mode turned off, Design mode on: words already said go; words being said don’t', async () => {
    const waiting = setUp()
    await waiting.pick()
    waiting.last().events.ready()
    waiting.last().heard('Done', true)
    waiting.clock.advance(VOICE_QUIET_MS)
    waiting.mode.end({ sendFinished: true })
    expect(waiting.sent).toEqual(['Done'])
    expect(waiting.mode.busy).toBe(false)

    const saying = setUp()
    await saying.pick()
    saying.last().events.ready()
    saying.last().heard('Halfway')
    saying.mode.end({ sendFinished: true })
    expect(saying.sent).toEqual([])
    expect(saying.last().cancelled).toBe(true)
    expect(saying.captures.at(-1)?.listen).toBe(false)
    // The field is for typing again.
    expect(saying.field()).toBeNull()
  })

  test('Design mode ending: even words already said are dropped, as the chat takes none then', async () => {
    const v = setUp()
    await v.pick()
    v.last().events.ready()
    v.last().heard('Done', true)
    v.clock.advance(VOICE_QUIET_MS)
    v.last().end()
    expect(v.field()).toEqual({ state: 'sending', text: 'Done' })
    v.mode.end({ sendFinished: false })
    v.clock.advance(VOICE_WAIT_MS)
    expect(v.sent).toEqual([])
    expect(v.mode.busy).toBe(false)
    expect(v.field()).toBeNull()
  })

  test('words the chat doesn’t take stay in the field', async () => {
    const v = setUp({ accepts: false })
    await v.pick()
    v.last().events.ready()
    v.last().heard('Try again', true)
    v.mode.sendNow()
    expect(v.field()).toEqual({ state: 'held', text: 'Try again' })
  })

  test('the tab’s project closing first: the words go nowhere', async () => {
    const v = setUp()
    await v.pick()
    v.last().events.ready()
    v.last().heard('Too late', true)
    v.state.current = false
    v.last().heard('Too late now', true)
    v.clock.advance(VOICE_QUIET_MS + VOICE_WAIT_MS)
    expect(v.sent).toEqual([])
    expect(v.last().cancelled).toBe(true)
    expect(v.captures.at(-1)?.listen).toBe(false)
  })

  test('the tab closing stops it all, and nothing goes', async () => {
    const v = setUp()
    await v.pick()
    v.last().events.ready()
    v.last().heard('Bye', true)
    v.clock.advance(VOICE_QUIET_MS)
    v.mode.dispose()
    v.clock.advance(VOICE_WAIT_MS)
    expect(v.sent).toEqual([])
    expect(v.last().cancelled).toBe(true)
  })
})

describe('where the words go', () => {
  /** A field for `mode`: the words go where Return would send typed ones (`sendSpoken`). */
  const fieldFor = (mode: NoteFieldMode, took = { chat: true, pick: true }) => {
    const went: string[] = []
    const routes: SpokenRoutes = {
      mode,
      comment: (text) => {
        went.push(`chat: ${text}`)
        return took.chat
      },
      note: (text) => {
        went.push(`note: ${text}`)
        return took.pick
      },
      submit: () => {
        went.push('to the agent')
      },
    }
    return { went, send: (text: string) => voice.sendSpoken(text, routes) }
  }

  test('a comment: into the chat, said aloud', () => {
    const { went, send } = fieldFor('comment')
    expect(send('Make it red')).toBe(true)
    expect(went).toEqual(['chat: Make it red'])
  })

  test('an outside agent waiting: the pick’s note, then to the agent, and never the chat', () => {
    const { went, send } = fieldFor('feedback')
    expect(send('Make it red')).toBe(true)
    expect(went).toEqual(['note: Make it red', 'to the agent'])
  })

  test('a note, as Return saves one: onto the pick, and nothing goes', () => {
    const { went, send } = fieldFor('note')
    expect(send('Make it red')).toBe(true)
    expect(went).toEqual(['note: Make it red'])
  })

  test('nothing took them: false, so they stay in the field, and nothing more goes', () => {
    expect(fieldFor('comment', { chat: false, pick: true }).send('Make it red')).toBe(false)
    const gone = fieldFor('feedback', { chat: true, pick: false })
    expect(gone.send('Make it red')).toBe(false)
    expect(gone.went).toEqual(['note: Make it red'])
  })

  test('for an outside agent the comment listens, waits and holds as ever, then goes as the note', async () => {
    const { went, send } = fieldFor('feedback')
    const v = setUp({ send })
    await v.pick()
    const listener = v.last()
    listener.events.ready()
    listener.heard('Make it red')
    v.clock.advance(VOICE_QUIET_MS)
    listener.heard('Make it red.', true)
    listener.end()
    expect(v.field()).toEqual({ state: 'sending', text: 'Make it red.' })
    v.clock.advance(VOICE_WAIT_MS)
    expect(went).toEqual(['note: Make it red.', 'to the agent'])

    // Held to fix, nothing goes: Return in the field sends them, as it does typed words.
    await v.pick()
    v.last().events.ready()
    v.last().heard('Make it blue')
    v.mode.hold()
    expect(v.field()).toEqual({ state: 'held', text: 'Make it blue' })
    v.clock.advance(VOICE_QUIET_MS + VOICE_WAIT_MS)
    expect(went).toHaveLength(2)
  })
})

describe('when it can’t hear', () => {
  test('the microphone off for Gui: the field says so, in Record with Voice’s words', async () => {
    const v = setUp({ allowed: false })
    await v.pick()
    expect(v.listeners).toHaveLength(0)
    expect(v.captures).toEqual([])
    expect(v.field()).toEqual({ state: 'note', message: MICROPHONE_OFF })
    expect(MICROPHONE_OFF).toStartWith('Gui can’t use the microphone.')
  })

  test('the page refused the microphone: the same words', async () => {
    const v = setUp()
    await v.pick()
    const { hold } = v.captures[0] as VoiceCapture
    v.mode.captureFailed(hold, 'denied')
    expect(v.field()).toEqual({ state: 'note', message: MICROPHONE_OFF })
    expect(v.last().cancelled).toBe(true)
  })

  test('this computer can’t hear: the note gives the reason, and nothing starts', async () => {
    const v = setUp({ unavailable: 'Transcripts need macOS 26 or later.' })
    await v.pick()
    expect(v.listeners).toHaveLength(0)
    expect(v.field()).toEqual({ state: 'note', message: 'Transcripts need macOS 26 or later.' })
  })

  test('the speech model missing: it’s fetched, and the field says so until it’s here', async () => {
    const v = setUp()
    await v.pick()
    v.last().end({ kind: 'model' })
    expect(v.captures.at(-1)?.listen).toBe(false)
    expect(v.field()).toEqual({
      state: 'note',
      message: expect.stringMatching(/^Getting the speech model/),
    })
    v.prepared(true)
    await Promise.resolve()
    expect(v.field()).toEqual({
      state: 'note',
      message: 'The speech model is ready. Click an element or drag an area to talk.',
    })
  })

  /** A pick whose transcriber finds no model, and how getting it went, if Gui got it */
  async function withoutModel(v: ReturnType<typeof setUp>, got: boolean) {
    await v.pick()
    v.last().end({ kind: 'model' })
    v.prepared(got)
    await Promise.resolve()
    const field = v.field()
    return field?.state === 'note' ? field.message : null
  }
  const READY = /^The speech model is ready/
  const STUCK =
    'macOS still says the speech model isn’t ready. Quit and reopen Gui, then try again.'

  test('the model still missing after it was ready: every pick says what to do, not ready again', async () => {
    const v = setUp()
    expect(await withoutModel(v, true)).toMatch(READY)
    expect(await withoutModel(v, true)).toBe(STUCK)
    expect(await withoutModel(v, true)).toBe(STUCK)
    expect(v.state.prepares).toBe(1)
  })

  test('once it has listened, a model that goes missing is fetched again', async () => {
    const v = setUp()
    expect(await withoutModel(v, true)).toMatch(READY)
    await v.pick()
    v.last().events.ready()
    expect(await withoutModel(v, true)).toMatch(READY)
    expect(v.state.prepares).toBe(2)
  })

  test('a model that couldn’t be fetched is tried again at the next pick', async () => {
    const v = setUp()
    expect(await withoutModel(v, false)).toMatch(/^Gui couldn’t get the speech model/)
    expect(await withoutModel(v, true)).toMatch(READY)
    expect(v.state.prepares).toBe(2)
  })

  test('the transcriber failing keeps what it heard in the field', async () => {
    const v = setUp()
    await v.pick()
    v.last().events.ready()
    v.last().heard('Half of it', true)
    v.last().end({ kind: 'failed' })
    expect(v.field()).toEqual({ state: 'held', text: 'Half of it' })
  })
})

const dir = await mkdtemp(join(tmpdir(), 'gui-voice-'))
afterAll(() => rm(dir, { recursive: true, force: true }))

// These integration tests launch executable POSIX shell stubs directly.
describe.skipIf(process.platform === 'win32')('the transcriber', () => {
  async function helper(name: string, script: string) {
    const file = join(dir, name)
    await writeFile(file, `#!/bin/sh\n${script}\n`)
    await chmod(file, 0o755)
    return file
  }

  /** Runs the stub `file` for a comment: writes `audio` bytes, then ends the audio (or cancels) */
  function run(file: string, options: { audio?: number; hints?: string[]; cancel?: boolean } = {}) {
    return new Promise<{ lines: unknown[]; end: ListenEnd | null }>((resolve) => {
      const lines: unknown[] = []
      const listener = listen(
        {
          ready: () => lines.push('ready'),
          heard: (text, final) => lines.push({ text, final }),
          ended: (end) => resolve({ lines, end }),
        },
        options.hints ?? [],
        file,
      )
      if (options.audio) listener.write(new Uint8Array(options.audio))
      if (options.cancel) {
        listener.cancel()
        setTimeout(() => resolve({ lines, end: null }), 300)
      } else listener.finish()
    })
  }

  beforeEach(() => {
    delete process.env.GUI_E2E_BACKGROUND
  })

  test('hears the audio on stdin, and its lines come as it says them', async () => {
    const file = await helper(
      'count',
      `echo '{"ready":true}'
for hint in "$@"; do echo "{\\"text\\":\\"$hint\\",\\"final\\":false}"; done
bytes=$(wc -c | tr -d ' ')
echo "{\\"text\\":\\"$bytes bytes\\",\\"final\\":true}"`,
    )
    const { lines, end } = await run(file, {
      audio: 3200,
      hints: ['Pocket Radio', '--locale', ' -x'],
    })
    expect(end).toEqual({ kind: 'done' })
    expect(lines).toEqual([
      'ready',
      { text: '--listen', final: false },
      { text: '--hint', final: false },
      { text: 'Pocket Radio', final: false },
      { text: '3200 bytes', final: true },
    ])
  })

  test('exit 5 is the speech model missing', async () => {
    expect((await run(await helper('model', 'exit 5'))).end).toEqual({ kind: 'model' })
  })

  test('exits 3 and 4 say why, in the transcriber’s words, from then on', async () => {
    const changed: string[] = []
    const stop = voice.onVoiceAvailability(() => changed.push('changed'))
    const three = await run(await helper('three', 'exit 3'))
    expect(three.end).toEqual({ kind: 'unavailable', reason: transcriberExitMessage(3) ?? '' })
    const four = await run(await helper('four', 'exit 4'))
    expect(four.end).toEqual({ kind: 'unavailable', reason: transcriberExitMessage(4) ?? '' })
    expect(changed).toEqual(['changed', 'changed'])
    stop()
    expect(transcriberExitMessage(3)).toContain('Speech transcription is unavailable on')
    expect(transcriberExitMessage(4)).toContain('language yet')
    expect(transcriberExitMessage(1)).toBeNull()
  })

  test('any other exit failed', async () => {
    expect((await run(await helper('fail', 'echo oops >&2; exit 1'))).end).toEqual({
      kind: 'failed',
    })
  })

  test('a transcriber that isn’t there is missing from this copy of Gui', async () => {
    expect((await run(join(dir, 'nowhere'))).end).toEqual({
      kind: 'unavailable',
      reason: TRANSCRIBER_MISSING,
    })
  })

  test('saying too much stops it', async () => {
    const file = await helper(
      'flood',
      `head -c ${MAX_VOICE_OUTPUT_BYTES + 4096} /dev/zero | tr '\\0' 'a'`,
    )
    expect((await run(file)).end).toEqual({ kind: 'failed' })
  })

  test('cancelled, nothing more comes from it', async () => {
    const file = await helper('slow', `echo '{"ready":true}'; exec sleep 5`)
    const { end } = await run(file, { cancel: true })
    expect(end).toBeNull()
  })

  test('none outlives Gui', async () => {
    const file = await helper('stay', 'exec sleep 30')
    const ended = new Promise<ListenEnd>((resolve) => {
      listen({ ready: () => {}, heard: () => {}, ended: resolve }, [], file)
    })
    await new Promise((settled) => setTimeout(settled, 100))
    for (const hook of quitHooks) hook()
    expect(await ended).toEqual({ kind: 'failed' })
  })
})

describe('under the e2e tests', () => {
  afterAll(() => {
    delete process.env.GUI_E2E_BACKGROUND
    delete process.env.GUI_E2E_VOICE_HELPER
    delete process.env.GUI_E2E_VOICE_AUDIO
  })

  test('Voice mode is off without both test doors, so the tests never hear the microphone', () => {
    process.env.GUI_E2E_BACKGROUND = '1'
    delete process.env.GUI_E2E_VOICE_HELPER
    process.env.GUI_E2E_VOICE_AUDIO = '/tmp/voice.wav'
    expect(voiceUnavailable()).not.toBeNull()
    process.env.GUI_E2E_VOICE_HELPER = '/tmp/stub'
    delete process.env.GUI_E2E_VOICE_AUDIO
    expect(voiceUnavailable()).not.toBeNull()
    process.env.GUI_E2E_VOICE_AUDIO = '/tmp/voice.wav'
    expect(voice.voiceHelper()).toBe('/tmp/stub')
  })
})
