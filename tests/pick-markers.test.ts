import { expect, test } from 'bun:test'
import { redo, undo } from 'prosemirror-history'
import { AllSelection, type EditorState, TextSelection } from 'prosemirror-state'
import { buildPrompt } from '../src/main/prompt'
import {
  createDraft,
  draftText,
  insertPieces,
  pieceIds,
  pieceNode,
  putBackPieces,
  removePieces,
  replaceText,
  rewritten,
  serializeDraft,
} from '../src/renderer/src/chat/draft'
import type { ElementContext, Picked } from '../src/shared/types'

// Each element picked in the preview is a marker in the message ('pick' piece). Markers are
// numbered by their order in the text; the picks go to the agent in that order, under the
// same labels.

const typed = (state: EditorState, text: string) => state.apply(state.tr.insertText(text))
const picked = (state: EditorState, id: string) => state.apply(insertPieces(state, 'pick', [id]))

function element(id: string, tag: string): Picked {
  return {
    id,
    kind: 'element',
    url: 'http://localhost:5173/',
    viewport: { width: 1280, height: 800 },
    tag,
    text: tag,
    selector: `main > ${tag}`,
    rect: { x: 0, y: 0, width: 100, height: 40 },
    styles: {},
    outerHTML: `<${tag}>${tag}</${tag}>`,
    source: null,
    componentStack: [],
    screenshot: null,
  } as unknown as ElementContext & { kind: 'element' }
}

/** A heading picked, a note, a button picked, a note: as a user writes it. */
function twoNotes() {
  let draft = picked(createDraft(), 'heading')
  draft = typed(draft, 'make this shorter ')
  draft = picked(draft, 'button')
  return typed(draft, 'make it blue')
}

test('markers are numbered in the order the text has them', () => {
  const draft = twoNotes()
  expect(pieceIds(draft.doc, 'pick')).toEqual(['heading', 'button'])
  const { text, order } = serializeDraft(draft.doc)
  expect(text).toBe('[Selection 1] make this shorter [Selection 2] make it blue')
  expect(order.pick).toEqual(['heading', 'button'])
})

test('a new marker before the others takes the first number', () => {
  let draft = twoNotes()
  // The caret at the start, then a pick: it's 1, and the others follow.
  draft = draft.apply(replaceText(draft, draftText(draft.doc), 0))
  draft = picked(draft, 'link')
  expect(pieceIds(draft.doc, 'pick')).toEqual(['link', 'heading', 'button'])
  expect(serializeDraft(draft.doc).text).toBe(
    '[Selection 1] [Selection 2] make this shorter [Selection 3] make it blue',
  )
})

test('deleting a marker renumbers the rest, and ⌘Z brings it back in its place', () => {
  const before = twoNotes()
  // Backspace after the first marker deletes it as one piece.
  const after = before.apply(before.tr.delete(1, 2))
  expect(pieceIds(after.doc, 'pick')).toEqual(['button'])
  expect(serializeDraft(after.doc).text).toBe('make this shorter [Selection 1] make it blue')
  let back = after
  undo(after, (tr) => {
    back = after.apply(tr)
  })
  expect(pieceIds(back.doc, 'pick')).toEqual(['heading', 'button'])
})

test('a pick dropped from outside takes its marker, and the rest renumber', () => {
  const draft = twoNotes()
  const dropped = draft.apply(removePieces(draft, 'pick', ['heading']))
  expect(serializeDraft(dropped.doc).text).toBe('make this shorter [Selection 1] make it blue')
})

test('a pick dropped and at once back has its marker where it was, unless more was typed', () => {
  const before = twoNotes()
  const removal = removePieces(before, 'pick', ['heading'])
  const without = before.apply(removal)
  const back = putBackPieces(without, removal, 'pick', ['heading'])
  expect(back && serializeDraft(without.apply(back).doc)).toEqual(serializeDraft(before.doc))
  expect(back && without.apply(back).selection.head).toBe(before.selection.head)
  const both = removePieces(before, 'pick', ['heading', 'button'])
  const neither = before.apply(both)
  const all = putBackPieces(neither, both, 'pick', ['heading', 'button'])
  expect(all && neither.apply(all).doc.eq(before.doc)).toBe(true)

  expect(putBackPieces(neither, both, 'pick', ['heading'])).toBeNull()
  expect(putBackPieces(without, removal, 'pick', ['link'])).toBeNull()
  expect(putBackPieces(typed(without, 'x'), removal, 'pick', ['heading'])).toBeNull()
})

test('a marker moved after another swaps their numbers', () => {
  const draft = twoNotes()
  // Cut from the front, pasted at the end: the button is 1 now.
  const cut = draft.apply(draft.tr.delete(1, 2))
  const end = cut.doc.content.size - 1
  const moved = cut.apply(cut.tr.insert(end, draft.doc.nodeAt(1) ?? []))
  expect(pieceIds(moved.doc, 'pick')).toEqual(['button', 'heading'])
  expect(serializeDraft(moved.doc).text).toBe(
    'make this shorter [Selection 1] make it blue[Selection 2]',
  )
})

test('the agent gets the message with its labels, then the picks under them in that order', () => {
  const { text, order } = serializeDraft(twoNotes().doc)
  const picks: Record<string, Picked> = {
    heading: element('heading', 'h1'),
    button: element('button', 'button'),
  }
  const blocks = buildPrompt({
    text,
    selection: order.pick.map((id) => picks[id] as Picked),
    viewport: null,
    problems: [],
    preamble: false,
    tools: true,
    images: true,
    attachments: [],
  }).flatMap((block) => (block.type === 'text' ? [block.text] : []))
  expect(blocks[0]).toBe('[Selection 1] make this shorter [Selection 2] make it blue')
  expect(blocks[1]).toBe(
    'The user selected 2 things in the preview. The message calls them [Selection 1] to [Selection 2], in this order:',
  )
  expect(blocks[2]).toMatch(/^<selected_element_[0-9a-f]+>\n\[Selection 1\]\n.*\nElement: <h1>/)
  expect(blocks[3]).toMatch(/^<selected_element_[0-9a-f]+>\n\[Selection 2\]\n.*\nElement: <button>/)
})

test('one pick named in the message is labelled too; picks it doesn’t name lead, as before', () => {
  const only = buildPrompt({
    text: '[Selection 1] bigger',
    selection: [element('a', 'h1')],
    viewport: null,
    problems: [],
    preamble: false,
    tools: true,
    images: true,
    attachments: [],
  }).flatMap((block) => (block.type === 'text' ? [block.text] : []))
  expect(only[0]).toBe('[Selection 1] bigger')
  expect(only[1]).toBe(
    'The user selected 1 thing in the preview. The message calls it [Selection 1]:',
  )
  const unnamed = buildPrompt({
    text: 'Make these match',
    selection: [element('a', 'h1'), element('b', 'p')],
    viewport: null,
    problems: [],
    preamble: false,
    tools: true,
    images: true,
    attachments: [],
  }).flatMap((block) => (block.type === 'text' ? [block.text] : []))
  expect(unnamed[0]).toBe('The user selected 2 things in the preview, in this order:')
  expect(unnamed.at(-1)).toBe('Make these match')
})

/** The markers' names in the message box, by the ids these tests use: two headings among them. */
const NAMES: Record<string, string> = {
  heading: 'Heading',
  heading2: 'Heading',
  button: 'Button',
  list: 'List',
  item: 'List item',
  file: 'a+b (1).tsx',
}
/** A message, each `[id]` in it a marker. */
const message = (text: string) =>
  text.split(/\[(\w+)\]/).reduce((draft, part, i) => {
    if (i % 2) return draft.apply(draft.tr.insert(draft.selection.from, pieceNode('pick', part)))
    return part ? typed(draft, part) : draft
  }, createDraft())
const read = (draft: EditorState) => {
  const ids = pieceIds(draft.doc, 'pick')
  let next = 0
  return draftText(draft.doc).replaceAll('￼', () => `[${ids[next++]}]`)
}
/** `text` pasted over the part of `draft` from `from` to `to`, or all of it. */
function correct(draft: EditorState, text: string, from?: number, to = from) {
  const { doc } = draft
  const selected = draft.apply(
    draft.tr.setSelection(
      from === undefined ? new AllSelection(doc) : TextSelection.create(doc, from, to),
    ),
  )
  const replaced = selected.selection.content()
  const name = (piece: { attrs: { id?: string } }) => NAMES[piece.attrs.id ?? ''] ?? ''
  const slice = rewritten(replaced, text, name)
  return slice && selected.apply(selected.tr.replaceSelection(slice))
}
const corrected = (before: string, text: string) => {
  const after = correct(message(before), text)
  return after && read(after)
}

test('a message corrected by another program keeps its markers, in one step', () => {
  const before = message('[heading] make it biger')
  const after = correct(before, 'Heading: make it bigger, please.')
  if (!after) throw new Error('The marker is gone')
  expect(read(after)).toBe('[heading]: make it bigger, please.')
  expect(serializeDraft(after.doc)).toMatchObject({
    text: '[Selection 1]: make it bigger, please.',
    order: { pick: ['heading'] },
  })
  // As if written so, for all that reads it: the queue, an edit, the message kept unsent.
  expect(after.doc.eq(message('[heading]: make it bigger, please.').doc)).toBe(true)
  let undone = after
  undo(after, (tr) => {
    undone = after.apply(tr)
  })
  expect(read(undone)).not.toContain('please')
  let again = undone
  redo(undone, (tr) => {
    again = undone.apply(tr)
  })
  expect(read(again)).toBe(read(after))
  // Several, in another order, over lines, as Windows ends them.
  expect(corrected('[heading] like [button] pls', 'Please make\r\nButton like\rHeading.')).toBe(
    'Please make\n[button] like\n[heading].',
  )
})

test('a marker’s name in a corrected message is the marker only where nobody can doubt it', () => {
  // Two of that name, before or after; or typed as a word beside the marker.
  expect(corrected('[heading] like [heading2]', 'Heading like Heading')).toBeNull()
  expect(corrected('[heading] like [heading2]', 'Make the Heading alike')).toBeNull()
  expect(corrected('[heading] a Heading is big', 'A Heading is big')).toBeNull()
  expect(corrected('[heading] is big', 'Heading is a big Heading')).toBeNull()
  // The others go on.
  expect(corrected('[heading] [heading2] [button] ok', 'Heading Heading Button OK')).toBe(
    'Heading Heading [button] OK',
  )
  // Right beside each other, or a word, they were two all the same.
  expect(corrected('[button][heading]alike', 'Button, Heading: alike')).toBe(
    '[button], [heading]: alike',
  )
  // Translated, in other letters, or part of another word.
  expect(corrected('[heading] bigger', 'Überschrift größer')).toBeNull()
  expect(corrected('[heading] bigger', 'Make the heading bigger')).toBeNull()
  expect(corrected('[heading] bigger', 'Headings, Heading2, SubHeading, Heading_a')).toBeNull()
  expect(corrected('[heading] bigger', 'Headings below the Heading')).toBe(
    'Headings below the [heading]',
  )
  // One name in another.
  expect(corrected('[list] and [item]', 'the List item')).toBe('the [item]')
  expect(corrected('[list] and [item]', 'the List')).toBeNull()
  // No marker in what was replaced, or none by that name.
  expect(corrected('bigger', 'Heading bigger')).toBeNull()
  expect(corrected('[button] bigger', 'Heading bigger')).toBeNull()
})

test('a corrected message keeps its markers in any language, and with any name', () => {
  expect(corrected('[heading] を大きく', 'Headingを大きくして')).toBe('[heading]を大きくして')
  expect(corrected('كبر [heading]', 'كبّر الـHeading من فضلك')).toBe('كبّر الـ[heading] من فضلك')
  expect(corrected('fix [file]', 'Fix a+b (1).tsx.')).toBe('Fix [file].')
  // What the draft writes for a marker can't come in with the text.
  expect(corrected('[heading] big', '￼big Heading')).toBe('big [heading]')
})

test('a part of a message corrected leaves the rest, a marker of the same name too', () => {
  const before = message('[heading2] stays, [heading] biger')
  const after = correct(before, 'Heading bigger', 10, before.doc.content.size - 1)
  expect(after && read(after)).toBe('[heading2] stays, [heading] bigger')
  // Nothing selected: what's pasted is only text.
  expect(correct(before, 'Heading', 1)).toBeNull()
})
