import { expect, test } from 'bun:test'
import { conflictSides, manifestText } from '../src/main/canvas-conflict'
import { parseManifest } from '../src/shared/board'

const frame = (id: string, x: number) =>
  `{ "id": "${id}", "name": "${id}", "x": ${x}, "y": 0, "width": 800, "height": 600 }`
const manifest = (body: string, sections = '') =>
  `{\n"version": 1,\n"name": "Landing",\n"createdAt": 1,\n"frames": [\n${body}\n],\n"sections": [${sections}]\n}\n`
const conflict = (ours: string, theirs: string, base?: string) =>
  [
    '<<<<<<< HEAD',
    ours,
    ...(base === undefined ? [] : ['||||||| 1234567', base]),
    '=======',
    theirs,
    '>>>>>>> origin/main',
  ].join('\n')

const read = (text: string) => {
  const good = manifestText(text)
  return good === null ? null : parseManifest(good, 'Untitled canvas')
}

test('a good manifest is its own text, without a byte order mark', () => {
  const text = manifest(frame('home', 0))
  expect(manifestText(text)).toBe(text)
  expect(manifestText(`\uFEFF${text}`)).toBe(text)
  expect(manifestText(null)).toBe(null)
  expect(manifestText('{"width": 10}')).toBe(null)
  expect(manifestText('{ "version": 1, "fra')).toBe(null)
})

test('a frame both sides moved stays where the first has it, whatever wrote the line ends', () => {
  const text = manifest(conflict(frame('home', 100), frame('home', 900), frame('home', 0)))
  for (const each of [text, text.replaceAll('\n', '\r\n')])
    expect(read(each)?.frames.map(({ id, x }) => [id, x])).toEqual([['home', 100]])
})

test('sections from both sides are kept', () => {
  const section = (id: string, frames: string) =>
    `{ "id": "${id}", "name": "${id}", "frames": ["${frames}"] }`
  const text = manifest(
    `${frame('one', 0)},\n${frame('two', 1000)}`,
    `\n${conflict(section('first', 'one'), section('second', 'two'))}\n`,
  )
  expect(read(text)?.sections.map(({ id, frames }) => [id, frames])).toEqual([
    ['first', ['one']],
    ['second', ['two']],
  ])
})

test('one readable side is enough; neither, or cut short, is no manifest', () => {
  expect(read(manifest(conflict(frame('home', 0), '{ "id": ')))?.frames).toHaveLength(1)
  expect(manifestText(manifest(conflict('{', '[')))).toBe(null)
  expect(conflictSides('<<<<<<< HEAD\na\n=======\nb')).toBe(null)
  expect(conflictSides('a\n=======\nb')).toBe(null)
  expect(conflictSides(conflict('a', 'b', 'c'))).toEqual(['a', 'b'])
})
