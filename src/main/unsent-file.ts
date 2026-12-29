import { rmSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { MAX_UNSENT_CHARS } from '../shared/bounded'
import { CoalescedFile, diskFile, type FileLayer } from './coalesced-file'
import { unsentFile } from './history-summary'

/** At most this often while someone types: about what a crash can cost. */
const WRITE_EVERY_MS = 1000

/** An empty message box, as the chat page sends it (`keepUnsent`). */
export const EMPTY = JSON.stringify({ type: 'doc', content: [{ type: 'paragraph' }] })

const live = new Set<UnsentFile>()

/** At quit, after the last tab closed: whatever isn't on disk yet. */
export function flushUnsentSync() {
  for (const file of live) file.flushSync()
}

/** As `diskFile`, but with nothing to keep there is no file, nor a write cut off halfway. */
function disk(file: string): FileLayer {
  const layer = diskFile(() => file)
  const remove = () => {
    rmSync(file, { force: true })
    rmSync(`${file}.tmp`, { force: true })
  }
  return {
    writeTemp: async (text) => (text ? layer.writeTemp(text) : ''),
    replace: (tmp, stillCurrent) => {
      if (tmp) return layer.replace(tmp, stillCurrent)
      if (stillCurrent()) remove()
      return true
    },
    discard: async (tmp) => {
      if (tmp) await layer.discard(tmp)
    },
    writeSync: (text) => (text ? layer.writeSync(text) : remove()),
  }
}

/**
 * The message being written in a chat, in a small file beside the chat's own: a chat of any
 * length costs nothing more to type in, and an older Gui doesn't notice it. It's the message
 * box's, so it stays with the box when the chat in it changes (New chat, one from the archive).
 * What it holds is never logged.
 */
export class UnsentFile {
  /** What the file should hold: '' for no file; null while it's as it was found */
  private json: string | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private wroteAt = Number.NEGATIVE_INFINITY
  private failed = false
  private said = false
  /** Emptying the file was tried again: once is enough on a disk that can't be written */
  private retried = false
  private readonly writer: CoalescedFile

  /** `chatFile`: the chat's file, which this tab has claimed. */
  constructor(chatFile: string) {
    this.writer = new CoalescedFile(
      () => (this.json ? `{"version":1,"draft":${this.json}}` : ''),
      disk(unsentFile(chatFile)),
      (error) => {
        this.failed = true
        // Once: on a disk that can't be written it would be every second of typing.
        if (!this.said) console.error('[gui] failed to save the unsent message', error)
        this.said = true
        // Another program had it open for a moment. What was sent mustn't wait there for a crash.
        if (this.json || this.retried) return
        this.retried = true
        this.timer ??= setTimeout(() => this.write(), WRITE_EVERY_MS)
      },
    )
    live.add(this)
  }

  /**
   * What the box holds as its chat opens: `typed`, if someone already wrote in it while the
   * project was opening, which is kept from now on; else what was `left` in it.
   */
  start(typed: string | undefined, left: string | null) {
    if (!typed || typed === EMPTY) return left ?? undefined
    this.keep(typed)
    return typed
  }

  /** The message box changed to `json`, a draft as the page has it (draft.ts). */
  keep(json: string) {
    const next = json === EMPTY || json.length > MAX_UNSENT_CHARS ? '' : json
    if (next === this.json && (this.timer || !this.failed)) return
    this.json = next
    this.retried = false
    // An emptied box is gone from the disk at once: it may have held a password.
    if (!next) this.write()
    else {
      this.timer ??= setTimeout(
        () => this.write(),
        Math.max(0, this.wroteAt + WRITE_EVERY_MS - performance.now()),
      )
    }
  }

  /** The message was sent. Gone before anything else happens, so it's never offered again. */
  sent() {
    this.json = ''
    this.write()
    this.writer.flushSync()
  }

  /** The tab closes: resolves once the file has what the box had. */
  async close() {
    if (this.timer || this.failed) this.write()
    await this.writer.settled()
    // The file is the next tab's now: nothing of this one's may still come.
    if (this.timer) clearTimeout(this.timer)
    live.delete(this)
  }

  flushSync() {
    if (this.timer) this.write()
    this.writer.flushSync()
  }

  private write() {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.wroteAt = performance.now()
    this.failed = false
    this.writer.changed()
  }
}

/** The message left in the box of the chat at `chatFile`; null without one, or if it's damaged. */
export async function readUnsent(chatFile: string): Promise<string | null> {
  const file = unsentFile(chatFile)
  try {
    if ((await stat(file)).size > MAX_UNSENT_CHARS * 4) return null
    return settleDraft(JSON.parse(await readFile(file, 'utf8')))
  } catch {
    // Not logged: what a parse error quotes is the message.
    return null
  }
}

type Inline =
  | { type: 'text'; text: string }
  | { type: 'piece'; attrs: { kind: 'file'; id: string } }

/**
 * The words of a saved draft and the files it names (a file is its path). Its images, picks
 * and clips went with the page, so their markers go, each with a space beside it.
 */
function settleDraft(value: unknown): string | null {
  const { version, draft } = value as { version?: unknown; draft?: Record<string, unknown> }
  if (version !== 1 || draft?.type !== 'doc' || !Array.isArray(draft.content)) return null
  const content = draft.content.map((paragraph: { type?: unknown; content?: unknown }) => {
    if (paragraph.type !== 'paragraph') throw new Error('Unknown draft')
    const line = settleLine(paragraph.content ?? [])
    return { type: 'paragraph', ...(line.length ? { content: line } : {}) }
  })
  const left = content.some(({ content }) =>
    content?.some((node) => node.type === 'piece' || node.text.trim() !== ''),
  )
  return left ? JSON.stringify({ type: 'doc', content }) : null
}

function settleLine(nodes: unknown): Inline[] {
  if (!Array.isArray(nodes)) throw new Error('Unknown draft')
  const line: Inline[] = []
  let dropped = false
  for (const { type, text, attrs } of nodes) {
    if (type === 'piece' && typeof attrs?.id === 'string') {
      dropped = attrs.kind !== 'file'
      if (!dropped) line.push({ type, attrs: { kind: 'file', id: attrs.id } })
      continue
    }
    if (type !== 'text' || typeof text !== 'string') throw new Error('Unknown draft')
    const words = dropped && text.startsWith(' ') ? text.slice(1) : text
    dropped = false
    const last = line.at(-1)
    if (last?.type === 'text') last.text += words
    else if (words) line.push({ type, text: words })
  }
  return line
}
