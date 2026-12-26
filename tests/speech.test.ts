import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { getPriority, tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { MayFetch } from '../src/main/download'
import { execFileSync, spawnProcess } from '../src/main/process'
import type { EarlySpeech } from '../src/main/speech'
import type { SpeechMessage } from '../src/main/speech-worker'
import type { SpeechModelState } from '../src/shared/types'

const dir = await mkdtemp(join(tmpdir(), 'gui-speech-'))
afterAll(() => rm(dir, { recursive: true, force: true }))

mock.module('electron', () => ({
  app: { isPackaged: false, getPath: () => dir, getAppPath: () => dir },
  protocol: { registerSchemesAsPrivileged: () => {}, handle: () => {} },
  nativeImage: { createFromDataURL: () => ({ isEmpty: () => true }) },
}))
const { joinWords, placeWords, quietSpans, sentences, speechPieces, wordsHeard } = await import(
  '../src/main/speech-words'
)
const { hearSpeech, readSpeech } = await import('../src/main/speech-engine')
const { mayFetchModel, SpeechModel, unknownLanguage } = await import('../src/main/speech-model')
const { prepareSpeech, transcribeSpeech } = await import('../src/main/speech')
const { Recordings, systemHearing } = await import('../src/main/recordings')

const RATE = 16_000
type Part = [seconds: number, loudness: number]

/** Sound that's `loudness` loud (0 to 1) for each of `parts`, over a faint background */
function sound(...parts: Part[]): Float32Array {
  const samples = parts.flatMap(([seconds, loudness]) =>
    Array.from({ length: Math.round(seconds * RATE) }, (_, index) =>
      // Even noise, the same every run
      loudness ? loudness * Math.sin(index * 0.9) * Math.sin(index * 0.013) : 0,
    ),
  )
  return Float32Array.from(samples, (sample, index) => sample + 0.0005 * Math.sin(index * 1.7))
}

function wav(samples: Float32Array): Buffer {
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + samples.length * 2, 4)
  header.write('WAVEfmt ', 8)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(RATE, 24)
  header.writeUInt32LE(RATE * 2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(samples.length * 2, 40)
  const data = Buffer.alloc(samples.length * 2)
  samples.forEach((sample, index) => {
    data.writeInt16LE(Math.round(sample * 0x7fff), index * 2)
  })
  return Buffer.concat([header, data])
}

const word = (text: string, start: number, end: number) => ({ text, start, end })
const texts = (words: { text: string }[]) => words.map(({ text }) => text).join(' ')

describe('words', () => {
  test('are made of the pieces the model hears', () => {
    const heard = {
      tokens: [' Mo', 've', ' this', '.', ' <unk>', ' It', '’', 's', ' 1', '6', '.'],
      timestamps: [0.08, 0.16, 0.4, 0.9, 1, 1.2, 1.28, 1.3, 1.6, 1.7, 2],
      durations: [0.08, 0.16, 0.24, 0.3, 0.1, 0.08, 0.02, 0.1, 0.1, 0.2, 0.4],
    }
    expect(wordsHeard(heard, 1000)).toEqual([
      word('Move', 1080, 1320),
      // Its full stop, stamped in the pause after, doesn't make it longer.
      word('this.', 1400, 1640),
      word('It’s', 2200, 2400),
      word('16.', 2600, 2900),
    ])
  })

  const quiet = [
    { start: 0, end: 500 },
    { start: 1500, end: 3000 },
  ]
  test('after a pause start where the sound does', () => {
    // The model stamps the first one 0.3 s early, and those inside a sentence about right.
    const placed = placeWords([word('Move', 200, 700), word('this', 800, 1100)], quiet)
    expect(placed).toEqual([word('Move', 500, 700), word('this', 800, 1100)])
    expect(placeWords([word('here', 2700, 2900)], quiet)).toEqual([word('here', 3000, 3080)])
  })

  test('before a pause end where the sound does', () => {
    expect(placeWords([word('that', 1300, 1900)], quiet)).toEqual([word('that', 1300, 1500)])
    // Stamped after it was said, just into the pause
    expect(placeWords([word('that', 1540, 1700)], quiet)).toEqual([word('that', 1340, 1500)])
  })

  test('never go back in time, nor take none', () => {
    const placed = placeWords([word('a', 2750, 2800), word('b', 2800, 2850)], quiet)
    expect(placed.map(({ start }) => start)).toEqual([3000, 3000])
    for (const { start, end } of placed) expect(end - start).toBeGreaterThanOrEqual(80)
  })

  test('make sentences, ended by their punctuation or a pause', () => {
    const said = sentences([
      word('Move', 0, 300),
      word('this.', 300, 600),
      word('Then', 700, 900),
      word('that', 1000, 1200),
      word('and', 2400, 2600),
    ])
    expect(said.map(({ start, end, text }) => ({ start, end, text }))).toEqual([
      { start: 0, end: 600, text: 'Move this.' },
      { start: 700, end: 1200, text: 'Then that' },
      { start: 2400, end: 2600, text: 'and' },
    ])
    expect(said[0].words).toHaveLength(2)
  })
})

describe('pauses', () => {
  test('are found over background noise, whatever clicks in them', () => {
    const samples = sound([1, 0.3], [0.5, 0], [0.02, 0.3], [0.5, 0], [1, 0.3], [0.1, 0], [1, 0.3])
    const [pause, ...more] = quietSpans(samples)
    expect(more).toEqual([])
    expect(pause.start).toBeWithin(980, 1020)
    expect(pause.end).toBeWithin(2000, 2040)
    const noise = Float32Array.from(samples, (sample, index) => sample + 0.02 * Math.sin(index * 2))
    expect(quietSpans(noise)).toHaveLength(1)
  })

  test('are all there is of a silent clip', () => {
    const silent = new Float32Array(RATE * 2)
    expect(quietSpans(silent)).toEqual([{ start: 0, end: 2000 }])
    expect(speechPieces(silent, quietSpans(silent))).toEqual([])
  })

  test('are where a long clip is cut', () => {
    const talk: Part = [6, 0.3]
    const samples = sound(talk, [1, 0], talk, [1, 0], talk, [30, 0], talk, [1, 0], talk)
    const pieces = speechPieces(samples, quietSpans(samples))
    let until = 0
    for (const { start, end } of pieces) {
      expect(end - start).toBeLessThanOrEqual(20_000)
      expect(start).toBeGreaterThanOrEqual(until)
      until = end
    }
    // Every second of talking is in one, and most of the 30 s nobody says anything in isn't.
    const covered = pieces.reduce((sum, { start, end }) => sum + end - start, 0)
    expect(covered).toBeWithin(33_000, 60_000)
    expect(until).toBe((samples.length / RATE) * 1000)
  })

  test('missing for a minute, the pieces overlap', () => {
    const samples = sound([60, 0.3])
    const pieces = speechPieces(samples, quietSpans(samples))
    expect(pieces.length).toBeGreaterThan(2)
    pieces.forEach(({ start, end }, index) => {
      expect(end - start).toBeLessThanOrEqual(22_000)
      if (index) expect(pieces[index - 1].end - start).toBe(2000)
    })
    expect(pieces.at(-1)?.end).toBe(60_000)
  })
})

describe('two pieces that overlap', () => {
  const first = [word('make', 0, 200), word('this', 300, 500), word('one', 900, 1000)]
  test('join at a word they both heard: none is lost, none said twice', () => {
    const next = [word('is', 380, 500), word('one', 960, 1000), word('bigger', 1200, 1500)]
    expect(texts(joinWords(first, next, 800))).toBe('make this one bigger')
    // Whichever side of the cut each stamped it
    expect(texts(joinWords(first, next, 930))).toBe('make this one bigger')
    expect(texts(joinWords(first, next, 1100))).toBe('make this one bigger')
  })

  test('join at the cut when no word is in both', () => {
    const next = [word('that', 310, 500), word('won', 940, 1000), word('bigger', 1200, 1500)]
    expect(texts(joinWords(first, next, 700))).toBe('make this won bigger')
    expect(texts(joinWords([], next, 700))).toBe('won bigger')
  })
})

/** An engine that hears a word each half second, stamped as the model does */
function standInEngine(loaded: string[] = []) {
  const heard: number[] = []
  return {
    heard,
    createOfflineRecognizer: (config: object) => {
      loaded.push(JSON.stringify(config))
      return {}
    },
    createOfflineStream: () => ({ samples: 0 }),
    acceptWaveformOffline: (stream: object, audio: { samples: Float32Array }) => {
      Object.assign(stream, { samples: audio.samples.length })
      heard.push(audio.samples.length / RATE)
    },
    decodeOfflineStream: () => undefined,
    getOfflineStreamResultAsJson: (stream: object) => {
      const seconds = (stream as { samples: number }).samples / RATE
      const timestamps = Array.from({ length: Math.floor(seconds * 2) }, (_, index) => index / 2)
      return JSON.stringify({
        tokens: timestamps.map((_, index) => ` w${index}`),
        timestamps,
        durations: timestamps.map(() => 0.3),
      })
    },
  }
}

describe('hearing a clip', () => {
  test('gives the model each piece, and times from the clip’s start', async () => {
    const file = join(dir, 'long.wav')
    await writeFile(file, wav(sound([15, 0.3], [2, 0], [10, 0.3])))
    const engine = standInEngine()
    const said = await hearSpeech(engine, 'model', file, 2)
    expect(engine.heard).toHaveLength(2)
    expect(engine.heard[0]).toBeWithin(15.9, 16.1)
    const words = said.flatMap((segment) => segment.words)
    // The second piece starts in the pause: its first word is where the talking is.
    expect(words.find(({ start }) => start > 15_000)?.start).toBeWithin(16_980, 17_020)
    expect(words.at(-1)?.end).toBeWithin(26_000, 27_100)
  })

  test('without a voice in it doesn’t load the model', async () => {
    const file = join(dir, 'silent.wav')
    await writeFile(file, wav(new Float32Array(RATE)))
    const loaded: string[] = []
    expect(await hearSpeech(standInEngine(loaded), 'model', file, 2)).toEqual([])
    expect(loaded).toEqual([])
  })

  test('takes only what Gui records', () => {
    expect(() => readSpeech(Buffer.from('not a recording'))).toThrow('Not a WAV')
    const stereo = wav(sound([0.1, 0.3]))
    stereo.writeUInt16LE(2, 22)
    expect(() => readSpeech(stereo)).toThrow('Not 16 kHz mono')
  })
})

describe('the model’s download', () => {
  const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
  const contents = {
    'tokens.txt': Buffer.from('hello'),
    'encoder.onnx': Buffer.alloc(300_000, 'abcdefg'),
  }
  type Name = keyof typeof contents
  const files = (Object.keys(contents) as Name[]).map((name) => ({
    name,
    bytes: contents[name].length,
    sha256: sha256(contents[name]),
  }))
  const total = files.reduce((sum, { bytes }) => sum + bytes, 0)

  /** Answers in the server's place, unless it returns false: that gives the file, or its range. */
  let serve: ((name: Name, response: ServerResponse) => unknown) | null = null
  const asked: string[] = []
  const server = createServer((request, response) => {
    const name = request.url?.slice(1) as Name
    const { range } = request.headers
    asked.push(range ? `${name} ${range}` : name)
    if (serve && serve(name, response) !== false) return
    const from = Number(range?.match(/^bytes=(\d+)-$/)?.[1] ?? 0)
    const all = contents[name]
    if (from)
      response.writeHead(206, { 'content-range': `bytes ${from}-${all.length - 1}/${all.length}` })
    response.end(all.subarray(from))
  })
  let origin = ''
  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })
  afterAll(() => {
    server.closeAllConnections()
    server.close()
  })

  let folders = 0
  function model(options: Partial<ConstructorParameters<typeof SpeechModel>[0]> = {}) {
    serve = null
    asked.length = 0
    const folder = join(dir, `model-${++folders}`)
    const made = new SpeechModel({
      supported: true,
      folder: () => folder,
      source: origin,
      files,
      mayFetch: (url) => url.origin === origin,
      ask: (url, rest) => fetch(url, { ...rest, redirect: 'manual' }),
      free: async () => 10e9,
      locale: () => 'en-US',
      ...options,
    })
    const states: SpeechModelState[] = []
    made.on('change', () => states.push(made.state))
    return { model: made, folder, states }
  }
  /** A third of the encoder, then the connection is lost */
  const lose = (name: Name, response: ServerResponse) => {
    if (name !== 'encoder.onnx') return false
    response.write(contents[name].subarray(0, 100_000))
    return setTimeout(() => response.destroy(), 50)
  }

  test('puts every file in place, and says how far it is', async () => {
    const { model: speech, folder, states } = model()
    expect(await speech.ready()).toBe(false)
    expect(speech.here).toBe(false)
    expect(speech.state).toMatchObject({ status: 'missing', received: 0, total })
    await speech.download()
    expect(speech.state).toMatchObject({ status: 'ready', received: total, error: null })
    expect(states[0].status).toBe('downloading')
    expect((await readdir(folder)).sort()).toEqual(['encoder.onnx', 'tokens.txt'])
    expect(await readFile(join(folder, 'encoder.onnx'))).toEqual(contents['encoder.onnx'])
    expect(speech.here).toBe(true)
    expect(await speech.ready()).toBe(true)
    // Another start of Gui finds it, and asks for nothing.
    asked.length = 0
    await speech.download()
    expect(asked).toEqual([])
  })

  test('says how far it got when nothing more comes', async () => {
    const { model: speech, states } = model()
    serve = (name, response) => {
      if (name !== 'encoder.onnx') return false
      response.write(contents[name].subarray(0, 100_000))
      return true
    }
    const done = speech.download()
    const got = contents['tokens.txt'].length + 100_000
    for (let tries = 0; tries < 200 && states.at(-1)?.received !== got; tries++) await sleep(10)
    expect(states.at(-1)).toMatchObject({ status: 'downloading', received: got })
    await speech.remove()
    await done
  })

  test('goes on from where it was lost', async () => {
    const { model: speech, folder } = model()
    serve = lose
    await speech.download()
    expect(speech.state.status).toBe('failed')
    expect(speech.state.error).toContain('Check your internet connection')
    const kept = (await readFile(join(folder, 'encoder.onnx.part'))).length
    expect(kept).toBeGreaterThan(0)
    expect(await speech.ready()).toBe(false)
    expect(speech.here).toBe(false)
    serve = null
    asked.length = 0
    await speech.download()
    expect(asked).toEqual([`encoder.onnx bytes=${kept}-`])
    expect(speech.state.status).toBe('ready')
    expect(await readFile(join(folder, 'encoder.onnx'))).toEqual(contents['encoder.onnx'])
  })

  test('starts a file over when the server can’t go on from there', async () => {
    const { model: speech, folder } = model()
    await mkdir(folder, { recursive: true })
    await writeFile(join(folder, 'encoder.onnx.part'), contents['encoder.onnx'].subarray(0, 9000))
    serve = (name, response) => response.end(contents[name])
    await speech.download()
    expect(speech.state).toMatchObject({ status: 'ready', received: total })
    expect(await readFile(join(folder, 'encoder.onnx'))).toEqual(contents['encoder.onnx'])
  })

  test('says when there’s no connection', async () => {
    const { model: speech } = model({
      ask: () => Promise.reject(new Error('net::ERR_INTERNET_DISCONNECTED')),
    })
    await speech.download()
    expect(speech.state).toMatchObject({
      status: 'failed',
      error:
        'Gui couldn’t download the speech model. Check your internet connection, then try again.',
    })
  })

  test('checks there’s room before it asks for anything', async () => {
    const { model: speech } = model({ free: async () => 150e6 })
    await speech.download()
    expect(speech.state).toMatchObject({
      status: 'failed',
      error:
        'There isn’t enough space on your disk for the speech model. It needs 200 MB, and 150 MB is free.',
    })
    expect(asked).toEqual([])
  })

  test('keeps nothing that isn’t the model', async () => {
    const { model: speech, folder } = model()
    serve = (name, response) => response.end(Buffer.alloc(contents[name].length, 'x'))
    await speech.download()
    expect(speech.state.status).toBe('failed')
    expect(speech.state.error).toContain('wasn’t what Gui expected')
    expect(await readdir(folder)).toEqual([])
    // Nor more than it is
    serve = (_name, response) => response.end(Buffer.alloc(1_000_000, 'x'))
    await speech.download()
    expect(speech.state.status).toBe('failed')
    expect(await speech.ready()).toBe(false)
    expect(speech.here).toBe(false)
  })

  test('stops when it’s cancelled, and leaves nothing behind', async () => {
    const { model: speech, folder } = model()
    serve = (name, response) =>
      name === 'encoder.onnx' && response.write(contents[name].subarray(0, 1000))
    const done = speech.download()
    while (!existsSync(join(folder, 'encoder.onnx.part'))) await sleep(5)
    await speech.remove()
    await done
    expect(speech.state).toMatchObject({ status: 'missing', received: 0, error: null })
    expect(existsSync(folder)).toBe(false)
    // And can be had after all.
    serve = null
    await speech.download()
    expect(speech.state.status).toBe('ready')
  })

  test('is asked for only from where it’s kept', async () => {
    const refused = [
      'http://huggingface.co/x',
      'https://huggingface.co.example.com/x',
      'https://hf.co.example.com/x',
      'https://evilhf.co/x',
      'https://huggingface.co:8443/x',
      'https://user:pass@huggingface.co/x',
      'https://127.0.0.1/x',
    ]
    const may = (url: string) => mayFetchModel(new URL(url), null)
    for (const url of refused) expect(may(url), url).toBe(false)
    expect(may('https://huggingface.co/api/resolve-cache/models/x')).toBe(true)
    expect(may('https://us.aws.cdn.hf.co/xet-bridge-us/x')).toBe(true)

    const first: MayFetch = (_url, from) => from === null
    const { model: speech, folder } = model({ mayFetch: first })
    serve = (_name, response) => response.writeHead(302, { location: 'http://127.0.0.1:1/x' }).end()
    await speech.download()
    expect(speech.state.status).toBe('failed')
    expect(asked).toEqual(['tokens.txt'])
    expect(await readdir(folder)).toEqual([])
  })
})

test('languages the model doesn’t know are named', () => {
  for (const known of ['en', 'en-US', 'de-CH', 'uk_UA', 'pt-BR', 'EL'])
    expect(unknownLanguage(known), known).toBeNull()
  expect(unknownLanguage('ja-JP')).toBe('Japanese')
  expect(unknownLanguage('zh-Hans-CN')).toBe('Chinese')
  expect(unknownLanguage('ca')).toBe('Catalan')
})

/** What Electron gives a utility process, over Node's own channel; it keeps what comes early. */
const PORT = join(dir, 'port.cjs')
await writeFile(
  PORT,
  `const come = []
  let next = null
  process.on('message', (data) => (next ? next({ data }) : come.push({ data })))
  process.parentPort = {
    postMessage: (message) => process.send(message),
    once: (_event, listener) => (come.length ? listener(come.shift()) : (next = listener)),
  }`,
)

/** The real worker in a process of its own, as Gui runs it, with native code that's `code` */
async function worker(name: string, code: string) {
  const engine = join(dir, `${name}.cjs`)
  await writeFile(engine, code)
  const running = { started: 0, over: 0, pid: 0 }
  const run = (args: string[], said: (message: SpeechMessage) => void, gone: () => void) => {
    const script = join(import.meta.dirname, '..', 'src', 'main', 'speech-worker.ts')
    const child = spawnProcess(process.execPath, ['--preload', PORT, script, ...args], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    })
    running.started++
    running.pid = child.pid ?? 0
    child.on('message', (message) => said(message as SpeechMessage))
    child.once('close', () => {
      running.over++
      gone()
    })
    return {
      send: (clip: string) => void child.send(clip),
      end: () => void child.kill('SIGKILL'),
    }
  }
  return { running, options: { engine, run, ready: async () => true, model: 'model' } }
}
const engine = (decode: string, load = '') => `module.exports = {
  createOfflineRecognizer: () => { ${load}; return {} },
  createOfflineStream: () => ({}),
  acceptWaveformOffline: () => {},
  decodeOfflineStream: () => { ${decode} },
  getOfflineStreamResultAsJson: () => JSON.stringify({
    tokens: [' Make', ' this', ' bigger', '.'],
    timestamps: [0.24, 0.8, 1.2, 1.9],
    durations: [0.3, 0.2, 0.6, 0.2],
  }),
}`

describe('a clip’s transcript', () => {
  const clip = join(dir, 'clip.wav')
  beforeAll(() => writeFile(clip, wav(sound([0.5, 0], [2, 0.3], [0.5, 0]))))

  const signal = () => new AbortController().signal

  test('is what the model heard, with its times', async () => {
    const { options } = await worker('hears', engine(''))
    const { engine: by, segments } = await transcribeSpeech(clip, signal(), options)
    expect(by).toBe('parakeet')
    expect(segments).toHaveLength(1)
    expect(segments[0].text).toBe('Make this bigger.')
    expect(segments[0].words.map(({ start }) => start)).toEqual([500, 800, 1200])
  })

  test('is heard at the priority Gui has, so a build on every core doesn’t stop it', async () => {
    const priority = join(dir, 'priority')
    const { options } = await worker(
      'busy',
      engine(
        `require('node:fs').writeFileSync(${JSON.stringify(priority)}, String(require('node:os').getPriority()))`,
      ),
    )
    await transcribeSpeech(clip, signal(), options)
    expect(Number(await readFile(priority, 'utf8'))).toBe(getPriority())
  })

  test('fails alone when its native code crashes', async () => {
    const { options } = await worker('crashes', engine('process.kill(process.pid, "SIGKILL")'))
    await expect(transcribeSpeech(clip, signal(), options)).rejects.toThrow(
      'It needs about 2 GB of free memory',
    )
    const { options: next } = await worker('hears-after', engine(''))
    expect((await transcribeSpeech(clip, signal(), next)).segments).toHaveLength(1)
  })

  test('says when a file it needs is gone', async () => {
    const { options, running } = await worker('gone', engine(''))
    const missing = { ...options, engine: join(dir, 'nowhere.cjs') }
    await expect(transcribeSpeech(clip, signal(), missing)).rejects.toThrow(
      'The transcriber is missing from this copy of Gui.',
    )
    const cleared = { ...options, ready: async () => false }
    await expect(transcribeSpeech(clip, signal(), cleared)).rejects.toThrow(
      'The speech model is gone.',
    )
    expect(running.started).toBe(1)
  })

  test('stops at once, and so does one waiting for it', async () => {
    const { options, running } = await worker('hangs', engine('for (;;) {}'))
    const [first, second] = [new AbortController(), new AbortController()]
    const outcome = (run: Promise<unknown>) =>
      run.then(
        () => 'done',
        (error: Error) => error.message,
      )
    const one = outcome(transcribeSpeech(clip, first.signal, options))
    const two = outcome(transcribeSpeech(clip, second.signal, options))
    while (!running.started) await sleep(5)
    second.abort()
    expect(await two).toBe('Transcription stopped.')
    expect(running).toMatchObject({ started: 1, over: 0 })
    first.abort()
    expect(await one).toBe('Transcription stopped.')
    while (!running.over) await sleep(5)
    expect(running.started).toBe(1)
  })

  test('is given up on when it takes too long', async () => {
    const { options, running } = await worker('slow', engine('for (;;) {}'))
    const seconds: number[] = []
    const timeout = (length: number) => {
      seconds.push(length)
      return 200
    }
    await expect(transcribeSpeech(clip, signal(), { ...options, timeout })).rejects.toThrow(
      'took too long',
    )
    expect(seconds[0]).toBeCloseTo(3, 1)
    while (!running.over) await sleep(5)
  })

  // The real model and engine, where someone has them: 670 MB, so never fetched for a test.
  const { GUI_SPEECH_MODEL: model = '', GUI_SPEECH_ENGINE: native = '' } = process.env
  test.skipIf(!model || !native || process.platform !== 'darwin')(
    'is right with the real model',
    async () => {
      const { options } = await worker('unused', '')
      const aiff = join(dir, 'said.aiff')
      const file = join(dir, 'said.wav')
      execFileSync('say', ['-o', aiff, 'Make this bigger. [[slnc 1500]] Then move that here.'])
      execFileSync('afconvert', ['-f', 'WAVE', '-d', 'LEI16@16000', '-c', '1', aiff, file])
      const heard = await transcribeSpeech(file, signal(), { ...options, model, engine: native })
      expect(heard.segments.map(({ text }) => text)).toEqual([
        'Make this bigger.',
        'Then move that here.',
      ])
      const pause = quietSpans(readSpeech(await readFile(file))).find(({ start }) => start > 0)
      const off = heard.segments[1].start - (pause?.end ?? 0)
      expect(Math.abs(off)).toBeLessThan(50)
    },
    60_000,
  )
})

describe('a model loaded while the clip records', () => {
  const clip = join(dir, 'early.wav')
  const spoken = wav(sound([0.5, 0], [2, 0.3], [0.5, 0]))
  beforeAll(() => writeFile(clip, spoken))
  const signal = () => new AbortController().signal
  const ONCE = 'Make this bigger.'
  const GB = 1024 ** 3
  const enough = { here: () => true, free: () => 8 * GB }

  /** A worker whose loads and clips are written down in a file, one letter each */
  async function counted(name: string, { load = '', decode = '' } = {}) {
    const log = join(dir, `${name}.log`)
    await writeFile(log, '')
    const note = (letter: string) =>
      `require('node:fs').appendFileSync(${JSON.stringify(log)}, '${letter}')`
    const made = await worker(name, engine(`${note('H')}; ${decode}`, `${note('L')}; ${load}`))
    return { ...made, did: () => readFile(log, 'utf8') }
  }
  const until = async (done: () => boolean | Promise<boolean>) => {
    while (!(await done())) await sleep(5)
  }
  const textOf = ({ segments }: { segments: { text: string }[] }) =>
    segments.map(({ text }) => text).join(' ')

  test('hears it with the model it has, in the one process', async () => {
    const { options, running, did } = await counted('early')
    const early = prepareSpeech({ ...options, ...enough })
    // Loaded before there's a clip
    await until(async () => (await did()) === 'L')
    expect(running).toMatchObject({ started: 1, over: 0 })
    expect(textOf(await transcribeSpeech(clip, signal(), { ...options, early }))).toBe(ONCE)
    await until(() => running.over === 1)
    expect(running.started).toBe(1)
    expect(await did()).toBe('LH')
  })

  test('hears one that ends before the model is loaded', async () => {
    const { options, running, did } = await counted('early-short', { load: 'Bun.sleepSync(300)' })
    const early = prepareSpeech({ ...options, ...enough })
    expect(textOf(await transcribeSpeech(clip, signal(), { ...options, early }))).toBe(ONCE)
    expect(running.started).toBe(1)
    expect(await did()).toBe('LH')
  })

  test('isn’t loaded early with little memory free, or without the model', async () => {
    const { options, running } = await counted('early-not')
    expect(prepareSpeech({ ...options, ...enough, free: () => 4 * GB - 1 })).toBeNull()
    expect(prepareSpeech({ ...options, ...enough, here: () => false })).toBeNull()
    expect(running.started).toBe(0)
    // As it was before: loaded once the clip is there
    expect(textOf(await transcribeSpeech(clip, signal(), { ...options, early: null }))).toBe(ONCE)
    expect(running.started).toBe(1)
  })

  test('is in memory once, whatever other windows do', async () => {
    const { options, running } = await counted('early-busy', { decode: 'for (;;) {}' })
    const stop = new AbortController()
    const before = transcribeSpeech(clip, stop.signal, options).catch((error: Error) => error)
    // One is being written down.
    expect(prepareSpeech({ ...options, ...enough })).toBeNull()
    await until(() => running.started === 1)
    expect(prepareSpeech({ ...options, ...enough })).toBeNull()
    stop.abort()
    await before
    await until(() => running.over === 1)

    // One is waiting for its clip when another window's clip comes: that one goes first, and
    // the first is still written down.
    const { options: next, running: both } = await counted('early-both')
    const early = prepareSpeech({ ...next, ...enough })
    expect(early).not.toBeNull()
    expect(prepareSpeech({ ...next, ...enough })).toBeNull()
    expect(textOf(await transcribeSpeech(clip, signal(), next))).toBe(ONCE)
    await until(() => both.over === 2)
    expect(textOf(await transcribeSpeech(clip, signal(), { ...next, early }))).toBe(ONCE)
    expect(both.started).toBe(3)
  })

  describe('that comes to nothing: a new one hears the clip', () => {
    const patience = { load: 60_000, react: 60_000, clip: 60_000 }
    /** The first process does as `first` says, and those after it as they should */
    const failing = (name: string, first: { load?: string; decode?: string }) => {
      const mark = JSON.stringify(join(dir, `${name}.first`))
      const once = (code = '') =>
        code && `const fs = require('node:fs'); if (!fs.existsSync(${mark})) { ${code} }`
      const seen = `fs.writeFileSync(${mark}, '')`
      return counted(name, {
        load: once(first.load && `${seen}; ${first.load}`),
        decode: once(first.decode && `${seen}; ${first.decode}`),
      })
    }

    test('when it died while they talked', async () => {
      const { options, running } = await failing('early-dies', { load: 'process.exit(3)' })
      const early = prepareSpeech({ ...options, ...enough, patience })
      await until(() => running.over === 1)
      expect(textOf(await transcribeSpeech(clip, signal(), { ...options, early }))).toBe(ONCE)
      expect(running.started).toBe(2)
    })

    test('when its native code crashes on the clip', async () => {
      const { options, running } = await failing('early-crashes', {
        decode: 'process.kill(process.pid, "SIGKILL")',
      })
      const early = prepareSpeech({ ...options, ...enough, patience })
      expect(textOf(await transcribeSpeech(clip, signal(), { ...options, early }))).toBe(ONCE)
      expect(running.started).toBe(2)
    })

    test('when it couldn’t load the model', async () => {
      const { options, running } = await failing('early-fails', { load: 'throw new Error("no")' })
      const early = prepareSpeech({ ...options, ...enough, patience })
      expect(textOf(await transcribeSpeech(clip, signal(), { ...options, early }))).toBe(ONCE)
      expect(running.started).toBe(2)
    })

    test('when it never gets the model loaded', async () => {
      const { options, running } = await failing('early-hangs', { load: 'for (;;) {}' })
      const quick = { ...patience, load: 200, react: 50 }
      const early = prepareSpeech({ ...options, ...enough, patience: quick })
      // On a busy computer it can take longer to start than it's given here to load the model.
      await until(() => existsSync(join(dir, 'early-hangs.first')))
      expect(textOf(await transcribeSpeech(clip, signal(), { ...options, early }))).toBe(ONCE)
      await until(() => running.over === 2)
      expect(running.started).toBe(2)
    })

    test('when it doesn’t say it has the clip', async () => {
      const { options, running, did } = await counted('early-deaf')
      const run: typeof options.run = (args, said, gone) => {
        const child = options.run(args, said, gone)
        return args.length > 2 ? child : { ...child, send: () => {} }
      }
      const early = prepareSpeech({
        ...options,
        ...enough,
        run,
        patience: { ...patience, react: 100 },
      })
      await until(async () => (await did()) === 'L')
      expect(textOf(await transcribeSpeech(clip, signal(), { ...options, early }))).toBe(ONCE)
      await until(() => running.over === 2)
      expect(running.started).toBe(2)
    })

    test('when there’s no process at all', async () => {
      const { options, running } = await counted('early-none')
      const run = () => {
        throw new Error('no process')
      }
      const early = prepareSpeech({ ...options, ...enough, run })
      expect(early).toBeNull()
      expect(textOf(await transcribeSpeech(clip, signal(), { ...options, early }))).toBe(ONCE)
      expect(running.started).toBe(1)
    })
  })

  test('has as long for the clip as ever, from when they stop', async () => {
    const { options, running, did } = await counted('early-slow', { decode: 'for (;;) {}' })
    const early = prepareSpeech({ ...options, ...enough })
    await until(async () => (await did()) === 'L')
    // They talk for longer than the clip may take.
    await sleep(400)
    const began = performance.now()
    const timeout = () => 300
    await expect(transcribeSpeech(clip, signal(), { ...options, early, timeout })).rejects.toThrow(
      'took too long',
    )
    expect(performance.now() - began).toBeGreaterThan(290)
    await until(() => running.over === 1)
    expect(running.started).toBe(1)
  })

  test('stops at once with its clip', async () => {
    const { options, running, did } = await counted('early-stops', { decode: 'for (;;) {}' })
    const early = prepareSpeech({ ...options, ...enough })
    const stop = new AbortController()
    const heard = transcribeSpeech(clip, stop.signal, { ...options, early })
    await until(async () => (await did()) === 'LH')
    stop.abort()
    await expect(heard).rejects.toThrow('Transcription stopped.')
    await until(() => running.over === 1)
    expect(running.started).toBe(1)
  })

  describe('leaves no process behind', () => {
    const FRAME = Buffer.from('ffd8ffc00011080168028003000000000000000000ffd9', 'hex')
    const VIDEO = Buffer.from('1a45dfa384428281770000000000', 'hex')

    /** A narrated clip under way in a project of its own, its worker with the model loaded */
    async function recording(name: string) {
      const { options, running, did } = await counted(name)
      const patience = { load: 60_000, react: 60_000, clip: 60_000 }
      const passed: (EarlySpeech | null)[] = []
      const recordings = new Recordings(`/projects/${name}`, undefined, {
        prepare: () => prepareSpeech({ ...options, ...enough, patience }),
        hear: (audio, signal, early) => {
          passed.push(early)
          return transcribeSpeech(audio, signal, { ...options, early })
        },
      })
      const id = await recordings.start(true)
      await recordings.frame(id, 0, FRAME)
      await recordings.video(id, VIDEO)
      await until(async () => (await did()) === 'L')
      expect(running).toMatchObject({ started: 1, over: 0 })
      return { recordings, id, running, did, passed }
    }
    /** Its process is gone, without having had a clip, and the next recording gets one. */
    async function over({ running, did }: Awaited<ReturnType<typeof recording>>) {
      await until(() => running.over === 1)
      expect(() => process.kill(running.pid, 0)).toThrow()
      expect(running.started).toBe(1)
      expect(await did()).toBe('L')
      const { options } = await counted('early-next')
      const next = prepareSpeech({ ...options, ...enough })
      expect(next).not.toBeNull()
      next?.end()
    }

    test('of a clip that’s written down', async () => {
      const { recordings, id, running, did, passed } = await recording('ends-finished')
      await recordings.finish(id, 1500, { audio: spoken })
      const [{ narration }] = await recordings.settled([id], 5000)
      expect(narration).toMatchObject({ status: 'done', text: ONCE })
      expect(passed[0]).not.toBeNull()
      await until(() => running.over === 1)
      expect(running.started).toBe(1)
      expect(await did()).toBe('LH')
      recordings.dispose()
    })

    test('when the recording is cancelled or discarded', async () => {
      const it = await recording('ends-discarded')
      await it.recordings.discard(it.id)
      await over(it)
      it.recordings.dispose()
    })

    test('when the project or its window closes', async () => {
      const it = await recording('ends-closed')
      it.recordings.dispose()
      await over(it)
    })

    test('when no sound was recorded', async () => {
      const it = await recording('ends-silent')
      const { narration } = await it.recordings.finish(it.id, 1500, { audio: null })
      expect(narration).toMatchObject({ status: 'failed', error: 'No sound was recorded.' })
      await over(it)
      it.recordings.dispose()
    })

    test('when the clip can’t be saved', async () => {
      const it = await recording('ends-unsaved')
      const audio = new Uint8Array(100)
      await expect(it.recordings.finish(it.id, 1500, { audio })).rejects.toThrow('audio')
      // As main does then (index.ts)
      await it.recordings.discard(it.id)
      await over(it)
      it.recordings.dispose()
    })

    test('when the clip never comes, past the time limit', async () => {
      const { options, running } = await counted('ends-forgotten')
      const patience = { load: 60_000, react: 60_000, clip: 200 }
      const early = prepareSpeech({ ...options, ...enough, patience })
      await until(() => running.over === 1)
      expect(running.started).toBe(1)
      // Should the clip come after all, it's written down.
      expect(textOf(await transcribeSpeech(clip, signal(), { ...options, early }))).toBe(ONCE)
    })

    test('when the project closes as the recording starts', async () => {
      const { options, running } = await counted('ends-starting')
      const recordings = new Recordings('/projects/starting', undefined, {
        prepare: () => prepareSpeech({ ...options, ...enough }),
        hear: () => Promise.reject(new Error('unused')),
      })
      const starting = recordings.start(true)
      recordings.dispose()
      await expect(starting).rejects.toThrow('Project closed.')
      expect(running.started).toBe(0)
    })

    test('and has none for a recording without a voice', async () => {
      const { options, running } = await counted('ends-plain')
      const recordings = new Recordings('/projects/plain', undefined, {
        prepare: () => prepareSpeech({ ...options, ...enough }),
        hear: () => Promise.reject(new Error('unused')),
      })
      const id = await recordings.start(false)
      expect(running.started).toBe(0)
      await recordings.discard(id)
      recordings.dispose()
    })
  })

  test.skipIf(process.platform === 'win32')('is nothing the system’s own transcriber needs', () => {
    expect(systemHearing().prepare()).toBeNull()
  })
})
