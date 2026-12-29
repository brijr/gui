import { describe, expect, test } from 'bun:test'
import { Fragment } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { MarkdownNode, markdownComponents } from '../src/renderer/src/chat/markdown'
import type { MarkdownBlock } from '../src/renderer/src/chat/markdown-model'
import { completeMarkdown, StreamingMarkdown } from '../src/renderer/src/chat/markdown-parser'
import SmallMarkdown from '../src/renderer/src/chat/small-markdown'
import {
  type Direction,
  messageDirection,
  proseDir,
  textDirection,
} from '../src/renderer/src/lib/text-direction'
import { fileLink } from '../src/shared/file-links'
import { imageRef } from '../src/shared/image-refs'

const workerHtml = (blocks: MarkdownBlock[]) =>
  renderToStaticMarkup(
    blocks.map((block, index) => (
      <Fragment key={block.key}>
        {index > 0 && '\n'}
        <MarkdownNode node={block.tree} budget={block.nodes} />
      </Fragment>
    )),
  )
const smallHtml = (text: string, before: Direction) =>
  renderToStaticMarkup(
    <SmallMarkdown text={text} components={markdownComponents} before={before} />,
  )
const plainHtml = (text: string) =>
  renderToStaticMarkup(
    <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
      {text}
    </ReactMarkdown>,
  )
/** Both parsers' drawing of a finished reply, which must agree. */
function drawn(text: string, before: Direction = 'ltr') {
  const html = workerHtml(completeMarkdown(text, before))
  expect(smallHtml(text, before)).toBe(html)
  return html
}
/** The tags that say how they read, in order: "p rtl", "li ltr". */
const turned = (html: string) =>
  [...html.matchAll(/<([a-z0-9]+)[^>]*? dir="(\w+)"/g)].map(([, tag, dir]) => `${tag} ${dir}`)

const ENGLISH = `# A plan

Change \`src/app.ts\`, then **[read this](https://example.com)**.

1. First
   - [x] done
   - [ ] not yet
2. Second

> A quote
>
> - in it

| Left | Right |
|:-----|------:|
| 1    | two   |

\`\`\`ts
const word = 'مرحبا'
\`\`\`

123 — 😀

Größe, Привет, 你好, そうです, สวัสดี[^1]

[^1]: A note.
`

test('the first letter says how a text reads', () => {
  const reads: [string, Direction | null][] = [
    ['Hello مرحبا', 'ltr'],
    ['مرحبا Hello', 'rtl'],
    ['שלום', 'rtl'],
    ['سلام دنیا', 'rtl'],
    ['ﷺ', 'rtl'],
    ['ﺎ', 'rtl'],
    ['𞤀𞤣𞤤𞤢𞤥', 'rtl'],
    ['1. (2) — "מה?"', 'rtl'],
    ['👍🏽 Да', 'ltr'],
    ['你好', 'ltr'],
    ['١٢٣ Arabic digits', 'ltr'],
    ['\u200fReact', 'rtl'],
    ['\u200eمرحبا', 'ltr'],
    ['123 … 👍', null],
    ['', null],
  ]
  for (const [text, direction] of reads)
    expect([text, textDirection(text)]).toEqual([text, direction])
})

test('code in a question does not say how it reads', () => {
  expect(proseDir('`npm test` شغّل')).toBe('rtl')
  expect(proseDir('`مرحبا` is the text')).toBeUndefined()
  expect(proseDir('Run it?')).toBeUndefined()
  expect(proseDir('`only.ts`')).toBeUndefined()
})

test('what a message names does not say how it reads', () => {
  expect(messageDirection(`${imageRef(1)} مثل ${fileLink('/a/App.tsx')}`)).toBe('rtl')
  expect(messageDirection(`${fileLink('/a/App.tsx')}\n\nשנה`)).toBe('rtl')
  expect(messageDirection(`${imageRef(1)} like مرحبا`)).toBe('ltr')
  expect(messageDirection(imageRef(1))).toBe('ltr')
})

test('a reply with nothing written from right to left is drawn as before', () => {
  expect(drawn(ENGLISH)).toBe(plainHtml(ENGLISH))
  expect(drawn(ENGLISH)).not.toContain('dir=')
})

describe('each block reads by its own first letter', () => {
  const cases: [string, string, string[]][] = [
    ['headings and paragraphs', '# عنوان\n\nنص\n\nEnglish', ['h1 rtl', 'p rtl']],
    ['code first', '`src/app.ts` هو الملف', ['p rtl']],
    ['a link and bold first', '**[الدليل](https://example.com)** here', ['p rtl']],
    ['an English word first', 'React مكتبة', []],
    ['a numbered list', '1. أول\n2. ثانٍ', ['ol rtl']],
    ['a nested list', '- أول\n  1. داخل\n  2. inside\n', ['ul rtl', 'li ltr']],
    ['a mixed list keeps each marker on its side', '- one\n- اثنان\n- three', ['li rtl']],
    ['a mixed list, Arabic first', '1. واحد\n2. two\n3. ثلاثة', ['ol rtl', 'li ltr']],
    ['tasks', '- [x] تم\n- [ ] لاحقًا', ['ul rtl']],
    ['a step of code alone goes with its list', '1. أول\n2. `npm test`', ['ol rtl']],
    ['a quote', '> اقتباس\n>\n> then this', ['blockquote rtl', 'p ltr']],
    [
      'a block with no letters goes on as the one before',
      'نص\n\n123\n\n```\ncode\n```\n\n456\n\nEnd\n\n7',
      ['p rtl', 'p rtl', 'p rtl'],
    ],
  ]
  for (const [name, text, dirs] of cases)
    test(name, () => {
      expect(turned(drawn(text))).toEqual(dirs)
    })

  test('code is never turned', () => {
    const html = drawn('نص\n\n```\nمرحبا\n```\n\n- بند\n\n      مرحبا\n')
    expect(turned(html)).toEqual(['p rtl', 'ul rtl'])
    expect(html).not.toMatch(/<(pre|code)[^>]* dir=/)
  })

  test("a table goes by its first letter, each cell by its own, and its columns' sides with it", () => {
    const html = drawn('| الملف | Size | n |\n|:--|--:|:-:|\n| `a.ts` | كبير | 1 |')
    expect(turned(html)).toEqual(['table rtl', 'th ltr', 'th ltr'])
    expect([...html.matchAll(/text-align:(\w+)/g)].map(([, side]) => side)).toEqual([
      'right',
      'left',
      'center',
      'right',
      'left',
      'center',
    ])
    const english = drawn('| File | الحجم |\n|:--|--:|\n| a | b |')
    expect(turned(english)).toEqual(['th rtl'])
    expect([...english.matchAll(/text-align:(\w+)/g)].map(([, side]) => side)).toEqual([
      'left',
      'right',
      'left',
      'right',
    ])
  })
})

test('a start with no letter of its own reads as the message it answers', () => {
  expect(turned(drawn('`src/app.ts`\n\n123\n\nDone', 'rtl'))).toEqual(['p rtl', 'p rtl'])
  expect(turned(drawn('`src/app.ts`\n\n123\n\nDone', 'ltr'))).toEqual([])
  expect(drawn(ENGLISH, 'rtl')).toBe(plainHtml(ENGLISH))
})

describe('while it streams', () => {
  const REPLY = `\`src/app.ts\` هو الملف.

## 1. الخطوات

1. **افتح** الملف
   - \`npm test\` ثم انتظر
2. Then this
3. ١٢٣ ثالثًا

> 123 اقتباس

| الملف | Size |
|---|---|
| a | ب |

\`\`\`
code
\`\`\`

42

English again, with كلمة in it.
`
  test('no block changes sides', () => {
    const parser = new StreamingMarkdown('rtl')
    const seen = new Map<string, string[]>()
    for (let end = 1; end <= REPLY.length; end++) {
      const { blocks, tail } = parser.update(REPLY.slice(0, end), true)
      for (const block of tail ? [...blocks, tail] : blocks) {
        const html = workerHtml([block])
        // A code box is never turned, though its first backtick is still text.
        if (html.startsWith('<pre')) {
          seen.delete(block.key)
          continue
        }
        const own = turned(html)[0]?.split(' ')[1] ?? 'ltr'
        const reads = seen.get(block.key) ?? []
        if (reads.at(-1) !== own) reads.push(own)
        seen.set(block.key, reads)
      }
    }
    const ways = [...seen.values()].map((reads) => reads.join(' > '))
    expect(ways[0]).toBe('rtl')
    expect(ways.filter((way) => way.includes('>'))).toEqual([])
    expect(ways.at(-1)).toBe('ltr')
  })

  test('a block waiting for its first letter turns once', () => {
    const parser = new StreamingMarkdown('ltr')
    const text = '12. `a` **نص** and more'
    const ways = Array.from(text, (_, at) => {
      const { tail } = parser.update(text.slice(0, at + 1), true)
      return tail && turned(workerHtml([tail])).length > 0 ? 'rtl' : 'ltr'
    })
    expect(ways.indexOf('rtl')).toBe('12. `a` **'.length)
    expect(ways.lastIndexOf('ltr')).toBe('12. `a` *'.length)
  })

  test('streamed letter by letter, it ends as it is drawn when finished', () => {
    // The last one's first line is a definition once it's whole, which draws nothing.
    for (const text of [REPLY, `${REPLY}\n\nنص\n\n7`, '[مرجع]: https://example.com\n\n123\n\n456'])
      for (const before of ['ltr', 'rtl'] as const) {
        const parser = new StreamingMarkdown(before)
        const settled: MarkdownBlock[] = []
        for (let end = 1; end < text.length; end++)
          settled.push(...parser.update(text.slice(0, end), true).blocks)
        const { blocks, tail } = parser.update(text, true)
        const html = workerHtml([...settled, ...blocks, ...(tail ? [tail] : [])])
        expect(html).toBe(workerHtml(completeMarkdown(text, before)))
      }
  })

  test('a reply that starts over reads as its message again', () => {
    const parser = new StreamingMarkdown('ltr')
    parser.update('مرحبا\n\n123', true)
    const { blocks, tail } = parser.update('123\n\n456', true)
    expect(turned(workerHtml([...blocks, ...(tail ? [tail] : [])]))).toEqual([])
  })
})
