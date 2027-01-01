import { afterAll, describe, expect, test } from 'bun:test'
import type { ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

// The controls every page is made of, as they come out: what a fix in one of them gave them all.

const realWindow = globalThis.window
globalThis.window = {
  gui: { getSymbols: () => Promise.resolve({}) },
} as unknown as Window & typeof globalThis
afterAll(() => {
  globalThis.window = realWindow
})

const field = await import('../src/renderer/src/lib/field')
const kit = {
  input: await import('../src/renderer/src/components/ui/input'),
  textarea: await import('../src/renderer/src/components/ui/textarea'),
}
const { Banner, Message } = await import('../src/renderer/src/lib/surface')
const { Button, buttonClass, IconButton, Spinner } = await import('../src/renderer/src/lib/ui')
const { PathText } = await import('../src/renderer/src/lib/path-text')

const html = renderToStaticMarkup
const classes = (element: ReactElement) =>
  [...html(element).matchAll(/class="([^"]*)"/g)].map((match) => match[1]?.split(' ') ?? [])

describe('a field with a problem', () => {
  const controls = {
    'the app’s input': <field.Input />,
    'an input with a control in it': <field.Input leading="x" />,
    'the app’s textarea': <field.Textarea />,
    'Settings’ input': <kit.input.Input />,
    'Settings’ textarea': <kit.textarea.Textarea />,
  }
  for (const [name, control] of Object.entries(controls))
    test(`${name} is marked wrong and read with its error`, () => {
      const out = html(
        <field.Field label="Name" htmlFor="name" error="Taken">
          {control}
        </field.Field>,
      )
      const [tag] = /<(input|textarea)[^>]*>/.exec(out) ?? ['']
      expect(tag).toContain('aria-invalid="true"')
      expect(tag).toContain('aria-describedby="name-error"')
      expect(tag).toContain('id="name"')
    })
})

describe('a control with only an icon', () => {
  const Mark = () => <svg />
  test('says what it does as the pointer rests on it', () => {
    expect(html(<Button icon={Mark} aria-label="Record" />)).toContain('title="Record"')
    expect(html(<IconButton icon={Mark} label="Record" />)).toContain('title="Record"')
    expect(html(<Button icon={Mark}>Record</Button>)).not.toContain('title=')
  })
})

describe('words of any length', () => {
  test('a path in an error, a banner or a message wraps instead of running off the edge', () => {
    for (const element of [
      <field.InlineError key="error">/a/long/path</field.InlineError>,
      <Banner key="banner">/a/long/path</Banner>,
      <Message key="message" icon="loading">
        /a/long/path
      </Message>,
    ])
      expect(classes(element).flat()).toContain('wrap-anywhere')
  })

  test('a short start of a path stays whole, and the rest gives way', () => {
    const [, , head, tail] = classes(<PathText path="gui/a-long-branch-name" />)
    expect(head).toEqual(['shrink-0'])
    expect(tail).toContain('min-w-0')
    const [, , long] = classes(<PathText path="/Users/someone/projects/web" />)
    expect(long).toContain('truncate')
  })
})

describe('buttons', () => {
  test('short of room, the keys on one stay whole: its words end in "…", never the box around them', () => {
    const keys = classes(
      <Button shortcut="dontAllow" keys>
        Don’t allow
      </Button>,
    ).at(-1)
    expect(keys).toContain('shrink-0')
  })

  const variants = ['primary', 'secondary', 'ghost', 'danger'] as const
  test('one that is off fades and answers no hover or press, however it says it is off', () => {
    for (const variant of variants) {
      const all = buttonClass({ variant }).split(' ')
      expect([variant, all.some((one) => one.startsWith('aria-disabled:'))]).toEqual([
        variant,
        true,
      ])
      const lively = all.filter(
        (one) => /(^|:)(hover|active):/.test(one) && !/transition/.test(one),
      )
      expect([variant, lively.filter((one) => !one.includes('not-aria-disabled'))]).toEqual([
        variant,
        [],
      ])
    }
  })

  test('one pulled out to the edge of its row keeps its whole focus outline inside', () => {
    for (const bleed of ['start', 'end'] as const)
      expect(classes(<Button variant="ghost" bleed={bleed} />)[0]).toContain(
        'focus-visible:-outline-offset-1',
      )
  })

  test('a spinner lets clicks through to what it is on', () => {
    expect(classes(<Spinner />)[0]).toContain('pointer-events-none')
  })
})
