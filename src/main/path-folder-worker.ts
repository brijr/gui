import { readdirSync } from 'node:fs'
import { parentPort } from 'node:worker_threads'

// Waits here, on a thread of its own, for a disk that may not answer (path-folders.ts).
parentPort?.on('message', (dir: string) => {
  try {
    const entries = readdirSync(dir, { withFileTypes: true })
    const result = entries.filter((entry) => !entry.isDirectory()).map((entry) => entry.name)
    parentPort?.postMessage({ result })
  } catch (error) {
    parentPort?.postMessage({ error: error instanceof Error ? error.message : String(error) })
  }
})
