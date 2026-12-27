import { describe, expect, test } from 'bun:test'
import { findInTemplate, findWritten, type Look, lineAndColumn } from '../src/main/written-tag'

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

describe('in a Vue template', () => {
  /** The line of the tag in `template`, whose first is 3; null for none. */
  const at = (template: string, drawn: Look, script = '', open = '<template>') => {
    const source = `<script setup>${script}\n</script>\n${open}${template}\n</template>\n<style>p {}</style>`
    const found = findInTemplate(source, drawn)
    return found === null ? null : lineAndColumn(source, found).line
  }
  const p = look('p', { class: 'a' }, 'Hi')

  test('the tag that fits is found, whatever Vue’s own attributes say', () => {
    const own = `v-if="a > 1" :key="x" ref="y" @click.stop="go('>')" #top v-tip:foo.bar="{ a }" onclick="x"`
    expect(at(`<p class="b">Hi</p>\n<p class="a" ${own}>Hi</p>`, p)).toBe(4)
    expect(at('<p class="a" title="x">Hi</p>', p)).toBeNull()
    expect(at('<p>Hi</p>', p)).toBeNull()
    expect(at('<p class="a">Ho</p>', p)).toBeNull()
    expect(at('<p class="a">Hi</p>\n<p class="a">Hi</p>', p)).toBeNull()
    // Outside of the template
    expect(at('<p class="a">Hi</p>', p, `const s = '<p class="a">Hi</p>'`)).toBe(3)
  })

  test('what’s computed can be anything', () => {
    const known = '<p class="a">Hi</p>\n'
    for (const other of [
      '<p :class="x">Hi</p>',
      '<p v-bind:class="x">Hi</p>',
      '<p class="b" :class="x">Hi</p>',
      '<p :class="x" class="b">Hi</p>',
      '<p v-bind="x">Hi</p>',
      '<p class="b" v-bind="x">Hi</p>', // both classes
      '<p :[name]="x">Hi</p>',
      '<p class="a">{{ text }}</p>',
      '<p class="a" v-text="x" />more',
      '<component :is="x" class="a">Hi</component>',
    ])
      expect([other, at(known + other, p)]).toEqual([other, null])
    for (const other of [
      '<p :id="x">Hi</p>',
      '<p :id="x" class="a">Hi</p>',
      '<component :is="x" class="b">Hi</component>',
      '<Card class="a">Hi</Card>',
    ])
      expect([other, at(known + other, p)]).toEqual([other, 3])
    // The build writes these its own way.
    const img = look('img', { src: '/src/a.svg', style: null, alt: 'A' })
    expect(at('<img src="./a.svg" style="color: red" alt="A">', img)).toBe(3)
    expect(at('<img src="/b.svg" style="color: red" alt="A">', img)).toBeNull()
  })

  test('a name that can be a variable with a tag’s name in it', () => {
    const source = (name: string) => `<p class="a">Hi</p>\n<${name} class="a">Hi</${name}>`
    for (const script of ["const MyTag = 'p'", 'let { a, MyTag } = x', "return { MyTag: 'p' }"]) {
      expect(at(source('MyTag'), p, script)).toBeNull()
      expect(at(source('my-tag'), p, script)).toBeNull()
    }
    expect(at(source('my-tag'), p, "const myTag = 'p'")).toBeNull()
    expect(at(source('MyTag'), p, "import MyTag from './MyTag.vue'")).toBe(3)
    expect(at(source('my-tag'), p)).toBe(3)
    expect(at(source('div'), p, 'const div = ref()')).toBe(3)
  })

  test('what its component was given is no part of the tag', () => {
    const drawn = { ...look('p', { class: 'a wide', id: 'b', role: 'x' }, 'Hi') }
    const tag = '<p class="a" id="mine">Hi</p>'
    expect(at(tag, drawn)).toBeNull()
    expect(at(tag, { ...drawn, given: ['class', 'id', 'role'] })).toBe(3)
    expect(at(tag, { ...drawn, given: ['class', 'id'] })).toBeNull()
    // A package can add classes of its own.
    expect(at(`<p class="a">Hi</p>\n<p v-bind="x">Hi</p>`, drawn)).toBeNull()
  })

  test('none where a template isn’t all there is to it', () => {
    const tag = '<p class="a">Hi</p>'
    expect(at(tag, p)).toBe(3)
    expect(at(tag, p, '', '<template lang="pug">')).toBeNull()
    expect(at(`<div v-pre />${tag}`, p)).toBeNull()
    for (const script of ["h('p')", "createVNode('p')", "createElementVNode('p')"])
      expect(at(tag, p, script)).toBeNull()
    const file = (lang: string) => `<script lang="${lang}">\n</script>\n<template>${tag}</template>`
    expect(findInTemplate(file('ts'), p)).toBe(39)
    expect(findInTemplate(file('tsx'), p)).toBeNull()
    expect(findInTemplate(tag, p)).toBeNull()
  })

  test('a big or broken template is read in no time', () => {
    const started = performance.now()
    for (const part of ['<p class="', '<p a ', '<p a="b" '.repeat(500), '<p :a = ', "<p '"])
      at(part.repeat(Math.floor(2_000_000 / part.length)), p)
    expect(performance.now() - started).toBeLessThan(3000)
  })
})
