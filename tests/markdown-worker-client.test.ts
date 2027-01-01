import { expect, spyOn, test } from 'bun:test'
import { DENSE_TAIL_MS, type MarkdownUpdate } from '../src/renderer/src/chat/markdown-model'
import { completeMarkdown, StreamingMarkdown } from '../src/renderer/src/chat/markdown-parser'
import {
  finishedMarkdown,
  type MarkdownDisplay,
  MarkdownRequest,
} from '../src/renderer/src/chat/markdown-worker-client'
import type { Direction } from '../src/renderer/src/lib/text-direction'

interface Request {
  owner: number
  id: number
  text: string
  live: boolean
  before: Direction
  release?: boolean
}

/** Control reply ordering, without pretending a timer test measures browser rendering. */
class ControlledWorker {
  static instance: ControlledWorker | null = null
  readonly queue: Request[] = []
  readonly parsers = new Map<number, StreamingMarkdown>()
  onmessage: ((event: { data: { id: number; result: MarkdownUpdate | null } }) => void) | null =
    null
  onerror: (() => void) | null = null
  terminated = false

  constructor() {
    ControlledWorker.instance = this
  }

  postMessage(request: Request) {
    if (request.release) this.parsers.delete(request.owner)
    else this.queue.push(request)
  }

  reply() {
    const request = this.queue.shift()
    if (!request) throw new Error('No parser request to resolve')
    const parser = this.parsers.get(request.owner) ?? new StreamingMarkdown(request.before)
    this.parsers.set(request.owner, parser)
    this.onmessage?.({
      data: { id: request.id, result: parser.update(request.text, request.live) },
    })
  }

  terminate() {
    this.terminated = true
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function withWorker(run: () => Promise<void>) {
  const oldWorker = globalThis.Worker
  const oldFrame = globalThis.requestAnimationFrame
  const oldCancel = globalThis.cancelAnimationFrame
  const frames = new Map<number, ReturnType<typeof setTimeout>>()
  let frameId = 0
  globalThis.Worker = ControlledWorker as unknown as typeof Worker
  globalThis.requestAnimationFrame = (callback) => {
    const id = ++frameId
    frames.set(
      id,
      setTimeout(() => {
        frames.delete(id)
        callback(performance.now())
      }, 1),
    )
    return id
  }
  globalThis.cancelAnimationFrame = (id) => {
    clearTimeout(frames.get(id))
    frames.delete(id)
  }
  try {
    await run()
  } finally {
    globalThis.Worker = oldWorker
    globalThis.requestAnimationFrame = oldFrame
    globalThis.cancelAnimationFrame = oldCancel
    for (const timer of frames.values()) clearTimeout(timer)
  }
}

test('replacement replies cannot redraw stale content, and disposed rows release pending work', async () => {
  await withWorker(async () => {
    const displays: MarkdownDisplay[] = []
    const owner = new MarkdownRequest((display) => displays.push(display))
    try {
      owner.update('old response', true)
      await sleep(5)
      const worker = ControlledWorker.instance
      if (!worker) throw new Error('Expected one shared worker')
      owner.update('replacement', true)
      owner.update('replacement answer', true)
      expect(worker.queue).toHaveLength(1)
      worker.reply()
      expect(displays).toHaveLength(0)
      await sleep(40)
      expect(worker.queue).toHaveLength(1)
      expect(worker.queue[0].text).toBe('replacement answer')
      worker.reply()
      expect(displays).toHaveLength(1)
      owner.update('replacement answer with more', true)
      await sleep(40)
      owner.dispose()
      worker.reply()
      expect(displays).toHaveLength(1)
      expect(worker.terminated).toBe(true)
    } finally {
      owner.dispose()
    }
  })
})

test('a final reply is superseded by replacement text, and parser failures keep safe readable output', async () => {
  await withWorker(async () => {
    const displays: MarkdownDisplay[] = []
    const owner = new MarkdownRequest((display) => displays.push(display))
    try {
      owner.update('final old response', false)
      await sleep(5)
      const worker = ControlledWorker.instance
      if (!worker) throw new Error('Expected one shared worker')
      owner.update('a different final response', false)
      worker.reply()
      expect(displays).toHaveLength(0)
      await sleep(5)
      worker.reply()
      await sleep(10)
      expect(displays.at(-1)?.complete).toBe(true)
      owner.update('readable if the worker fails', false)
      await sleep(5)
      worker.onerror?.()
      expect(displays.at(-1)?.raw).toBe('readable if the worker fails')
      expect(displays.at(-1)?.blocks).toEqual([])
    } finally {
      owner.dispose()
    }
  })
})

test('a finished reply that mounts again draws its kept blocks without another parse', async () => {
  await withWorker(async () => {
    const text = '# Kept\n\nA **finished** reply.'
    const first = new MarkdownRequest(() => undefined)
    const displays: MarkdownDisplay[] = []
    let second: MarkdownRequest | null = null
    try {
      first.update(text, false)
      await sleep(5)
      const worker = ControlledWorker.instance
      if (!worker) throw new Error('Expected one shared worker')
      worker.reply()
      await sleep(10)
      const kept = finishedMarkdown(text)
      expect(kept?.complete).toBe(true)
      expect(kept?.blocks).toHaveLength(2)
      expect(finishedMarkdown('never drawn')).toBeNull()
      // Drawn as the answer to an English message: one to an Arabic message may read another way.
      expect(finishedMarkdown(text, 'rtl')).toBeNull()
      if (!kept) return
      second = new MarkdownRequest((display) => displays.push(display), { text, display: kept })
      second.update(text, false)
      await sleep(10)
      expect(worker.queue).toHaveLength(0)
      expect(displays).toHaveLength(0)
      // A changed text parses again, keeping the blocks it shares.
      second.update(`${text}\n\nMore.`, false)
      await sleep(5)
      worker.reply()
      await sleep(10)
      expect(displays.at(-1)?.blocks[0]).toBe(kept.blocks[0])
      expect(displays.at(-1)?.blocks).toHaveLength(3)
    } finally {
      first.dispose()
      second?.dispose()
    }
  })
})

test('a reply goes by the message it answers, also when it is drawn again', async () => {
  await withWorker(async () => {
    const text = '`src/app.ts` `src/direction.ts`'
    const displays: MarkdownDisplay[] = []
    const request = new MarkdownRequest((display) => displays.push(display), undefined, 'rtl')
    try {
      request.update(text, false)
      await sleep(5)
      ControlledWorker.instance?.reply()
      await sleep(10)
      expect(displays.at(-1)?.blocks[0]?.tree).toMatchObject({
        children: [{ tagName: 'p', properties: { dir: 'rtl' } }],
      })
      expect(finishedMarkdown(text, 'rtl')?.blocks).toEqual(displays.at(-1)?.blocks as never)
      expect(finishedMarkdown(text)).toBeNull()
    } finally {
      request.dispose()
    }
  })
})

test('a long list is parsed again only now and then while it streams, and its text is never held back', async () => {
  // The test's own time alone: a slow computer must not get more parses.
  let now = 0
  const clock = spyOn(performance, 'now').mockImplementation(() => now)
  try {
    const parser = new StreamingMarkdown()
    const fresh = new StreamingMarkdown()
    let text = '- **One** `item`\n'.repeat(150)
    parser.update(text, true)
    let parses = 0
    for (let step = 0; step < 50; step++) {
      now += 32
      text += '- **One** more\n'
      const shown = parser.update(text, true)
      expect(shown.raw).toBe(text)
      if (shown.parsedSize) parses++
    }
    // At every sixth step, the first at which DENSE_TAIL_MS have passed.
    expect(parses).toBe(8)
    // The end of the list shows within a moment, and the end of the reply at once.
    text += '\nDone.'
    now += DENSE_TAIL_MS
    expect(parser.update(text, true).blocks).toEqual(fresh.update(text, true).blocks)
    expect(parser.update(text, false).blocks).toEqual(completeMarkdown(text))
  } finally {
    clock.mockRestore()
  }
})

test('a long list that ended is drawn as one though no more text comes', async () => {
  await withWorker(async () => {
    const displays: MarkdownDisplay[] = []
    const owner = new MarkdownRequest((display) => displays.push(display))
    const answer = async () => {
      await sleep(40)
      while (ControlledWorker.instance?.queue.length) ControlledWorker.instance.reply()
    }
    try {
      const list = '- **One** `item`\n'.repeat(150)
      owner.update(list, true)
      await answer()
      expect(displays.at(-1)?.raw).toBe(list)
      owner.update(`${list}\nDone.`, true)
      await answer()
      expect(displays.at(-1)?.raw).toBe(`${list}\nDone.`)
      for (let tries = 0; displays.at(-1)?.raw && tries < 20; tries++) await answer()
      expect(displays.at(-1)).toMatchObject({ raw: '', complete: false })
      expect(displays.at(-1)?.blocks).toHaveLength(1)
      // Then it's left alone.
      await sleep(80)
      expect(ControlledWorker.instance?.queue).toHaveLength(0)
    } finally {
      owner.dispose()
    }
  })
})
