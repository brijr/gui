import { createRequire } from 'node:module'
import { availableParallelism } from 'node:os'
import { hearSpeech, type SpeechEngine } from './speech-engine'
import type { TranscriptSegment } from './transcribe'

// The process that turns one narrated clip into text (speech.ts), with sherpa-onnx's native
// code. The model takes 2 GB of memory while it's loaded, so the process ends with the clip; and
// whatever the native code does, it can't take Gui down.
//
//   speech-worker.js <engine> <model folder> <clip.wav>

/** What it answers with, once. */
export type SpeechAnswer =
  | { segments: TranscriptSegment[] }
  /** `missing`: the native code isn't in this copy of Gui, or doesn't load */
  | { error: string; missing?: boolean }

/** More than this isn't faster, and a computer has other things to do. */
const MAX_THREADS = 4

function answer(message: SpeechAnswer) {
  // Without a parent it's run by hand, to try a packaged build (scripts/check-windows-speech.ts).
  if (process.parentPort) process.parentPort.postMessage(message)
  else process.stdout.write(`${JSON.stringify(message)}\n`)
}

const [engine = '', model = '', clip = ''] = process.argv.slice(2)
let native: SpeechEngine | null = null
try {
  // At the priority it starts with: with a lower one Windows gives it no time while a build uses
  // every core, and the clip is given up on. Fewer threads leave the others room enough.
  native = createRequire(import.meta.url)(engine) as SpeechEngine
  const threads = Math.min(MAX_THREADS, Math.max(1, Math.floor(availableParallelism() / 2)))
  answer({ segments: await hearSpeech(native, model, clip, threads) })
} catch (error) {
  answer({ error: error instanceof Error ? error.message : String(error), missing: !native })
}
