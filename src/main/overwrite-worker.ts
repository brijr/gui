import { closeSync, ftruncateSync, openSync, readSync, writeSync } from 'node:fs'
import { parentPort } from 'node:worker_threads'

export interface Overwrite {
  file: string
  /** All that the file has to hold still */
  was: Uint8Array
  next: Uint8Array
}

/** All of `bytes`, from the file's start: a nearly full disk can take part of them without an error. */
function writeOver(fd: number, bytes: Uint8Array) {
  for (let done = 0; done < bytes.length; ) {
    const written = writeSync(fd, bytes, done, bytes.length - done, done)
    if (written === 0) throw new Error('The disk took none of the text.')
    done += written
  }
}

/** Whether the file has `bytes` and no more. */
function has(fd: number, bytes: Uint8Array) {
  const now = Buffer.alloc(bytes.length + 1)
  let size = 0
  for (let read = -1; read !== 0 && size < now.length; size += read)
    read = readSync(fd, now, size, now.length - size, size)
  return now.subarray(0, size).equals(bytes)
}

/**
 * Writes `next` over `was` in a file of the user's, which stays the same file: its rights, links
 * and attributes. Never through `writeFile`, which empties it first: a dev server could read it
 * then, and a full disk left it so. What a shorter text leaves over is blank until it's cut off.
 * False, and nothing written, when another program has saved it since `was` was read: looked at
 * right before, with nothing in between, as the two would end up mixed.
 */
export function overwrite({ file, was, next }: Overwrite): boolean {
  const fd = openSync(file, 'r+')
  try {
    if (!has(fd, was)) return false
    const blank = Buffer.alloc(Math.max(0, was.length - next.length), '\n')
    try {
      writeOver(fd, Buffer.concat([next, blank]))
      if (blank.length > 0) ftruncateSync(fd, next.length)
    } catch (error) {
      // The old text fits where it was, however full the disk.
      writeOver(fd, was)
      ftruncateSync(fd, was.length)
      throw error
    }
    return true
  } finally {
    closeSync(fd)
  }
}

// On a thread of its own (text-edit.ts): a slow disk, such as another computer's, holds up
// whatever waits for it.
parentPort?.on('message', (job: Overwrite) => {
  try {
    parentPort?.postMessage({ result: overwrite(job) })
  } catch (error) {
    parentPort?.postMessage({ error: error instanceof Error ? error.message : String(error) })
  }
})
