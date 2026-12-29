import { expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { MarkdownNode } from '../src/renderer/src/chat/markdown'
import type { MarkdownBlock } from '../src/renderer/src/chat/markdown-model'
import { completeMarkdown, StreamingMarkdown } from '../src/renderer/src/chat/markdown-parser'
import SmallMarkdown from '../src/renderer/src/chat/small-markdown'

const drawn = (blocks: MarkdownBlock[]) =>
  renderToStaticMarkup(
    blocks.map((block) => <MarkdownNode key={block.key} node={block.tree} budget={block.nodes} />),
  ).replace(/ (?:target|rel|class)="[^"]*"/g, '')

/** A one-line reply as it's drawn, the same by both parsers and while it streams. */
function reply(text: string) {
  const html = drawn(completeMarkdown(text))
  expect(renderToStaticMarkup(<SmallMarkdown text={text} components={{}} />)).toBe(html)
  const parser = new StreamingMarkdown()
  for (let end = 1; end < text.length; end++) parser.update(text.slice(0, end), true)
  const { tail } = parser.update(text, true)
  expect(drawn(tail ? [tail] : [])).toBe(html)
  return html.replace(/^<p>|<\/p>$/g, '')
}

test('a single ~ is a range or "about", and only ~~ crosses out', () => {
  for (const text of [
    '5~10px and 12~16px',
    '~5 min or ~10 min',
    '需要3~5天，最多7~10天',
    '2~3개 또는 5~6개',
    '~/x~y and ~/z~',
  ])
    expect(reply(text)).toBe(text)
  expect(reply('~~gone~~ stays')).toBe('<del>gone</del> stays')
  expect(reply('|a|b|\n|-|-|\n|~1|~2 ~~x~~|')).toContain('<td>~1</td><td>~2 <del>x</del></td>')
})
