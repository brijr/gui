import { describe, expect, test } from 'bun:test'
import { TextSelection } from 'prosemirror-state'
import { settleHistory } from '../src/main/history-record'
import { buildPrompt } from '../src/main/prompt'
import {
  caretOffset,
  countPieces,
  createDraft,
  draftText,
  insertPieces,
  insertSlash,
  positionAt,
  removePieces,
  serializeDraft,
} from '../src/renderer/src/chat/draft'
import { MAX_PATH_ATTACHMENTS } from '../src/shared/bounded'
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
import { type PickedPath, UNSENT_PARTS } from '../src/shared/types'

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
  test('leaves plain paths bare and quotes paths containing spaces or quotes without mangling Windows backslashes', () => {
    expect(formatPathForPrompt('/home/user/docs/report.pdf')).toBe('/home/user/docs/report.pdf')
    expect(formatPathForPrompt('/home/user/My Docs/report final.pdf')).toBe(
      '"/home/user/My Docs/report final.pdf"',
    )
    expect(formatPathForPrompt('/tmp/say "hi".txt')).toBe('"/tmp/say \\"hi\\".txt"')
    // Windows paths keep single backslashes whether or not they have spaces.
    expect(formatPathForPrompt('C:\\Users\\Alex\\report.pdf')).toBe('C:\\Users\\Alex\\report.pdf')
    expect(formatPathForPrompt('C:\\Users\\My Name\\report final.pdf')).toBe(
      '"C:\\Users\\My Name\\report final.pdf"',
    )
    expect(formatPathForPrompt('\\\\server\\share\\My Docs\\a.pdf')).toBe(
      '"\\\\server\\share\\My Docs\\a.pdf"',
    )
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
    expect(withoutMessageRefs('Compare [Image 1] and [File 1]', { images: 1, files: 1 })).toBe(
      'Compare and',
    )

    // Duplicate inline refs to the same file expand both without re-appending at the end.
    expect(expandFileRefs('Compare [File 1] with [File 1]', [files[0]])).toBe(
      'Compare /tmp/old-spec.pdf with /tmp/old-spec.pdf',
    )

    // countPieces counts path pieces (including duplicates) so caretToDOM stays aligned, and
    // UNSENT_PARTS includes pathAttachments so crash/reload recovery preserves them.
    let counted = createDraft('See')
    expect(countPieces(counted.doc)).toBe(0)
    counted = counted.apply(insertPieces(counted, 'path', ['p1']))
    expect(countPieces(counted.doc)).toBe(1)
    counted = counted.apply(insertPieces(counted, 'path', ['p1']))
    expect(countPieces(counted.doc)).toBe(2)
    expect(UNSENT_PARTS).toContain('pathAttachments')
  })
})

describe('buildPrompt with file/folder/audio attachments', () => {
  const baseOptions = {
    selection: [],
    viewport: null,
    problems: [],
    preamble: false,
    tools: false,
    websites: false,
  }

  test('expands inline [File N], appends unreferenced files, and keeps image blocks', () => {
    const blocks = buildPrompt({
      ...baseOptions,
      text: 'Compare [Image 1] with [File 1]',
      images: true,
      attachments: [
        {
          name: 'ref.png',
          mimeType: 'image/png',
          data: 'AAAA',
          thumbnail: 'data:image/png;base64,AA',
        },
      ],
      files: [
        { path: '/tmp/spec.pdf', name: 'spec.pdf', kind: 'file', size: 120 },
        { path: '/tmp/my notes/voice.wav', name: 'voice.wav', kind: 'audio', size: 844 },
      ],
    })
    const textBlocks = blocks
      .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
      .map((block) => block.text)
    expect(textBlocks[0]).toBe('Compare [Image 1] with /tmp/spec.pdf\n\n"/tmp/my notes/voice.wav"')
    expect(blocks.some((block) => block.type === 'image')).toBe(true)
  })

  test('still expands [File N] even when agent does not support images', () => {
    const blocks = buildPrompt({
      ...baseOptions,
      text: 'Use [Image 1] and [File 1]',
      images: false,
      attachments: [
        {
          name: 'ref.png',
          mimeType: 'image/png',
          data: 'AAAA',
          thumbnail: 'data:image/png;base64,AA',
        },
      ],
      files: [{ path: '/tmp/folder name', name: 'folder name', kind: 'folder' }],
    })
    const textBlocks = blocks
      .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
      .map((block) => block.text)
    expect(textBlocks).toEqual(['Use and "/tmp/folder name"'])
    expect(blocks.some((block) => block.type === 'image')).toBe(false)
  })
})

describe('history persistence for attached files', () => {
  test('settleHistory preserves valid turn, queued, and steer files and strips malformed entries', () => {
    const validFiles: PickedPath[] = [
      { path: '/tmp/spec.pdf', name: 'spec.pdf', kind: 'file', size: 128 },
      { path: '/tmp/assets', name: 'assets', kind: 'folder' },
      { path: '/tmp/note.wav', name: 'note.wav', kind: 'audio', size: 844, mimeType: 'audio/wav' },
    ]
    const tooMany = Array.from({ length: MAX_PATH_ATTACHMENTS + 4 }, (_, i) => ({
      path: `/tmp/f${i}.txt`,
      name: `f${i}.txt`,
      kind: 'file',
    }))
    const settled = settleHistory({
      version: 1,
      turns: [
        {
          id: 't1',
          index: 0,
          prompt: 'Check [File 1]',
          context: [],
          files: [
            ...validFiles,
            { path: '', name: 'bad', kind: 'file' },
            { path: '/tmp/bad', name: 'bad', kind: 'executable' },
          ],
          items: [
            {
              kind: 'steer',
              id: 's1',
              prompt: 'Also [File 1]',
              context: [],
              files: tooMany,
            },
          ],
          status: 'done',
          error: null,
          startedAt: 1,
          endedAt: 2,
          changes: null,
          reverted: false,
        },
      ],
      queue: [
        {
          message: {
            id: '11111111-1111-1111-1111-111111111111',
            prompt: 'Queued [File 1]',
            context: [],
            attachments: [],
            files: validFiles,
          },
          images: [],
          selection: [],
          viewport: null,
        },
      ],
    })
    expect(settled.turns[0]?.files).toEqual(validFiles)
    const steer = settled.turns[0]?.items[0]
    expect(steer?.kind === 'steer' ? steer.files?.length : 0).toBe(MAX_PATH_ATTACHMENTS)
    expect(settled.queue?.[0]?.message.files).toEqual(validFiles)
  })
})
