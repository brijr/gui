import { describe, expect, test } from 'bun:test'
import { TextSelection } from 'prosemirror-state'
import {
  caretOffset,
  createDraft,
  draftText,
  insertPieces,
  insertSlash,
  positionAt,
  removePieces,
  serializeDraft,
} from '../src/renderer/src/chat/draft'
import { commandQuery } from '../src/shared/commands'
import {
  fileRef,
  messageRefParts,
  withoutMessageRefs,
  wordlessPrompt,
} from '../src/shared/image-refs'
import {
  appendPathsToPrompt,
  audioMimeType,
  expandFileRefs,
  formatDuration,
  formatPathForPrompt,
  sampleWaveform,
} from '../src/shared/path-attachments'

describe('audioMimeType', () => {
  test('recognizes audio extensions case-insensitively and audio MIME types', () => {
    expect(audioMimeType('voice.mp3')).toBe('audio/mpeg')
    expect(audioMimeType('CLIP.WAV')).toBe('audio/wav')
    expect(audioMimeType('memo.m4a')).toBe('audio/mp4')
    expect(audioMimeType('track.ogg')).toBe('audio/ogg')
    expect(audioMimeType('lossless.flac')).toBe('audio/flac')
    expect(audioMimeType('note.opus')).toBe('audio/opus')
    expect(audioMimeType('raw', 'audio/webm')).toBe('audio/webm')
  })

  test('returns null for non-audio files', () => {
    expect(audioMimeType('report.pdf')).toBeNull()
    expect(audioMimeType('photo.png', 'image/png')).toBeNull()
    expect(audioMimeType('README')).toBeNull()
    expect(audioMimeType('.mp3')).toBeNull()
  })
})

describe('formatPathForPrompt & appendPathsToPrompt', () => {
  test('leaves plain paths bare and quotes paths containing spaces or quotes', () => {
    expect(formatPathForPrompt('/home/user/docs/report.pdf')).toBe('/home/user/docs/report.pdf')
    expect(formatPathForPrompt('/home/user/My Docs/report final.pdf')).toBe(
      '"/home/user/My Docs/report final.pdf"',
    )
    expect(formatPathForPrompt('/tmp/say "hi".txt')).toBe('"/tmp/say \\"hi\\".txt"')
  })

  test('appends paths cleanly to written text or sends paths alone when text is empty', () => {
    expect(appendPathsToPrompt('Summarize this', ['/tmp/a.pdf'])).toBe(
      'Summarize this\n\n/tmp/a.pdf',
    )
    expect(appendPathsToPrompt('Compare these', ['/tmp/a.pdf', '/tmp/my folder/b.mp3'])).toBe(
      'Compare these\n\n/tmp/a.pdf\n"/tmp/my folder/b.mp3"',
    )
    expect(appendPathsToPrompt('', ['/tmp/a.pdf'])).toBe('/tmp/a.pdf')
    expect(appendPathsToPrompt('   ', ['/tmp/a.pdf'])).toBe('/tmp/a.pdf')
    expect(appendPathsToPrompt('Just text', [])).toBe('Just text')
  })
})

describe('formatDuration', () => {
  test('formats minutes, seconds, hours, and guards invalid values', () => {
    expect(formatDuration(0)).toBe('0:00')
    expect(formatDuration(5.9)).toBe('0:05')
    expect(formatDuration(65)).toBe('1:05')
    expect(formatDuration(3665)).toBe('1:01:05')
    expect(formatDuration(-3)).toBe('0:00')
    expect(formatDuration(Number.NaN)).toBe('0:00')
  })
})

describe('sampleWaveform', () => {
  test('normalizes peaks into [0.12, 1] and handles silent or empty buffers', () => {
    const peaks = sampleWaveform([0, 0.25, -0.5, 1.0], 4)
    expect(peaks).toEqual([0.12, 0.25, 0.5, 1])
    expect(sampleWaveform([], 4)).toEqual([0.15, 0.15, 0.15, 0.15])
    expect(sampleWaveform([0, 0, 0, 0], 4)).toEqual([0.15, 0.15, 0.15, 0.15])
  })
})

describe('insertSlash', () => {
  const applySlash = (initial: string, offset = initial.length) => {
    let state = createDraft(initial)
    state = state.apply(
      state.tr.setSelection(TextSelection.create(state.doc, positionAt(state.doc, offset))),
    )
    const next = state.apply(insertSlash(state))
    const text = draftText(next.doc)
    const caret = caretOffset(next)
    return { text, caret, query: commandQuery(text, caret) }
  }

  test('triggers command menu from empty draft', () => {
    const result = applySlash('')
    expect(result.text).toBe('/')
    expect(result.caret).toBe(1)
    expect(result.query).toEqual({ query: '', start: 0, end: 1 })
  })

  test('adds leading space after existing text and triggers command menu', () => {
    const result = applySlash('review this')
    expect(result.text).toBe('review this /')
    expect(result.caret).toBe(13)
    expect(result.query).toEqual({ query: '', start: 12, end: 13 })
  })

  test('is idempotent when caret is already at a slash trigger', () => {
    expect(applySlash('/').text).toBe('/')
    expect(applySlash('review /').text).toBe('review /')
  })

  test('adds surrounding spaces when inserting mid-word so commandQuery matches', () => {
    const result = applySlash('helloworld', 5)
    expect(result.text).toBe('hello / world')
    expect(result.caret).toBe(7)
    expect(result.query).toEqual({ query: '', start: 6, end: 7 })
  })
})

describe('inline path pieces & expandFileRefs', () => {
  test('serializes path pieces as [File N] and expands them to local paths for the agent', () => {
    const files = [{ path: '/tmp/old-spec.pdf' }, { path: '/tmp/my docs/new spec.pdf' }]
    let state = createDraft('Compare')
    state = state.apply(insertPieces(state, 'path', ['p1']))
    state = state.apply(state.tr.insertText('with'))
    state = state.apply(insertPieces(state, 'path', ['p2']))

    const serialized = serializeDraft(state.doc)
    expect(serialized.text).toBe(`Compare ${fileRef(1)} with ${fileRef(2)}`)
    expect(serialized.order.path).toEqual(['p1', 'p2'])
    expect(expandFileRefs(serialized.text, files)).toBe(
      'Compare /tmp/old-spec.pdf with "/tmp/my docs/new spec.pdf"',
    )

    // Unreferenced attached files are appended cleanly for the agent.
    expect(expandFileRefs('Use the attached file as a reference.', [files[0]])).toBe(
      'Use the attached file as a reference.\n\n/tmp/old-spec.pdf',
    )

    // Removing a path attachment removes its inline piece cleanly.
    state = state.apply(removePieces(state, 'path', ['p1']))
    expect(serializeDraft(state.doc).text).toBe(`Compare with ${fileRef(1)}`)

    // Message refs parser, wordlessPrompt, and withoutMessageRefs all handle [File N].
    expect(messageRefParts('See [File 1] and [Image 1]')).toEqual([
      'See ',
      { kind: 'file', n: 1 },
      ' and ',
      { kind: 'image', n: 1 },
    ])
    expect(wordlessPrompt(0, 0, 1)).toBe('Use the attached file as a reference.')
    expect(wordlessPrompt(0, 0, 2)).toBe('Use the attached files as a reference.')
    expect(wordlessPrompt(1, 0, 1)).toBe('Use the attached image and file as a reference.')
    expect(wordlessPrompt(2, 0, 2)).toBe('Use the attached images and files as a reference.')
    expect(withoutMessageRefs('Compare [File 1] now', { files: 1 })).toBe('Compare now')
  })
})
