import { expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import type { WebContents } from 'electron'
import { Inspector } from '../src/main/inspector'
import { SENSITIVE_AUTOCOMPLETE, SENSITIVE_NAME } from '../src/main/preview-interactions'
import { inspectWebsite } from '../src/main/website'

/** What the agent gets for an element of a website with this HTML. */
async function inspected(html: string, attributes: string[] = []) {
  const answers: Record<string, unknown> = {
    'DOM.describeNode': { node: { localName: 'form', attributes } },
    'DOM.getOuterHTML': { outerHTML: html },
    'DOM.pushNodesByBackendIdsToFrontend': { nodeIds: [1] },
    'CSS.getComputedStyleForNode': { computedStyle: [] },
    'Page.getLayoutMetrics': { cssLayoutViewport: { clientWidth: 800, clientHeight: 600 } },
  }
  const debug = Object.assign(new EventEmitter(), {
    isAttached: () => true,
    attach: () => {},
    detach: () => {},
    sendCommand: async (method: string) => answers[method] ?? {},
  })
  const page = Object.assign(new EventEmitter(), {
    debugger: debug,
    isDestroyed: () => false,
    getURL: () => 'https://example.com/',
  })
  const inspector = new Inspector(page as unknown as WebContents, () => 1)
  try {
    return await inspectWebsite(inspector, 7)
  } finally {
    inspector.dispose()
  }
}

/** Its first character showing is one too many. */
const TYPED = '§'.repeat(30)

test.each([
  ['its value', `<input name="a" value="${TYPED}">`],
  ['a value in single quotes', `<input name="a" value='${TYPED}'>`],
  ['a value without quotes', `<input name="a" value=${TYPED}>`],
  ['a value with a tag and a line break', `<input value="a > b\n${TYPED}">`],
  ['a value after a title that ends like one', `<input title="set value=" value="${TYPED}">`],
  [
    'a value after quotes in a script',
    `<script>if (i<n) s += '"'</script><input value="${TYPED}">`,
  ],
  ['a copy for styles', `<label data-replicated-value="${TYPED}"></label>`],
  ['a copy for screen readers', `<div role="slider" aria-valuetext="${TYPED}"></div>`],
  ['the text of a textarea', `<textarea title="a > b">${TYPED}</textarea>`],
])(
  'inspecting a website never shows what is in a field, wherever its HTML is cut: %s',
  async (_, field) => {
    for (let before = 3850; before <= 4000; before++) {
      const element = await inspected(
        `<form><p>${'x'.repeat(before)}</p>${field}${'y'.repeat(200)}</form>`,
      )
      expect(element.outerHTML).not.toContain('</form>')
      expect(JSON.stringify(element)).not.toContain('§')
    }
    expect(JSON.stringify(await inspected(`<form>${field}</form>`))).not.toContain('§')
  },
)

test('and shows the rest of it as it is', async () => {
  const rest = '<p class="a" title="b > c">value="d" <!-- e --></p><textarea></textarea>'
  const attributes = ['id', 'f', 'value', TYPED, 'data-value', TYPED]
  const element = await inspected(`<form id="f">${rest}<input value="g"></form>`, attributes)
  expect(element.outerHTML).toBe(`<form id="f">${rest}<input value="…"></form>`)
  expect(element.attributes).toEqual({ id: 'f' })
})

test('password, one-time code and payment fields are told apart by their autocomplete token', () => {
  for (const token of [
    'current-password',
    'new-password',
    'one-time-code',
    'cc-number',
    'cc-csc',
    'cc-exp',
    'billing cc-name',
  ])
    expect(SENSITIVE_AUTOCOMPLETE.test(token)).toBe(true)
  for (const token of ['email', 'username', 'search', 'name', 'off', ''])
    expect(SENSITIVE_AUTOCOMPLETE.test(token)).toBe(false)
})

test('and by what they are called, for forms without tokens', () => {
  for (const name of [
    'password',
    'Passcode',
    'Card number',
    'cardnumber',
    'CVC',
    'cvv2',
    'Security code',
    'Expiry date',
    'IBAN',
    'Routing number',
    'Account number',
    'SSN',
    'PIN',
  ])
    expect(SENSITIVE_NAME.test(name)).toBe(true)
  for (const name of [
    'Search',
    'Email',
    'Full name',
    'Company',
    'Workspace URL',
    'Pinned',
    'Spinner',
  ])
    expect(SENSITIVE_NAME.test(name)).toBe(false)
})
