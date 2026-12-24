import { randomUUID } from 'node:crypto'
import { rmSync, statSync } from 'node:fs'
import { open, rm, stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { Turn } from '../shared/types'
import { replaceFile, writeFileAtomicSync } from './atomic-file'
import { BackgroundWorker } from './background-worker'
import type { SavedChat } from './history'
import {
  copyContainers,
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
  type LastMessage,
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

/**
 * While a reply streams, only its turn is saved (`tailFile`), and the chat's file is still
 * written whole this often: as a floor under the tail, and for an older Gui, which doesn't
 * read one. Less often past 5 MB, so that never writes more than 5 MB a minute.
 */
const WHOLE_EVERY_MS = 60_000
const WHOLE_SIZE = 5_000_000

/** Archive snapshots use the same yielding serialization and bounded disk worker as live saves. */
export async function writeHistorySnapshot(file: string, snapshot: SavedChat) {
  await persistSnapshot(file, snapshot, undefined, () => false)
}

/** Writes `snapshot`, and with `recent` its summary: its length, or null if it was stopped. */
async function persistSnapshot(
  file: string,
  snapshot: object,
  recent: LastMessage | null | undefined,
  stopped: () => boolean,
): Promise<number | null> {
  const id = randomUUID()
  let tmp: string | null = null
  let summary: string | null = null
  let length = 0
  try {
    tmp = (await worker.run({ action: 'begin', id, file }))?.file ?? null
    if (!tmp) throw new Error('History temporary file unavailable.')
    for await (const text of historyChunks(snapshot)) {
      if (stopped()) break
      await worker.run({ action: 'append', id, text })
      length += text.length
    }
    const finished = await worker.run(
      stopped()
        ? { action: 'abort', id }
        : { action: 'finish', id, ...(recent !== undefined ? { recent } : {}) },
    )
    summary = finished?.summary ?? null
    // Re-check `stopped()` synchronously before each rename attempt (including after any
    // Windows sharing-error backoff) so a quit `saveSync` is never overwritten.
    if (!(await replaceFile(tmp, file, { sync: true, shouldCommit: () => !stopped() }))) return null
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
    return length
  } finally {
    if (tmp) {
      await worker.run({ action: 'abort', id }).catch(() => undefined)
      await rm(tmp, { force: true }).catch(() => undefined)
    }
    if (summary) await rm(summary, { force: true }).catch(() => undefined)
  }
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

/** The chat's file as this writer last wrote it whole, with a turn under way. */
interface Base {
  /** The tail that goes with it (`HistoryTail`) */
  tail: string
  chat: SavedChat
  stamp: HistoryStamp
  /** When it's written whole again, whatever changes */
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
  /** The chat changed since the last write that started, or that write failed */
  private unsaved: boolean
  private closed = false
  private syncFinished = false
  private finalChat: SavedChat | null = null
  private base: Base | null = null
  /** The tail has more than the file */
  private tailed = false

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
    return this.unsaved || this.tailed || this.task !== null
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
      rmSync(tailFile(this.file), { force: true })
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

  /** `base`, unless it's due to be written again or its file isn't as this left it. */
  private async usable(base: Base) {
    if (performance.now() >= base.until) return null
    const now = await stat(this.file).catch(() => null)
    return now && sameHistoryStamp(historyStamp(now), base.stamp) ? base : null
  }

  private async writeTail(base: Base, turn: Turn) {
    this.tailed = true
    const tail: HistoryTail = {
      version: 1,
      tail: base.tail,
      turnId: turn.id,
      items: copyContainers(turn.items),
    }
    await persistSnapshot(tailFile(this.file), tail, undefined, () => this.syncFinished)
  }

  private async writeWhole(chat: SavedChat) {
    this.base = null
    const streams = !this.closed && chat.turns.some((turn) => turn.status === 'running')
    // Naming a new tail, or none, is what retires the one there may be; deleting it is tidying.
    const tail = streams ? randomUUID() : null
    const length = await persistSnapshot(
      this.file,
      tail ? { ...chat, tail } : chat,
      lastMessageFor(chat),
      () => this.syncFinished,
    )
    if (length === null) return
    // One left by a crash too. A power cut must not keep what's done to a tail from here on
    // and forget this file's rename.
    const old = await stat(tailFile(this.file)).catch(() => null)
    if (tail || old) await syncFolder(dirname(this.file))
    if (this.syncFinished) return
    this.tailed = false
    if (old) await rm(tailFile(this.file), { force: true }).catch(() => undefined)
    if (!tail) return
    this.base = {
      tail,
      chat,
      stamp: historyStamp(await stat(this.file)),
      until: performance.now() + WHOLE_EVERY_MS * Math.max(1, length / WHOLE_SIZE),
    }
  }

  private async drain() {
    while (this.dirty && !this.syncFinished) {
      const base = this.base && (await this.usable(this.base))
      if (this.syncFinished) return
      this.dirty = false
      this.unsaved = false
      try {
        const chat = this.finalChat ?? this.read()
        const streaming = base && !this.finalChat ? streamingTurn(chat, base.chat) : null
        if (base && streaming) await this.writeTail(base, streaming)
        else await this.writeWhole(this.finalChat ?? snapshotHistory(chat))
      } catch (error) {
        if (this.syncFinished) return
        this.base = null
        this.unsaved = true
        console.error('[gui] failed to save chat history', error)
        // Ordinary close must still persist if its worker failed or the bounded queue filled.
        if (this.closed && !this.syncFinished) this.saveSync()
      }
    }
    if (this.closed) writers.delete(this)
  }
}
