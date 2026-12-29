import { expect, test } from 'bun:test'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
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

const link = (address: string, href = address) => `<a href="${href}">${address}</a>`

test('an address ends where the sentence goes on without a space', () => {
  const app = link('http://localhost:3000')
  for (const [text, html] of [
    ['打开 http://localhost:3000，然后点击', `打开 ${app}，然后点击`],
    ['http://localhost:3000を開く', `${app}を開く`],
    ['http://localhost:3000에서 확인', `${app}에서 확인`],
    ['http://localhost:3000。', `${app}。`],
    ['（http://localhost:3000）', `（${app}）`],
    ['“http://localhost:3000/a”', `“${link('http://localhost:3000/a')}”`],
    ['看http://localhost:3000和http://localhost:3000。', `看${app}和${app}。`],
    ['http://localhost:3000🎉', `${app}🎉`],
    ['http://localhost:3000é', `${app}é`],
    ['http://localhostを開く', `${link('http://localhost')}を開く`],
    ['http://192.168.0.5を開く', `${link('http://192.168.0.5')}を開く`],
    ['http://example.com获取', `${link('http://example.com')}获取`],
    ['www.example.com获取', `${link('www.example.com', 'http://www.example.com')}获取`],
    // The parser finds this one only after the rest is read.
    [
      '见（www.example.com），然后',
      `见（${link('www.example.com', 'http://www.example.com')}），然后`,
    ],
    // What isn't the address's own is left out before a Chinese mark as before a space.
    ['(http://localhost:3000/a).。', `(${link('http://localhost:3000/a')}).。`],
    // And what follows is read as Markdown.
    ['打开 http://localhost:3000，**点击**`x`', `打开 ${app}，<strong>点击</strong><code>x</code>`],
  ])
    expect(reply(text)).toBe(html)
  for (const mark of '、。〈〉《》「」『』【】〔〕〖〗〝〞〟！＂＇（），．：；？［］｛｜｝｡｢｣､“”')
    expect(reply(`http://a.b/c${mark}d`)).toBe(`${link('http://a.b/c')}${mark}d`)
})

test('an address keeps letters of its own', () => {
  for (const address of [
    'https://ja.wikipedia.org/wiki/日本語',
    'https://ja.wikipedia.org/wiki/スター・ウォーズ',
    'https://zh.wikipedia.org/wiki/北京_(消歧义)',
    'http://localhost:3000/日本語?q=東京&b=1#上',
    'https://a.b/v1.md日本',
    'http://例え.jp',
    'http://例え.jp/日本語',
    'http://例え.テスト',
    'http://www.例え.jp',
    'http://www.abc日本.jp',
    'http://blog.schön.de/straße',
    'http://пример.рф/путь',
    'http://localhost:3000/a,b;c(d)~e',
  ])
    expect(reply(`x ${address} y`)).toBe(
      `x ${link(address.replace('&', '&amp;'), encodeURI(address).replace('&', '&amp;'))} y`,
    )
})

test('an address somebody marked as a link, or as code, is left alone', () => {
  const href = 'http://a.b/%EF%BC%8Cx'
  expect(reply('[文](http://a.b/，x)')).toBe(link('文', href))
  expect(reply('<http://a.b/，x>')).toBe(link('http://a.b/，x', href))
  expect(reply('[http://a.b/，x](http://a.b/，x)')).toBe(link('http://a.b/，x', href))
  expect(reply('`http://a.b，x`')).toBe('<code>http://a.b，x</code>')
})

test('bold beside a mark needs no space where the language has none', () => {
  for (const [text, html] of [
    ['**注意：**这很重要', '<strong>注意：</strong>这很重要'],
    ['**「設定」**を開いてください', '<strong>「設定」</strong>を開いてください'],
    ['**버튼(Button)**을 클릭', '<strong>버튼(Button)</strong>을 클릭'],
    ['**หมายเหตุ:**นี่', '<strong>หมายเหตุ:</strong>นี่'],
    ['サーバー**【重要】**ー', 'サーバー<strong>【重要】</strong>ー'],
    ['使用**`npm i`**安装', '使用<strong><code>npm i</code></strong>安装'],
    ['需要**$5**元', '需要<strong>$5</strong>元'],
    [
      '他说：**这很重要**，**那也是**。',
      '他说：<strong>这很重要</strong>，<strong>那也是</strong>。',
    ],
    ['***「a」***を', '<em><strong>「a」</strong></em>を'],
  ])
    expect(reply(text)).toBe(html)
})

test('asterisks that make nothing bold stay as they are', () => {
  for (const text of [
    '**Note:**this',
    'a**(b)**c',
    'a**(b)**',
    '**(b)**c',
    '2 ** 3 ** 4',
    '**注意： **这',
    '所有*.ts、*.js',
    'test.*和foo.*的',
    '(a+b)*宽，(c+d)*高',
    'src/**和lib/**里',
    '匹配**/a和**/b',
  ])
    expect(reply(text)).toBe(text)
  expect(reply('`**注意：**这`')).toBe('<code>**注意：**这</code>')
  expect(reply('\\*\\*注意：\\*\\*这')).toBe('**注意：**这')
})

test('a long address is not read again for each of its letters', () => {
  // It takes a tenth of a second, and would run into the test's time limit.
  completeMarkdown(`http://${'日a'.repeat(60_000)}`)
  completeMarkdown(`（www.a.b/${'日a'.repeat(60_000)}`)
})

test("the parser's development build, which `bun run dev` uses, finds nothing wrong with the rules", async () => {
  const parser = new URL('../src/renderer/src/chat/markdown-parser.ts', import.meta.url)
  const script = `import { completeMarkdown } from ${JSON.stringify(fileURLToPath(parser))}
completeMarkdown('http://localhost:3000/a.。http://localhost，www.a.b？http://a.b/&amp;，**注：**这')`
  await promisify(execFile)(process.execPath, ['--conditions=development', '-e', script])
})
