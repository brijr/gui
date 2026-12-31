import { afterAll, describe, expect, test } from 'bun:test'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { ContentBlock } from '@agentclientprotocol/sdk'
import { settleHistory } from '../src/main/history-record'
import { buildPrompt, SPOKEN_LINE } from '../src/main/prompt'
import { MAX_PICK_NOTE_CHARS } from '../src/shared/bounded'
import { acceleratorKeys } from '../src/shared/shortcuts'
import { type ElementContext, noteFieldMode } from '../src/shared/types'

// The renderer's modules reach for `window.gui` as they load; provide a minimal stand-in.
const realWindow = globalThis.window
globalThis.window = {
  gui: { getSymbols: () => Promise.resolve({}) },
} as unknown as Window & typeof globalThis
afterAll(() => {
  globalThis.window = realWindow
})

const { noteFieldText } = await import('../src/renderer/src/pick/note-field')

test('a comment typed at the page goes into the chat as the message box would send it', async () => {
  const result = await promisify(execFile)(process.execPath, [
    join(import.meta.dirname, 'fast', 'page-comments.ts'),
  ])
  expect(result.stdout).toContain('A comment goes with its picks passed.')
  expect(result.stdout).toContain('The picture from before the turn passed.')
  expect(result.stdout).toContain('A comment said aloud, queued and steered, passed.')
  expect(result.stdout).toContain('Steer as Settings says, and the other with Cmd+Return, passed.')
  expect(result.stdout).toContain('A comment waits while the agent needs setting up passed.')
  expect(result.stderr).toBe('')
}, 10_000)

const heading: ElementContext = {
  kind: 'element',
  id: 'el-1',
  url: 'http://127.0.0.1:5173/',
  viewport: { width: 1280, height: 800 },
  tag: 'h1',
  selector: 'main > h1',
  text: 'Welcome',
  attributes: {},
  outerHTML: '<h1>Welcome</h1>',
  rect: { x: 40, y: 80, width: 400, height: 48 },
  styles: {},
  componentStack: ['Hero'],
  source: { file: 'src/Hero.tsx', line: 12, column: 5, approximate: false },
  screenshot: null,
}

/** The prompt's words; each element's fence has a new random name, which doesn't matter here. */
const said = (blocks: ContentBlock[]) =>
  blocks.flatMap((block) =>
    block.type === 'text' ? [block.text.replace(/selected_element_[0-9a-f]{8}/g, 'fence')] : [],
  )

const prompt = (text: string | null, spoken?: boolean) =>
  said(
    buildPrompt({
      text,
      selection: [heading],
      viewport: null,
      problems: [],
      preamble: false,
      tools: true,
      images: false,
      attachments: [],
      ...(spoken === undefined ? {} : { spoken }),
    }),
  )

describe('a message said aloud', () => {
  test('gets one plain line right before its words; the rest is as it was', () => {
    const typed = prompt('[Selection 1] make it shorter')
    const spoken = prompt('[Selection 1] make it shorter', true)
    expect(spoken.filter((text) => text === SPOKEN_LINE)).toHaveLength(1)
    const words = spoken.indexOf('[Selection 1] make it shorter')
    expect(spoken[words - 1]).toBe(SPOKEN_LINE)
    // Without the line it's the typed message, picks after it as named.
    expect(spoken.filter((text) => text !== SPOKEN_LINE)).toEqual(typed)
    expect(typed).not.toContain(SPOKEN_LINE)
    expect(prompt('[Selection 1] make it shorter', false)).toEqual(typed)
  })

  test("a command, whose words are placed later, doesn't get it", () => {
    expect(prompt(null, true)).not.toContain(SPOKEN_LINE)
  })
})

describe("a pick's field", () => {
  test('is a comment where the tab has a chat; an outside agent waiting still comes first', () => {
    expect(noteFieldMode({ chat: true })).toBe('comment')
    expect(noteFieldMode({ chat: true, feedbackListening: true })).toBe('feedback')
    expect(noteFieldMode({ autoNote: true, feedbackListening: true })).toBe('feedback')
    expect(noteFieldMode({ autoNote: true })).toBe('remote')
    expect(noteFieldMode({})).toBe('note')
  })

  const says = (mode: Parameters<typeof noteFieldText>[0]) => {
    const { hints, ...rest } = noteFieldText(mode, 1)
    return { ...rest, hints: hints.map(({ keys, what }) => `${keys.join(' ')} ${what}`) }
  }
  // A hint's keys as this computer draws them, as its menus do: "⇧ ↩ New line" on a Mac,
  // "Shift Enter New line" on Linux and Windows.
  const hint = (accelerator: string, what: string) =>
    `${acceleratorKeys(accelerator).join(' ')} ${what}`

  test('as a comment: Return sends, Shift+Return is a new line, Esc closes; no note limit', () => {
    expect(says('comment')).toEqual({
      label: 'Comment on selection 1',
      placeholder: 'Add a comment…',
      maxLength: undefined,
      hints: [hint('Enter', 'Send'), hint('Shift+Enter', 'New line'), hint('Escape', 'Close')],
    })
  })

  test('for outside agents and remote tabs, as before', () => {
    const note = { label: 'Note for selection 1', placeholder: 'Add a note…' }
    const maxLength = MAX_PICK_NOTE_CHARS
    expect(says('feedback')).toEqual({
      ...note,
      maxLength,
      hints: [hint('Enter', 'Send'), hint('Shift+Enter', 'Add more'), hint('Escape', 'Close')],
    })
    expect(says('remote')).toEqual({
      ...note,
      maxLength,
      hints: [hint('Enter', 'Save'), hint('Shift+Enter', 'Add more'), hint('Escape', 'Close')],
    })
    expect(says('note')).toEqual({
      ...note,
      maxLength,
      hints: [hint('Enter', 'Save'), hint('Escape', 'Close')],
    })
  })
})

test('a queued message said aloud is still said aloud after Gui reopens', () => {
  const queued = (id: string, spoken: unknown) => ({
    message: { id, prompt: 'make it blue', context: [], attachments: [], recordings: [] },
    images: [],
    selection: [],
    viewport: null,
    spoken,
  })
  const { queue } = settleHistory({
    version: 1,
    turns: [],
    queue: [
      queued('aaaaaaaa-0000-4000-8000-000000000001', true),
      queued('aaaaaaaa-0000-4000-8000-000000000002', 'yes'),
      queued('aaaaaaaa-0000-4000-8000-000000000003', undefined),
    ],
  })
  expect(queue?.map((entry) => entry.spoken)).toEqual([true, undefined, undefined])
})
