import { expect, test } from 'bun:test'
import { findWritten, type Look, lineAndColumn } from '../src/main/written-tag'

const look = (tag: string, props: Look['props'] = {}, text: string | null = null): Look => ({
  tag,
  props,
  text,
})

/** The line of the tag that wrote it, or null. */
function line(source: string, drawn: Look) {
  const at = findWritten(source, drawn)
  return at === null ? null : lineAndColumn(source, at).line
}

test('the one tag that fits is found, by attributes and by text', () => {
  const source = `
<h1 className="big">Shop</h1>
<h1 className="small">Shop</h1>
<h1 className="small">Garden</h1>
<h1 className={size}>{name}</h1>`
  expect(line(source, look('h1', { className: 'big' }, 'Shop'))).toBeNull() // or the last line's
  const spelled = source.replace('className={size}', 'title={size}')
  expect(line(spelled, look('h1', { className: 'big' }, 'Shop'))).toBe(2)
  expect(line(spelled, look('h1', { className: 'small' }, 'Garden'))).toBe(4)
  expect(line(spelled, look('h1', { title: 'x' }, 'anything'))).toBe(5)
  expect(line(spelled, look('h1', { className: 'gone' }, 'Shop'))).toBeNull()
  expect(line(spelled, look('h2', { className: 'big' }, 'Shop'))).toBeNull()
})

test('two that fit name neither', () => {
  expect(line('<p>Same</p>\n<p>Same</p>', look('p', {}, 'Same'))).toBeNull()
  expect(line('<p>Same</p>\n<p>{text}</p>', look('p', {}, 'Same'))).toBeNull()
  expect(line('<p id="a" />\n<p {...rest} />', look('p', { id: 'a' }))).toBeNull()
})

test('an element that was given more than its tag has isn’t the one’s that can have any', () => {
  const any = '\n<a {...rest}>Go</a>'
  const drawn = look('a', { className: 'button link', href: '/', role: 'button' }, 'Go')
  expect(line(any, drawn)).toBe(2)
  expect(line('<a className="link" href="/" role="button">Go</a>', drawn)).toBeNull()
  expect(line(`<a className="link" href="/" role="button">Go</a>${any}`, drawn)).toBeNull()
  expect(line(`<a className="button link" href="/">Go</a>${any}`, drawn)).toBeNull()
  // It can't have become these.
  for (const other of ['className="other"', 'href="/x"', 'title="x"'])
    expect(line(`<a ${other}>Go</a>${any}`, drawn)).toBe(2)
  expect(line(`<a>Stay</a>${any}`, drawn)).toBe(2)
  // One that spells it all out is.
  const all = '<a className="button link" href="/" role="button">Go</a>'
  expect(line(`${all}\n<a>Go</a>`, drawn)).toBe(1)
})

test('only the part that counts is searched', () => {
  const source = '<p>Same</p>\n<p>Same</p>'
  expect(findWritten(source, look('p', {}, 'Same'), 1)).toBe(12)
  expect(findWritten(source, look('p', {}, 'Same'), 0, 12)).toBe(0)
})

test('what can’t be read may have written it', () => {
  const p = look('p', { className: 'a' }, 'Text')
  const known = '<p className="a">Text</p>\n'
  expect(line(known, p)).toBe(1)
  for (const unread of [
    '<p title={/>/} />', // a pattern
    '<p {/* className="a" */} title="x" />',
    '<p title={"a \\" b"} />',
    '<p title={ // why\n1} />',
    `<p ${'title="x" '.repeat(600)}/>`,
    `<p title={\`\${\`}\`} />`,
  ])
    expect(line(known + unread, p)).toBeNull()
  // Read to their end, these can't.
  for (const other of [
    '<p title={{ a: { b: "}" } }.a} />',
    `<p title={\`} \${a["\`"]}\`} />`,
    "<p title='>' />",
  ])
    expect(line(known + other, p)).toBe(1)
})

test('a name that can hold a tag may have written it; a component or a type can’t', () => {
  const p = look('p', { className: 'a' })
  const known = '<p className="a" />\n'
  expect(line(`${known}const As = tag\n<As className="a" />`, p)).toBeNull()
  expect(line(`${known}<props.as className="a" />`, p)).toBeNull()
  expect(line(`import { Card } from "./card"\n${known}<Card className="a" />`, p)).toBe(2)
  expect(line(`function Card(p) {}\n${known}<Card className="a" />`, p)).toBe(2)
  expect(line(`const Card = memo(Inner)\n${known}<Card className="a" />`, p)).toBe(2)
  expect(line(`${known}useRef<HTMLElement>(null)`, look('p', { className: 'a' }))).toBe(1)
  expect(line('<p><b /></p>\nuseRef<HTMLElement>(null)', look('p'))).toBe(1)
  // Built without a tag at all
  expect(line(`${known}createElement('p', { className: 'a' })`, p)).toBeNull()
})

test('attributes: spreads, numbers, and those a build adds', () => {
  const source = '<p className="a" {...rest} id="b" />\n<p className="c" />'
  // The spread can have changed the class, not the id.
  expect(line(source, look('p', { className: 'z', id: 'b' }))).toBe(1)
  expect(line(source, look('p', { className: 'c' }))).toBe(2)
  expect(line(source, look('p', { className: 'c', 'data-loc': 'x' }))).toBe(2)
  expect(line(source, look('p', { className: 'c', title: 'x' }))).toBeNull()
  expect(line('<li key={a} ref={b}>A</li>', look('li', {}, 'A'))).toBe(1)
  // Not a string: it's there, whatever it says.
  expect(line('<p tabIndex={0} />', look('p', { tabIndex: null }))).toBe(1)
  expect(line('<p tabIndex="0" />', look('p', { tabIndex: null }))).toBeNull()
})

test('text: line breaks, references and CRLF', () => {
  expect(line('<p>\r\n\tTwo\r\n\twords\r\n</p>', look('p', {}, 'Two words'))).toBe(1)
  expect(line('<p>It&apos;s</p>', look('p', {}, "It's"))).toBe(1)
  expect(line('<p>Text <b>bold</b></p>', look('p', {}, 'Text'))).toBeNull()
  expect(line('<p>Text <b>bold</b></p>', look('p'))).toBe(1)
  expect(lineAndColumn('a\r\n\t<p>', 4)).toEqual({ line: 2, column: 2 })
})

test('a file made to be slow is given up on', () => {
  const start = performance.now()
  const fill = (text: string) => text.repeat(Math.floor(1_000_000 / text.length))
  const p = look('p', { className: 'a' }, 'x')
  for (const text of ['<p a={', `<p a={\`\${`, 'let a=(b=>', 'const a: b(', '<p '])
    findWritten(`<X className="a">x</X>${fill(text)}`, p)
  findWritten(fill('<p className="b">x</p>\n'), p)
  expect(findWritten(`<p className="a">x</p>${fill('<p id="b" />\n')}`, p)).toBeNull()
  expect(performance.now() - start).toBeLessThan(5000)
})
