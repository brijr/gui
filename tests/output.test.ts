import { expect, test } from 'bun:test'
import { Output } from '../src/main/output'
import { drawOutput } from '../src/renderer/src/app/terminal-output'
import type { OutputChunk } from '../src/shared/ipc'

// What main keeps of a terminal's output when there's too much of it: a view that starts over
// from it knows, as the program does, whether pastes go between marks.

const ON = '\x1b[?2004h'
const OFF = '\x1b[?2004l'
const LINE = `${'x'.repeat(99)}\n`
/** More than main keeps. */
const FLOOD = LINE.repeat(7000)

/** Whether a terminal that read `data` puts marks around a paste. */
const marks = (data: string) => data.lastIndexOf(ON) > data.lastIndexOf(OFF)

function program() {
  const sent: OutputChunk[] = []
  const output = new Output('terminal-1', { send: (chunk) => sent.push(chunk) })
  return { output, sent }
}

test('a program’s wish for marked pastes outlives the output main keeps', () => {
  const { output } = program()
  output.append(`${ON}ready\n`)
  for (let i = 0; i < 3; i++) output.append(FLOOD)
  const kept = output.snapshot().data
  expect(marks(kept)).toBe(true)
  expect(kept.slice(ON.length)).toBe(LINE.repeat(kept.length / LINE.length))
  expect(kept.length).toBeLessThan(600_000)

  output.append(OFF)
  expect(marks(output.snapshot().data)).toBe(false)
  for (let i = 0; i < 3; i++) output.append(FLOOD)
  expect(output.snapshot().data).toBe(LINE.repeat(output.snapshot().data.length / LINE.length))
})

test('a program that came and went leaves no wish behind', () => {
  const { output } = program()
  output.append(`${ON}ready\n${OFF}done\n`)
  for (let i = 0; i < 3; i++) output.append(FLOOD)
  expect(marks(output.snapshot().data)).toBe(false)
})

test('a view that keeps up is sent only what’s new', () => {
  const { output, sent } = program()
  output.setShown(true)
  output.append(`${ON}ready\n`)
  output.append(LINE.repeat(3000))
  output.append(LINE.repeat(3000))
  output.setShown(false)
  const before = sent.reduce((sum, { data }) => sum + data.length, 0)
  expect(sent.every(({ data }, i) => i === 0 || !data.includes(ON))).toBe(true)
  expect(before).toBe(output.snapshot().end)
})

test('it outlives ⌘K too', () => {
  const { output } = program()
  output.append(`${ON}ready\n$ `)
  output.clear()
  expect(output.snapshot().data).toBe(`${ON}$ `)
  output.clear()
  expect(output.snapshot().data).toBe(`${ON}$ `)
  output.append(`${OFF}\n$ `)
  output.clear()
  expect(output.snapshot().data).toBe('$ ')
})

/** A view that drew all but `behind` characters of what main has since let go of. */
async function comeBack(behind: number) {
  const { output, sent } = program()
  const written: string[] = []
  let send = (_: OutputChunk) => {}
  output.setShown(true)
  output.append(`${ON}ready\n`)
  output.setShown(false)
  // Drawn up to `behind` characters before what's kept begins.
  const size = 64 * 1024 + 512 * 1024 + 100
  output.append('y'.repeat(size - 512 * 1024 - ON.length - 'ready\n'.length - 1 - behind))
  drawOutput(
    { write: (data) => written.push(data), outgrown: () => false },
    {
      snapshot: async () => output.snapshot(),
      subscribe: (cb) => {
        send = cb
        return () => {}
      },
      ack: (_, end) => output.ack(end),
    },
    () => {},
  )
  await new Promise((resolve) => setTimeout(resolve, 0))
  const drawn = written.join('').length
  output.append(`${'z'.repeat(behind)}\n${'x'.repeat(512 * 1024)}`)
  sent.length = 0
  written.length = 0
  output.setShown(true)
  for (const chunk of sent) send(chunk)
  return { data: written.join(''), drawn }
}

test('a view that missed some of it starts over with the marks, and never shows a piece of them', async () => {
  for (const behind of [0, 1, 4, 7, 8, 9, 5000]) {
    const { data } = await comeBack(behind)
    // biome-ignore lint/suspicious/noControlCharactersInRegex: escape sequences
    expect(data.replace(/^\x1bc/, '').replace(ON, '')).toMatch(/^z*\n?x+$/)
    if (behind > ON.length) expect(data.startsWith(`\x1bc${ON}x`)).toBe(true)
  }
})
