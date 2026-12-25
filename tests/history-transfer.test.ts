import { describe, expect, test } from 'bun:test'
import { deserialize, serialize } from 'node:v8'
import type { SavedChat } from '../src/main/history'
import { applyHistoryParts, historyParts, nextHistoryParts } from '../src/main/history-transfer'

const turn = (index: number, items: number) => ({
  id: `turn-${index}`,
  prompt: 'Line the cards up',
  context: [],
  items: Array.from({ length: items }, (_, i) => ({
    kind: 'tool',
    id: `tool-${index}-${i}`,
    title: `Read card-${i}.tsx`,
    status: 'completed',
    locations: [`src/card-${i}.tsx:1`],
    startedAt: i,
    endedAt: null,
  })),
  error: null,
  changes: undefined,
  reverted: false,
})

/** `value` as main has it after it crossed, and what crossed. */
function sent(value: unknown) {
  const parts = historyParts(value as SavedChat)
  const bytes: number[] = []
  let count = 0
  let result: unknown
  for (let done = false; !done; ) {
    const next = nextHistoryParts(parts)
    const message = serialize(next.parts)
    bytes.push(message.length)
    count += next.parts.length
    result = applyHistoryParts(result, deserialize(message))
    done = next.done
  }
  return { result, count, bytes }
}

describe('a saved chat on its way to the main process', () => {
  test('a long chat goes a turn at a time, not a field at a time', () => {
    const chat = { version: 1, turns: Array.from({ length: 200 }, (_, i) => turn(i, 20)) }
    const { result, count } = sent(chat)
    expect(result).toEqual(chat)
    expect(count).toBeLessThan(2 * 200)
  })

  test('messages stay small, whatever is big in the chat', () => {
    const chat = {
      version: 1,
      turns: [
        turn(0, 5000),
        { ...turn(1, 3), prompt: 'é→'.repeat(300_000) },
        { ...turn(2, 3), attachments: [{ name: 'a.png', thumbnail: 'QUJD'.repeat(50_000) }] },
        ...Array.from({ length: 500 }, (_, i) => turn(i + 3, 12)),
      ],
      checkpoints: Object.fromEntries(
        Array.from({ length: 3000 }, (_, i) => [`turn-${i}`, { before: 'a'.repeat(40) }]),
      ),
    }
    const { result, bytes } = sent(chat)
    expect(result).toEqual(chat)
    expect(Math.max(...bytes)).toBeLessThan(256 * 1024)
  })

  test('odd values arrive as they were', () => {
    const odd = JSON.parse(
      `{"__proto__":{"a":1},"constructor":"x","1":[],"0":{},"text":"","list":[null,[[]],{"__proto__":2}],"big":"${'y'.repeat(40_000)}"}`,
    )
    for (const value of [odd, { ...odd, big: '' }, [odd, odd], {}, [], null, 'text', 3]) {
      const { result } = sent(value)
      expect(JSON.stringify(result)).toBe(JSON.stringify(value))
    }
  })
})
