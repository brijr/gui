import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { open, rm, stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import { replaceFile, writeFileAtomic, writeFileAtomicSync } from './atomic-file'
import { BackgroundWorker } from './background-worker'
import type { SavedChat } from './history'
import {
  type HistoryWriteRequest,
  type HistoryWriteResult,
  historyChunks,
  serializeHistory,
  snapshotHistory,
  streamingTurn,
} from './history-format'
import type { HistoryTail } from './history-record'
import {
  type HistoryStamp,
  historyStamp,
  type LiveSummary,
  lastMessageFor,
  sameHistoryStamp,
  summaryFile,
  tailFile,
} from './history-summary'

const worker = new BackgroundWorker<HistoryWriteRequest, HistoryWriteResult>(
  new URL(
    import.meta.url.endsWith('.ts') ? './history-worker.ts' : './history-worker.js',
    import.meta.url,
  ),
  30_000,
  16,
)
const writers = new Set<HistoryWriter>()

/** From this size on, a chat isn't written whole for every save of a streaming reply… */
const TAIL_FROM_BYTES = 1_000_000
/** …but only this often: about what a crash can cost in an older Gui, which doesn't read tails. */
const WHOLE_EVERY_MS = 15_000

/** Archive snapshots use the same yielding serialization and bounded disk worker as live saves. */
export function writeHistorySnapshot(file: string, snapshot: SavedChat) {
  return persistSnapshot(file, snapshot, false, () => false)
}

/** Resolves to the written file's hash. */
async function persistSnapshot(
  file: string,
  snapshot: SavedChat,
  withSummary: boolean,
  stopped: () => boolean,
) {
  const id = randomUUID()
  let tmp: string | null = null
  let summary: string | null = null
  let hash: string | undefined
  try {
    tmp = (await worker.run({ action: 'begin', id, file }))?.file ?? null
    if (!tmp) throw new Error('History temporary file unavailable.')
    for await (const text of historyChunks(snapshot)) {
      if (stopped()) break
      await worker.run({ action: 'append', id, text })
    }
    const finished = await worker.run(
      stopped()
        ? { action: 'abort', id }
        : { action: 'finish', id, ...(withSummary ? { recent: lastMessageFor(snapshot) } : {}) },
    )
    summary = finished?.summary ?? null
    hash = finished?.hash
    // Re-check `stopped()` synchronously before each rename attempt (including after any
    // Windows sharing-error backoff) so a quit `saveSync` is never overwritten.
    if (await replaceFile(tmp, file, { sync: true, shouldCommit: () => !stopped() })) {
      tmp = null
      if (
        summary &&
        (await replaceFile(summary, summaryFile(file), {
          sync: true,
          shouldCommit: () => !stopped(),
        }))
      ) {
        summary = null
      }
    }
  } finally {
    if (tmp) {
      await worker.run({ action: 'abort', id }).catch(() => undefined)
      await rm(tmp, { force: true }).catch(() => undefined)
    }
    if (summary) await rm(summary, { force: true }).catch(() => undefined)
  }
  return hash
}

/** Flushes the renames in `folder` to disk, where the system has that (Windows doesn't). */
async function syncFolder(folder: string) {
  const handle = await open(folder, 'r').catch(() => null)
  await handle?.sync().catch(() => undefined)
  await handle?.close().catch(() => undefined)
}

/** App quit's fallback also includes saves from tabs already closed asynchronously. */
export function flushHistorySync() {
  for (const writer of writers) writer.saveSync()
}

/** A big chat's file as it was last written whole, with a reply under way. */
interface Base {
  chat: SavedChat
  hash: string
  stamp: HistoryStamp
  /** When it's written whole again, whatever changed */
  until: number
}

/**
 * Coalesces saves; bounded serialization yields to input, while disk writes/fsync run off main.
 * A chat with nothing unsaved isn't written again when it closes or Gui quits.
 */
export class HistoryWriter {
  private task: Promise<void> | null = null
  /** A save was asked for and hasn't started */
  private dirty = false
  /** The chat changed since the last whole write that started, or that write failed */
  private unsaved: boolean
  private closed = false
  private syncFinished = false
  private finalChat: SavedChat | null = null
  private base: Base | null = null

  /** `saved`: the file already holds what `read` returns (the chat was just loaded from it). */
  constructor(
    private readonly file: string,
    private readonly read: () => SavedChat,
    { saved = false }: { saved?: boolean } = {},
  ) {
    this.unsaved = !saved
    writers.add(this)
  }

  /** The chat changed, and a save will follow; until it's done, close and quit write it. */
  changed() {
    this.unsaved = true
  }

  save() {
    if (this.closed) return
    this.unsaved = true
    this.dirty = true
    this.start()
  }

  /** The file may not hold the chat as it is: it changed, or a write is still under way. */
  private get pending() {
    return this.unsaved || this.task !== null
  }

  /** Normal tab close: capture final state now, then wait before retiring its history claim. */
  close(): Promise<void> {
    if (!this.closed) {
      this.closed = true
      if (this.pending) {
        this.finalChat = snapshotHistory(this.read())
        this.dirty = true
      }
    }
    this.start()
    if (!this.task) writers.delete(this)
    return this.task ?? Promise.resolve()
  }

  /**
   * Last resort at process shutdown; pending older worker results cannot replace it. A chat
   * already on disk as it is isn't written again.
   */
  saveSync() {
    if (this.syncFinished) return
    this.syncFinished = true
    this.closed = true
    this.dirty = false
    if (!this.pending) {
      writers.delete(this)
      return
    }
    try {
      const saved = this.finalChat ?? this.read()
      writeFileAtomicSync(this.file, serializeHistory(saved))
      const summary: LiveSummary = {
        version: 1,
        source: historyStamp(statSync(this.file)),
        recent: lastMessageFor(saved),
      }
      writeFileAtomicSync(summaryFile(this.file), JSON.stringify(summary))
    } catch (error) {
      console.error('[gui] failed to save chat history', error)
    }
    writers.delete(this)
  }

  private start() {
    if (this.task || !this.dirty || this.syncFinished) return
    this.task = this.drain().finally(() => {
      this.task = null
      if (this.dirty && !this.syncFinished) this.start()
    })
  }

  /**
   * Saves only the reply under way, if nothing else changed since `base`. False when the chat
   * has to be written whole: something did, it's time to, or anything at all went wrong.
   */
  private async saveTail(base: Base) {
    if (performance.now() >= base.until) return false
    try {
      const { hash: chat, stamp } = base
      if (!sameHistoryStamp(stamp, historyStamp(await stat(this.file))) || this.closed) return false
      const turn = streamingTurn(this.read(), base.chat)
      if (!turn) return false
      const tail: HistoryTail = { version: 1, chat, turnId: turn.id, items: turn.items }
      await writeFileAtomic(tailFile(this.file), JSON.stringify(tail), {
        sync: true,
        shouldCommit: () => !this.syncFinished,
      })
      return true
    } catch {
      return false
    }
  }

  private async saveWhole(chat: SavedChat) {
    this.base = null
    const hash = await persistSnapshot(this.file, chat, true, () => this.syncFinished)
    const file = await stat(this.file).catch(() => null)
    const old = await stat(tailFile(this.file)).catch(() => null)
    const tails =
      !this.closed &&
      !!file &&
      file.size >= TAIL_FROM_BYTES &&
      chat.turns.some((turn) => turn.status === 'running')
    // A power cut must not forget this file's rename but keep what's done to tails after it.
    if (old || tails) await syncFolder(dirname(this.file))
    if (this.syncFinished) return
    // It went with the file before this one, perhaps one a crash or quitting left.
    if (old) await rm(tailFile(this.file), { force: true }).catch(() => undefined)
    if (!tails || !hash) return
    this.base = {
      chat,
      hash,
      stamp: historyStamp(file),
      until: performance.now() + WHOLE_EVERY_MS,
    }
  }

  private async drain() {
    while (this.dirty && !this.syncFinished) {
      this.dirty = false
      try {
        // Still unsaved then: closing and quitting write the chat's own file.
        if (this.base && (await this.saveTail(this.base))) continue
        if (this.syncFinished) return
        this.unsaved = false
        await this.saveWhole(this.finalChat ?? snapshotHistory(this.read()))
      } catch (error) {
        if (this.syncFinished) return
        this.unsaved = true
        console.error('[gui] failed to save chat history', error)
        // Ordinary close must still persist if its worker failed or the bounded queue filled.
        if (this.closed && !this.syncFinished) this.saveSync()
      }
    }
    if (this.closed) writers.delete(this)
  }
}
