import { expect, test } from 'bun:test'
import {
  fileLink,
  fileLinkParts,
  fileName,
  folderPath,
  fullFileLinks,
  isFolder,
  shortFileLinks,
  withFileNames,
} from '../src/shared/file-links'
import { messageRefParts, withoutImageRefs } from '../src/shared/image-refs'

test('a link carries any path whole, and reads back as that file', () => {
  const paths = [
    '/Users/me/Desktop/brand guidelines.pdf',
    '/tmp/notes [final] (2).md',
    `/tmp/it's "quoted".txt`,
    '/Users/me/Music/été.wav',
    '/Users/me/Site/',
    'C:\\Users\\me\\My Files\\brief.docx',
    'C:\\Users\\me\\Site\\',
    '\\\\server\\share\\plan.xlsx',
  ]
  for (const path of paths) {
    const link = fileLink(path)
    expect(fileLinkParts(`Read ${link}, then go`)).toEqual(['Read ', { path }, ', then go'])
  }
  expect(fileLink('/Users/me/Desktop/brand guidelines.pdf')).toBe(
    '[@brand guidelines.pdf](</Users/me/Desktop/brand guidelines.pdf>)',
  )
  expect(fileLink('/tmp/a [b].md')).toBe('[@a (b).md](</tmp/a [b].md>)')
})

test('a path a link can’t hold has none', () => {
  for (const path of ['/tmp/a<b.txt', '/tmp/a>b.txt', '/tmp/a\nb.txt', 'relative.txt', ''])
    expect(fileLink(path)).toBeNull()
})

test('names and folders, with either separator', () => {
  expect(fileName('/Users/me/Site/')).toBe('Site')
  expect(fileName('C:\\Users\\me\\a.txt')).toBe('a.txt')
  expect(folderPath('/Users/me/Site')).toBe('/Users/me/Site/')
  expect(folderPath('C:\\Site')).toBe('C:\\Site\\')
  expect(folderPath('C:\\')).toBe('C:\\')
  expect([isFolder('/a/'), isFolder('C:\\a\\'), isFolder('/a')]).toEqual([true, true, false])
})

test('other text stays text', () => {
  const others = [
    'See [the docs](https://example.com) and [@me](https://x.com/me)',
    'See [notes](</tmp/notes.md>)',
    'See [@notes](/tmp/notes.md)',
    'Link it to "/about"',
    '[Image 1]',
  ]
  for (const text of others) {
    expect(fileLinkParts(text)).toEqual([text])
    expect(withFileNames(text)).toBe(text)
  }
})

test('shown as plain text, a file is its name', () => {
  const text = `Match ${fileLink('/tmp/a [b].md')} and ${fileLink('/tmp/Site/')}`
  expect(withFileNames(text)).toBe('Match a [b].md and Site')
})

test('edited as plain text, a file is a short label, and its link comes back', () => {
  const [one, two] = [fileLink('/a/notes.md'), fileLink('/b/notes.md')]
  const text = `Compare ${one} with ${two}`
  const short = shortFileLinks(text)
  expect(short).toBe('Compare [@notes.md] with [@notes.md]')
  expect(fullFileLinks(short, text)).toBe(text)
  expect(fullFileLinks('Read [@notes.md] and [@other]', text)).toBe(`Read ${one} and [@other]`)
  expect(fullFileLinks('Never mind', text)).toBe('Never mind')
})

test('a file named like an image’s label is still that file', () => {
  const path = '/tmp/[Image 1]/Image 1'
  const text = `Put [Image 1] by ${fileLink(path)}`
  expect(messageRefParts(text)).toEqual([
    'Put ',
    { kind: 'image', n: 1 },
    ' by ',
    { kind: 'file', path },
  ])
  // An agent that can't see images loses the image's label, and nothing of the path.
  expect(withoutImageRefs(text, 1)).toBe(`Put by ${fileLink(path)}`)
})
