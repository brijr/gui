import { parentPort } from 'node:worker_threads'
import type { PngRequest } from '../../src/main/png-worker'

/** A thread that goes wrong the way the picture's width says. */
parentPort?.on('message', ({ width }: PngRequest) => {
  if (width === 1) process.exit(3)
  if (width === 2) throw new Error('Fixture failure')
  if (width === 3) return // never answers
  parentPort?.postMessage({ result: new Uint8Array([width]) })
})
