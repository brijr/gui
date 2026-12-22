import { describe, expect, test } from 'bun:test'
import { TextSelection } from 'prosemirror-state'
import {
  caretOffset,
  createDraft,
  draftText,
  insertAt,
  positionAt,
  replaceRangeWithPiece,
  serializeDraft,
} from '../src/renderer/src/chat/draft'
import { filterMentions, mentionQuery } from '../src/shared/mentions'

describe('mentionQuery', () => {
  test('matches @ at start of message or after whitespace', () => {
    expect(mentionQuery('@', 1)).toEqual({ query: '', start: 0, end: 1 })
    expect(mentionQuery('@rep', 4)).toEqual({ query: 'rep', start: 0, end: 4 })
    expect(mentionQuery('check @notes', 12)).toEqual({ query: 'notes', start: 6, end: 12 })
    expect(mentionQuery('see @a next', 6)).toEqual({ query: 'a', start: 4, end: 6 })
  })

  test('ignores emails, mid-word @, and text directly after caret', () => {
    expect(mentionQuery('user@example.com', 16)).toBeNull()
    expect(mentionQuery('check @notes', 8)).toBeNull()
    expect(mentionQuery('@@', 2)).toBeNull()
    expect(mentionQuery('hello world', 11)).toBeNull()
  })
})

describe('filterMentions', () => {
  const items = [
    { name: 'contract.pdf', detail: '/home/user/docs/contract.pdf' },
    { name: 'my-contract-v2.pdf', detail: '/home/user/docs/my-contract-v2.pdf' },
    { name: 'voice.mp3', detail: '/home/user/recordings/voice.mp3' },
  ]

  test('prioritizes prefix matches, then substring matches, then path/detail matches', () => {
    expect(filterMentions(items, '')).toEqual(items)
    expect(filterMentions(items, 'con').map((item) => item.name)).toEqual([
      'contract.pdf',
      'my-contract-v2.pdf',
    ])
    expect(filterMentions(items, 'rec').map((item) => item.name)).toEqual(['voice.mp3'])
    expect(filterMentions(items, 'zzz')).toEqual([])
  })
})

describe('replaceRangeWithPiece', () => {
  test('replaces @query with an inline piece and serializes it in place', () => {
    let state = createDraft('Review @con please')
    const caret = 'Review @con'.length
    state = state.apply(
      state.tr.setSelection(TextSelection.create(state.doc, positionAt(state.doc, caret))),
    )
    const at = mentionQuery(draftText(state.doc), caret)
    expect(at).toEqual({ query: 'con', start: 7, end: 11 })
    if (!at) return

    state = state.apply(replaceRangeWithPiece(state, at.start, at.end, 'path', 'p1'))
    const serialized = serializeDraft(state.doc, (id) =>
      id === 'p1' ? '/home/user/docs/contract.pdf' : null,
    )
    expect(serialized.text).toBe('Review /home/user/docs/contract.pdf please')
  })

  test('appends trailing space when replacing at end of draft', () => {
    let state = createDraft('See @')
    state = state.apply(replaceRangeWithPiece(state, 4, 5, 'image', 'img1'))
    expect(draftText(state.doc)).toBe('See ￼ ')
  })
})

describe('insertAt', () => {
  test('inserts @ with smart spacing and triggers mentionQuery without duplicating', () => {
    let state = createDraft('check')
    state = state.apply(insertAt(state))
    expect(draftText(state.doc)).toBe('check @')
    expect(mentionQuery(draftText(state.doc), caretOffset(state))).toEqual({
      query: '',
      start: 6,
      end: 7,
    })
    // Calling again at the same position stays idempotent.
    state = state.apply(insertAt(state))
    expect(draftText(state.doc)).toBe('check @')
  })
})
