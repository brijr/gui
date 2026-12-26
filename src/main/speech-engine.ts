import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  type Heard,
  joinWords,
  placeWords,
  quietSpans,
  SPEECH_RATE,
  sampleAt,
  sentences,
  speechPieces,
  wordsHeard,
} from './speech-words'
import type { TranscriptSegment, TranscriptWord } from './transcribe'

/** What Gui calls of sherpa-onnx's native code (npm's sherpa-onnx-node wraps the same functions). */
export interface SpeechEngine {
  createOfflineRecognizer(config: object): object
  createOfflineStream(recognizer: object): object
  acceptWaveformOffline(
    stream: object,
    audio: { sampleRate: number; samples: Float32Array },
  ): unknown
  decodeOfflineStream(recognizer: object, stream: object): unknown
  getOfflineStreamResultAsJson(stream: object): string
}

/** The samples of a 16 kHz mono 16-bit WAV, as Gui records one. */
export function readSpeech(wav: Buffer): Float32Array {
  const text = (at: number) => wav.toString('latin1', at, at + 4)
  if (text(0) !== 'RIFF' || text(8) !== 'WAVE') throw new Error('Not a WAV')
  for (let at = 12; at + 8 <= wav.length; ) {
    const size = wav.readUInt32LE(at + 4)
    const start = at + 8
    if (text(at) === 'fmt ') {
      const [format, channels, bits] = [0, 2, 14].map((field) => wav.readUInt16LE(start + field))
      const rate = wav.readUInt32LE(start + 4)
      if (format !== 1 || channels !== 1 || bits !== 16 || rate !== SPEECH_RATE)
        throw new Error('Not 16 kHz mono 16-bit audio')
    } else if (text(at) === 'data') {
      const samples = new Float32Array(Math.floor(Math.min(size, wav.length - start) / 2))
      for (let index = 0; index < samples.length; index++)
        samples[index] = wav.readInt16LE(start + index * 2) / 0x8000
      return samples
    }
    at = start + size + (size % 2)
  }
  throw new Error('No sound in the WAV')
}

/** NVIDIA's Parakeet from the folder `model`, loaded */
function loadModel(engine: SpeechEngine, model: string, numThreads: number) {
  return engine.createOfflineRecognizer({
    featConfig: { sampleRate: SPEECH_RATE, featureDim: 80 },
    modelConfig: {
      transducer: {
        encoder: join(model, 'encoder.int8.onnx'),
        decoder: join(model, 'decoder.int8.onnx'),
        joiner: join(model, 'joiner.int8.onnx'),
      },
      tokens: join(model, 'tokens.txt'),
      modelType: 'nemo_transducer',
      provider: 'cpu',
      numThreads,
    },
  })
}

/**
 * What's said in the clip `file`, heard by the model in the folder `model`. A `file` that's
 * still to come is asked for once the model is loaded.
 */
export async function hearSpeech(
  engine: SpeechEngine,
  model: string,
  file: string | (() => Promise<string>),
  numThreads: number,
): Promise<TranscriptSegment[]> {
  const early = typeof file === 'string' ? null : loadModel(engine, model, numThreads)
  const samples = readSpeech(await readFile(typeof file === 'string' ? file : await file()))
  const quiet = quietSpans(samples)
  const pieces = speechPieces(samples, quiet)
  if (!pieces.length) return []
  const recognizer = early ?? loadModel(engine, model, numThreads)
  let words: TranscriptWord[] = []
  let until = 0
  for (const { start, end } of pieces) {
    const stream = engine.createOfflineStream(recognizer)
    const piece = samples.slice(sampleAt(start), sampleAt(end))
    engine.acceptWaveformOffline(stream, { sampleRate: SPEECH_RATE, samples: piece })
    engine.decodeOfflineStream(recognizer, stream)
    const heard = JSON.parse(engine.getOfflineStreamResultAsJson(stream)) as Heard
    const said = wordsHeard(heard, start)
    words = start < until ? joinWords(words, said, (start + until) / 2) : [...words, ...said]
    until = end
  }
  return sentences(placeWords(words, quiet))
}
