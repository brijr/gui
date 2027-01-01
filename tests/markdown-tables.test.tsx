import { expect, spyOn, test } from 'bun:test'
import { Fragment } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { MarkdownNode, markdownComponents } from '../src/renderer/src/chat/markdown'
import { DENSE_TAIL_MS, type MarkdownBlock } from '../src/renderer/src/chat/markdown-model'
import { completeMarkdown, StreamingMarkdown } from '../src/renderer/src/chat/markdown-parser'
import { MAX_ADDED_CELLS } from '../src/renderer/src/chat/markdown-tables'
import SmallMarkdown from '../src/renderer/src/chat/small-markdown'

/** A header of `columns` cells, and `rows` rows of one cell. */
const wide = (columns: number, rows: number) =>
  `${'a|'.repeat(columns)}\n${'-|'.repeat(columns)}\n${'a\n'.repeat(rows)}`

const nodes = (blocks: MarkdownBlock[]) => blocks.reduce((sum, block) => sum + block.nodes, 0)

const workerHtml = (blocks: MarkdownBlock[]) =>
  renderToStaticMarkup(
    blocks.map((block, index) => (
      <Fragment key={block.key}>
        {index > 0 && '\n'}
        <MarkdownNode node={block.tree} budget={block.nodes} />
      </Fragment>
    )),
  )
const smallHtml = (text: string) =>
  renderToStaticMarkup(<SmallMarkdown text={text} components={markdownComponents} />)
const plainHtml = (text: string) =>
  renderToStaticMarkup(
    <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
      {text}
    </ReactMarkdown>,
  )
const written = (html: string) => html.replaceAll('&gt;', '>').replaceAll('&amp;', '&')

test('a table with short rows costs about what its text does, not rows times columns', () => {
  const shapes = {
    'one wide table': wide(300, 600),
    'many small ones': `${wide(20, 40)}\n\n`.repeat(30),
    'in a list and a quote': `- ${wide(200, 1)}${'  a\n'.repeat(300)}\n> ${wide(200, 1).replaceAll('\n', '\n> ')}${'a\n> '.repeat(300)}`,
  }
  for (const text of Object.values(shapes)) {
    const most = 2 * text.length + 2 * MAX_ADDED_CELLS
    expect(nodes(completeMarkdown(text))).toBeLessThan(most)
    expect(smallHtml(text).split('<').length).toBeLessThan(2 * most)
    const parser = new StreamingMarkdown()
    let settled = 0
    for (let end = 0; end < text.length; end += 997) {
      const update = parser.update(text.slice(0, end), true)
      settled += nodes(update.blocks)
      expect(settled + (update.tail?.nodes ?? 0)).toBeLessThan(most)
    }
  }
})

test('ordinary tables are drawn as before', () => {
  for (const text of [
    '|a|b|c|\n|:-|-:|:-:|\n|1|\n|1|2|3|\n|1|2|3|4|\n||\n\nafter',
    '> |a|b|\n> |-|-|\n> |1|\n\n- |a|b|\n  |-|-|\n  |1|\n',
    '|`a \\| b`|[x](https://example.com)|\n|-|-|\n|**b**|\n\n|a|\n|-|',
    `${'a|'.repeat(300)}\n${'-|'.repeat(300)}\n${`${'a|'.repeat(300)}\n`.repeat(30)}`,
    wide(50, 100),
  ]) {
    expect(plainHtml(text)).toContain('<table>')
    expect(workerHtml(completeMarkdown(text))).toBe(plainHtml(text))
    expect(smallHtml(text)).toBe(plainHtml(text))
  }
})

test('a table past the limit keeps every character the agent wrote, and the rest its Markdown', () => {
  const table = `|\`a \\| b\`|[link](https://example.com)|**bold**|${'c|'.repeat(200)}\n${'-|'.repeat(203)}\n${'one & two\n'.repeat(60)}| last |`
  const quoted = table.replaceAll('\n', '\n> ')
  const listed = table.replaceAll('\n', '\n  ')
  for (const [text, kept] of [
    [`# Before\n\n${table}\n\n**After**\n\n|a|b|\n|-|-|\n|1|\n`, table],
    [`> ${quoted}\n`, quoted],
    [`- ${listed}\n- next\n`, listed],
  ]) {
    const html = smallHtml(text)
    expect(written(html)).toContain(`<div class="whitespace-pre-wrap">${kept}</div>`)
    expect(workerHtml(completeMarkdown(text))).toBe(html)
  }
  const html = smallHtml(`# Before\n\n${table}\n\n**After**\n\n|a|b|\n|-|-|\n|1|\n`)
  expect(html).toContain('<h1>Before</h1>')
  expect(html).toContain('<strong>After</strong>')
  expect(html.match(/<table>/g)).toHaveLength(1)
})

test('a streamed reply settles each table the way the finished reply shows it, and never back', () => {
  // Three that fit together, one that would not, one small enough to follow.
  const text = `${[wide(40, 41), wide(40, 41), wide(30, 50), wide(60, 60), wide(10, 5)].join('\n\n')}\n\nDone.`
  // Slow enough for each step to be parsed, however big its table is.
  let now = 0
  const clock = spyOn(performance, 'now').mockImplementation(() => (now += DENSE_TAIL_MS))
  const parser = new StreamingMarkdown()
  const settled: MarkdownBlock[] = []
  const asText = new Set<string>()
  for (let end = 1; end <= text.length; end++) {
    const { blocks, tail } = parser.update(text.slice(0, end), true)
    settled.push(...blocks)
    if (!tail) continue
    const isText = JSON.stringify(tail.tree).includes('pre-wrap')
    if (isText) asText.add(tail.key)
    expect(isText).toBe(asText.has(tail.key))
  }
  clock.mockRestore()
  const finished = completeMarkdown(text)
  expect(settled.map((block) => block.signature)).toEqual(
    finished.slice(0, -1).map((block) => block.signature),
  )
  const tables = finished.map((block) => JSON.stringify(block.tree).includes('"table"'))
  expect(tables).toEqual([true, true, true, false, true, false])
  // The same parser again, from the start: nothing is left over from the reply before.
  expect(parser.update(text, false).blocks).toEqual(finished)
})
